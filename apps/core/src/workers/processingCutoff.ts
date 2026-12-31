export type BackgroundProcessingCutoffJob = {
  timestamp?: number | null
  log: (message: string) => Promise<unknown> | unknown
}

export type ProcessingCutoffSkip = {
  skipped: true
  reason: 'before_processing_cutoff' | 'source_timestamp_unavailable' | 'mail_not_admitted'
  cutoff: string
}

function cutoffEpochMs(cutoff: string): number {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(cutoff)) {
    throw new Error('SARA_BACKGROUND_PROCESSING_CUTOFF_UTC must be a UTC ISO timestamp.')
  }
  const parsed = Date.parse(cutoff)
  if (!Number.isFinite(parsed)) {
    throw new Error('SARA_BACKGROUND_PROCESSING_CUTOFF_UTC must be a valid UTC timestamp.')
  }
  return parsed
}

export function parseBackgroundProcessingCutoff(cutoff: string): Date {
  return new Date(cutoffEpochMs(cutoff))
}

export function resolveBackgroundProcessingCutoff(input: {
  cutoff?: string
  required?: boolean
}): Date | undefined {
  const cutoff = input.cutoff?.trim()
  if (input.required && !cutoff) {
    throw new Error('Demo worker requires a root-managed background processing cutoff.')
  }
  return cutoff ? parseBackgroundProcessingCutoff(cutoff) : undefined
}

/**
 * Demo's source-time fence is part of the rendered runtime contract. A persisted worker_runtime
 * value must not move or remove that fence after launch configuration has been measured.
 */
export function assertDemoProcessingCutoff(input: {
  runtimeEnvironment: 'production' | 'dev' | 'demo'
  renderedCutoff?: string
  effectiveCutoff?: string
}): void {
  if (input.runtimeEnvironment !== 'demo') return
  if (!input.renderedCutoff) {
    throw new Error('Demo worker requires a root-managed background processing cutoff.')
  }
  cutoffEpochMs(input.renderedCutoff)
  const effectiveCutoff = input.effectiveCutoff ?? input.renderedCutoff
  if (effectiveCutoff !== input.renderedCutoff) {
    throw new Error(
      'Demo worker_runtime cutoff override differs from the root-managed background processing cutoff.'
    )
  }
}

/**
 * Returns whether an immutable source or queue-arrival timestamp is strictly after the cutoff.
 * An unset cutoff preserves existing behavior; with a cutoff, unknown timestamps fail closed.
 */
export function isAfterBackgroundProcessingCutoff(
  timestamp: Date | string | number | null | undefined,
  cutoff?: string
): boolean {
  if (!cutoff) return true

  const cutoffMs = cutoffEpochMs(cutoff)
  const timestampMs =
    timestamp instanceof Date
      ? timestamp.getTime()
      : typeof timestamp === 'number'
        ? timestamp
        : typeof timestamp === 'string'
          ? Date.parse(timestamp)
          : Number.NaN

  return Number.isFinite(timestampMs) && timestampMs > cutoffMs
}

/**
 * Completes a pre-cutoff queued job without running its processor. BullMQ's timestamp is the
 * immutable queue admission time, including for jobs that were retried or recovered later.
 */
export async function runAfterBackgroundProcessingCutoff<TResult>(
  job: BackgroundProcessingCutoffJob,
  cutoff: string | undefined,
  process: () => Promise<TResult>
): Promise<TResult | ProcessingCutoffSkip> {
  if (isAfterBackgroundProcessingCutoff(job.timestamp, cutoff)) return process()

  const reason =
    typeof job.timestamp === 'number' && Number.isFinite(job.timestamp)
      ? 'before_processing_cutoff'
      : 'source_timestamp_unavailable'
  await job.log(
    `[processing-cutoff] skipped queue job: reason=${reason} timestamp=${job.timestamp ?? 'unknown'} cutoff=${cutoff}`
  )
  return { skipped: true, reason, cutoff: cutoff! }
}

/**
 * Version tag stored next to a calendar delta cursor. A cursor written under an older calendar
 * cutoff rule may have advanced past events that rule skipped, and a delta link never returns
 * them again; a differing tag tells the sync to re-baseline that calendar once.
 */
export const CALENDAR_PROCESSING_CUTOFF_POLICY = 'event_time_v1'

export type CalendarEventCutoffInput = {
  createdAt?: Date | string | number | null
  lastModifiedAt?: Date | string | number | null
  /** End (or, when unknown, start) of the event or occurrence. */
  occursAt?: Date | string | number | null
  /** A recurring series master whose recurrence has no end on or before the cutoff. */
  openRecurrence?: boolean
}

/**
 * Calendar events are schedule state, not an arrival backlog. The cutoff exists so Demo does not
 * retroactively work through history; it must not hide an appointment that is still current or
 * upcoming just because it was booked before the cutoff. An event therefore passes when it was
 * created or changed after the cutoff, when it ends after the cutoff, or when it is a recurring
 * series that is still running. Past events created and last changed before the cutoff stay
 * skipped. An unset cutoff preserves existing behavior.
 */
export function isCalendarEventAfterBackgroundProcessingCutoff(
  event: CalendarEventCutoffInput,
  cutoff?: string
): boolean {
  if (!cutoff) return true
  if (event.openRecurrence) return true
  return (
    isAfterBackgroundProcessingCutoff(event.createdAt, cutoff) ||
    isAfterBackgroundProcessingCutoff(event.lastModifiedAt, cutoff) ||
    isAfterBackgroundProcessingCutoff(event.occursAt, cutoff)
  )
}
