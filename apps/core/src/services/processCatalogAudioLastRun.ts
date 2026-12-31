/**
 * "Letzter Lauf" of the process "Audio → Präsentation" on Settings → Prozesse, as a pure mapping
 * so it can be tested without the catalogue's dependencies.
 */

function toIso(value: unknown): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(String(value))
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

/** How the newest "Audio → Präsentation" job of the workspace ended, or that it still runs. */
export type AudioPresentationLastRunResult =
  | 'queued'
  | 'running'
  | 'completed'
  | 'partial'
  | 'failed'
  | 'cancelled'

const AUDIO_PRESENTATION_JOB_RESULT: Record<string, AudioPresentationLastRunResult> = {
  queued: 'queued',
  transcribing: 'running',
  outlining: 'running',
  rendering: 'running',
  done: 'completed',
  partial: 'partial',
  failed: 'failed',
  cancelled: 'cancelled',
}

/**
 * The page's "Letzter Lauf" for "Audio → Präsentation": the newest job row of the workspace in
 * the generic job ledger (`ai_knowledge_job`, `job_type = 'audio_presentation'`), whoever started
 * it. Time = when it ended, else when it last moved. Only time and result leave this function —
 * no recording name, no starter.
 */
export function audioPresentationLastRun(
  row: {
    status: string | null
    finished_at: unknown
    updated_at: unknown
    created_at: unknown
  } | null
): { last_run_at: string | null; last_run_result: AudioPresentationLastRunResult | null } {
  if (!row) return { last_run_at: null, last_run_result: null }
  return {
    last_run_at: toIso(row.finished_at) ?? toIso(row.updated_at) ?? toIso(row.created_at),
    last_run_result: AUDIO_PRESENTATION_JOB_RESULT[String(row.status)] ?? null,
  }
}
