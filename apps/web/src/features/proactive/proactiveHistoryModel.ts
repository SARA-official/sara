import type { ProactiveHistoryEntry } from '@/lib/api/proactive'

/** One row of "Verlauf und Laufdetails": a wake-up with its runs, or a message turn without a wake-up. */
export interface HistoryRow {
  key: string
  at: string
  wake: ProactiveHistoryEntry | null
  run: ProactiveHistoryEntry | null
  runs: ProactiveHistoryEntry[]
}

const text = (value: unknown) => (typeof value === 'string' && value ? value : null)

/**
 * Merge wake-ups and runs by their shared `chat_turn_id`. A wake-up without a run, or a turn without
 * a wake-up (trigger "message"), keeps its own row. All runs of a turn stay reachable in its details.
 * When the halves arrive on different pages the row gains its other parts once loaded.
 * Order follows the API (newest first).
 */
export function mergeWakesAndRuns(entries: readonly ProactiveHistoryEntry[]): HistoryRow[] {
  const runsByTurn = new Map<string, ProactiveHistoryEntry[]>()
  for (const entry of entries) {
    const turn = entry.kind === 'run' ? text(entry.value.chat_turn_id) : null
    if (turn) {
      const runs = runsByTurn.get(turn) ?? []
      runs.push(entry)
      runsByTurn.set(turn, runs)
    }
  }
  // The first run is the turn's main execution. Later memory passes share its turn;
  // retain their details without promoting their outcome to the wake-up's result.
  for (const runs of runsByTurn.values()) {
    runs.sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id))
  }
  const used = new Set<string>()
  const rows: HistoryRow[] = []
  for (const entry of entries) {
    if (entry.kind !== 'wake') continue
    const turn = text(entry.value.chat_turn_id)
    const runs = turn ? (runsByTurn.get(turn) ?? []) : []
    for (const run of runs) used.add(run.id)
    rows.push({ key: `wake:${entry.id}`, at: entry.at, wake: entry, run: runs[0] ?? null, runs })
  }
  for (const entry of entries) {
    if (entry.kind !== 'run' || used.has(entry.id)) continue
    const turn = text(entry.value.chat_turn_id)
    const runs = turn ? runsByTurn.get(turn)! : [entry]
    for (const run of runs) used.add(run.id)
    const run = runs[0]!
    rows.push({ key: `run:${run.id}`, at: run.at, wake: null, run, runs })
  }
  return rows.sort((a, b) => (a.at < b.at ? 1 : a.at > b.at ? -1 : 0))
}

const time = (value: unknown) => {
  const parsed = typeof value === 'string' ? Date.parse(value) : Number.NaN
  return Number.isNaN(parsed) ? null : parsed
}

/** Duration in whole seconds, or null while unfinished or when a timestamp is missing. */
export function durationSeconds(row: HistoryRow): number | null {
  const run = row.run?.value
  if (run) {
    const start = time(run.started_at)
    const end = time(run.finished_at)
    return start !== null && end !== null && end >= start ? Math.round((end - start) / 1000) : null
  }
  const wake = row.wake?.value
  const start = time(wake?.created_at)
  const end = time(wake?.processed_at)
  return start !== null && end !== null && end >= start ? Math.round((end - start) / 1000) : null
}

/** "12 s", "1 min 4 s" in the user's language (Intl units, no own text). */
export function formatDuration(seconds: number, locale: string): string {
  const unit = (value: number, name: 'hour' | 'minute' | 'second') =>
    new Intl.NumberFormat(locale, { style: 'unit', unit: name, unitDisplay: 'short' }).format(value)
  const hours = Math.floor(seconds / 3600)
  const minutes = Math.floor((seconds % 3600) / 60)
  const rest = seconds % 60
  const parts: string[] = []
  if (hours) parts.push(unit(hours, 'hour'))
  if (minutes) parts.push(unit(minutes, 'minute'))
  if (rest || parts.length === 0) parts.push(unit(rest, 'second'))
  return parts.join(' ')
}

/** Result shown by the row: a failed wake-up wins, otherwise the run's own result, otherwise the wake-up's. */
export function rowOutcome(row: HistoryRow): string | null {
  const wake = text(row.wake?.value.outcome)
  const run = text(row.run?.value.outcome)
  if (wake === 'failed') return 'failed'
  return run ?? wake
}

export type BadgeTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger'
export interface OutcomeBadge {
  tone: BadgeTone
  icon: 'status.completed' | 'status.failed' | 'action.cancel' | 'status.running' | 'status.pending' | 'status.paused' | 'status.blocked' | 'status.warning'
}

/** The one place that maps a result to a badge (point 4). */
export const OUTCOME_BADGE: Readonly<Record<string, OutcomeBadge>> = {
  completed: { tone: 'success', icon: 'status.completed' },
  done_candidate: { tone: 'success', icon: 'status.completed' },
  failed: { tone: 'danger', icon: 'status.failed' },
  timed_out: { tone: 'danger', icon: 'status.failed' },
  cancelled: { tone: 'neutral', icon: 'action.cancel' },
  running: { tone: 'info', icon: 'status.running' },
  processing: { tone: 'info', icon: 'status.running' },
  pending: { tone: 'neutral', icon: 'status.pending' },
  idle: { tone: 'neutral', icon: 'status.pending' },
  yielding: { tone: 'neutral', icon: 'status.pending' },
  active: { tone: 'neutral', icon: 'status.pending' },
  paused: { tone: 'warning', icon: 'status.paused' },
  waiting_for_human: { tone: 'warning', icon: 'status.paused' },
  waiting_for_ai: { tone: 'warning', icon: 'status.paused' },
  blocked: { tone: 'warning', icon: 'status.blocked' },
  partial: { tone: 'warning', icon: 'status.warning' },
  needs_follow_up: { tone: 'warning', icon: 'status.warning' },
  ready_to_act: { tone: 'warning', icon: 'status.warning' },
  escalate: { tone: 'warning', icon: 'status.warning' },
}
