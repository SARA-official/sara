import type { ProactiveScheduleSettings } from './ProactiveSchedule'
import { normalizeProactiveIntervalMinutes } from './ProactiveInterval'

export const PROACTIVE_WAKE_RETRY_MS = 120_000
export const PROACTIVE_WAKE_MAX_ATTEMPTS = 3
export const PROACTIVE_WAKE_CHECK_MS = 60_000

/** A slot is persisted on the existing wake event, independently of any turn's duration. */
export interface ProactiveWakeSlot {
  scheduled_due_at: string
  next_due_at: string | null
  attempt: number
  cadence_key: string
  confirmation_deadline_at: string
  catch_up_slots: number
}
export function proactiveCadenceKey(settings: ProactiveScheduleSettings & { activated_at?: string | null }) {
  return JSON.stringify([settings.activated_at ?? null, settings.interval_minutes, settings.schedule ?? null])
}
export function proactiveIntervalMs(settings: ProactiveScheduleSettings) {
  return (settings.schedule?.mode === 'interval' ? settings.schedule.interval_minutes
    : settings.schedule?.mode === 'daily' ? 1440 : normalizeProactiveIntervalMinutes(settings.interval_minutes) ?? 0) * 60_000
}
export function proactiveConfirmationMs(settings: ProactiveScheduleSettings) {
  return proactiveIntervalMs(settings) * 0.2
}
export function proactiveTurnOutcome(status: string): 'completed' | 'cancelled' | 'failed' {
  return status === 'completed' ? 'completed' : status === 'cancelled' ? 'cancelled' : 'failed'
}
// Wake events can reach notification readers. Carry only known machine codes, never
// an exception message, stack, query text or a provider payload.
const wakeCauseCodes = new Set([
  'CHAT_PREPARATION_TIMEOUT', 'RUN_LEASE_LOST', 'CHAT_RUNTIME_DEADLINE_EXCEEDED',
  'CONTEXT_DELIVERY_MANIFEST_BYTE_OVERFLOW', 'CONTEXT_DELIVERY_MANIFEST_ITEM_OVERFLOW',
  'AI_RUNTIME_CHAT_MODEL_UNAVAILABLE', 'PROACTIVE_BINDING_INVALID', 'PROACTIVE_LOOP_UPGRADE_REQUIRED',
  'PROACTIVE_WAKE_TEXT_PIN_INVALID', 'PROACTIVE_ADMISSION_BINDING_REQUIRED', '57014', '55P03',
  '40001', '40P01', 'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED',
])
export function proactiveFailureDetails(runError: unknown, terminalError: unknown, hasRun: boolean) {
  let phase = hasRun ? 'run' : 'before_run'
  let code: string | undefined
  const seen = new Set<unknown>()
  function visit(value: unknown) {
    if (!value || typeof value !== 'object' || seen.has(value)) return
    seen.add(value)
    const row = value as Record<string, unknown>
    if (row.preparation_phase === 'turn.bindings.capture') phase = 'turn.bindings.capture'
    if (typeof row.code === 'string' && wakeCauseCodes.has(row.code)) code = row.code
    visit(row.original_error)
    visit(row.cause)
  }
  visit(runError)
  if (!code) visit(terminalError)
  return { failure_stage: hasRun ? 'run' : 'before_run',
    ...(phase === 'turn.bindings.capture' ? { last_preparation_phase: phase } : {}),
    ...(code ? { cause_code: code } : {}) }
}

export function proactiveTerminalClock(input: {
  enabled: boolean; current: Date | null; outcome: string; completedAt: Date
  slot?: Partial<ProactiveWakeSlot> | null
}): Date | null {
  if (!input.enabled) return null
  if (!input.slot?.scheduled_due_at) return input.current
  if (input.outcome === 'failed' && (input.slot.attempt ?? 1) < PROACTIVE_WAKE_MAX_ATTEMPTS)
    return new Date(input.completedAt.getTime() + PROACTIVE_WAKE_RETRY_MS)
  return input.slot.next_due_at ? new Date(input.slot.next_due_at) : null
}

/** Collapse downtime to one catch-up slot; retain the original grid instead of replaying a burst. */
export async function latestProactiveSlot(due: Date, now: Date, next: (after: Date) => Promise<Date | null>) {
  let current = due, following = await next(current), skipped = 0
  while (following && following.getTime() <= now.getTime()) {
    current = following
    following = await next(current)
    skipped++
  }
  return { due: current, next: following, skipped }
}
