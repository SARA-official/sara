export interface ActivityDurationSnapshot {
  durationMs: number
  activeDurationMs: number
  idleDurationMs: number
  wallDurationMs: number
}

export class ActivityDurationTracker {
  private activeMs = 0
  private idleMs = 0
  private lastVisibleAt: number
  private visible = true

  constructor(
    private readonly startedAt: number,
    private readonly idleThresholdMs: number
  ) {
    this.lastVisibleAt = startedAt
  }

  private accumulate(now: number): void {
    if (!this.visible) return
    const gap = Math.max(0, now - this.lastVisibleAt)
    this.activeMs += Math.min(gap, this.idleThresholdMs)
    this.idleMs += Math.max(0, gap - this.idleThresholdMs)
    this.lastVisibleAt = now
  }

  markActivity(now: number): void {
    this.accumulate(now)
  }

  hide(now: number): void {
    this.accumulate(now)
    this.visible = false
  }

  show(now: number): void {
    this.visible = true
    this.lastVisibleAt = now
  }

  snapshot(now: number): ActivityDurationSnapshot {
    this.accumulate(now)
    return {
      durationMs: this.activeMs + this.idleMs,
      activeDurationMs: this.activeMs,
      idleDurationMs: this.idleMs,
      wallDurationMs: Math.max(0, now - this.startedAt),
    }
  }
}
