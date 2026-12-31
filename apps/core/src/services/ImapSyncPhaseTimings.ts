import { performance } from 'node:perf_hooks'

export const IMAP_SYNC_PHASES = [
  'fetch', 'parse', 'normalise_attachments', 'upsert', 'per_message_jobs', 'waits',
] as const
export type ImapSyncPhase = typeof IMAP_SYNC_PHASES[number]
type Frame = { phase: ImapSyncPhase; message?: string; closed: boolean }

/** Run-local, monotonic wall time. Nested phases are exclusive; a message counts once per phase.
 * Uninstrumented time is explicit rather than mislabeled as network/lock waiting. */
export class ImapSyncPhaseTimings {
  private readonly milliseconds = Object.fromEntries(IMAP_SYNC_PHASES.map(phase => [phase, 0])) as Record<ImapSyncPhase, number>
  private readonly messages = Object.fromEntries(IMAP_SYNC_PHASES.map(phase => [phase, new Set<string>()])) as Record<ImapSyncPhase, Set<string>>
  private readonly stack: Frame[] = []
  private readonly started: number
  private last: number

  constructor(private readonly now: () => number = () => performance.now()) {
    this.started = this.last = now()
  }

  private accrue() {
    const at = this.now()
    const active = this.stack[this.stack.length - 1]
    if (active) this.milliseconds[active.phase] += Math.max(0, at - this.last)
    this.last = at
  }

  markMessage(phase: ImapSyncPhase, message: string) {
    this.messages[phase].add(message)
  }

  begin(phase: ImapSyncPhase, message?: string): () => void {
    this.accrue()
    const frame: Frame = { phase, message: message ?? this.stack[this.stack.length - 1]?.message, closed: false }
    if (frame.message !== undefined) this.messages[phase].add(frame.message)
    this.stack.push(frame)
    return () => {
      if (frame.closed) return
      this.accrue()
      frame.closed = true
      while (this.stack[this.stack.length - 1]?.closed) this.stack.pop()
    }
  }

  async measure<T>(phase: ImapSyncPhase, work: () => T | PromiseLike<T>, message?: string): Promise<T> {
    const end = this.begin(phase, message)
    try { return await work() } finally { end() }
  }

  withCounters<T extends Record<string, unknown>>(counters: T) {
    this.accrue()
    const round = (value: number) => Math.round(value * 1000) / 1000
    const elapsed = Math.max(0, this.last - this.started)
    const measured = Object.values(this.milliseconds).reduce((sum, value) => sum + value, 0)
    return {
      ...counters,
      imap_phase_ms: Object.fromEntries(IMAP_SYNC_PHASES.map(phase => [phase, round(this.milliseconds[phase])])),
      imap_phase_messages: Object.fromEntries(IMAP_SYNC_PHASES.map(phase => [phase, this.messages[phase].size])),
      imap_elapsed_ms: round(elapsed),
      imap_unattributed_ms: round(Math.max(0, elapsed - measured)),
    }
  }
}
