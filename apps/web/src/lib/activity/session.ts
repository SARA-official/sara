export const SESSION_INACTIVE_GAP_MS = 30 * 60 * 1000

const SESSION_ID_KEY = 'sara.activity.session_id'
const SESSION_STARTED_AT_KEY = 'sara.activity.session_started_at'
const SESSION_LAST_ACTIVITY_KEY = 'sara.activity.last_seen_at'
const SESSION_ANNOUNCED_KEY = 'sara.activity.announced_session_id'

export interface ActivitySession {
  id: string
  startedAt: number
  lastActivityAt: number
}

export interface ActivitySessionTransition {
  previous: ActivitySession
  next: ActivitySession
}

type SessionStorage = Pick<Storage, 'getItem' | 'setItem'>

export class ActivitySessionManager {
  private current: ActivitySession | null = null

  constructor(
    private readonly storage: SessionStorage | null,
    private readonly createId: () => string
  ) {}

  private persist(session: ActivitySession): void {
    this.storage?.setItem(SESSION_ID_KEY, session.id)
    this.storage?.setItem(SESSION_STARTED_AT_KEY, String(session.startedAt))
    this.storage?.setItem(SESSION_LAST_ACTIVITY_KEY, String(session.lastActivityAt))
  }

  private load(now: number): ActivitySession | null {
    const id = this.storage?.getItem(SESSION_ID_KEY)
    const startedAt = Number(this.storage?.getItem(SESSION_STARTED_AT_KEY) || '0')
    const lastActivityAt = Number(this.storage?.getItem(SESSION_LAST_ACTIVITY_KEY) || '0')
    if (!id || !startedAt || !lastActivityAt || now - lastActivityAt >= SESSION_INACTIVE_GAP_MS) {
      return null
    }
    return { id, startedAt, lastActivityAt }
  }

  ensure(now: number): ActivitySession {
    if (this.current) return this.current
    this.current = this.load(now) ?? { id: this.createId(), startedAt: now, lastActivityAt: now }
    this.persist(this.current)
    return this.current
  }

  markActivity(now: number): ActivitySessionTransition | null {
    const current = this.ensure(now)
    if (now - current.lastActivityAt < SESSION_INACTIVE_GAP_MS) {
      current.lastActivityAt = now
      this.persist(current)
      return null
    }

    const next = { id: this.createId(), startedAt: now, lastActivityAt: now }
    this.current = next
    this.persist(next)
    return { previous: { ...current }, next: { ...next } }
  }

  isAnnounced(sessionId: string): boolean {
    return this.storage?.getItem(SESSION_ANNOUNCED_KEY) === sessionId
  }

  markAnnounced(sessionId: string): void {
    this.storage?.setItem(SESSION_ANNOUNCED_KEY, sessionId)
  }
}
