/**
 * The sessions and claims projection: what a stream of session events says is true right now.
 *
 * Two properties make this worth having as a projection rather than as rows a writer keeps up to
 * date. First, **it is a function of the events**, so replaying a fixture produces the same state
 * every time and a disagreement between two replicas is a disagreement about events, not about who
 * wrote last. Second, **liveness is derived from time rather than announced.** A host that dies
 * does not send "I died"; the message that would tell you never arrives. Anything that waits for it
 * shows a dead session as running forever, which is the failure this module exists to prevent.
 *
 * Nothing here reads a clock. `projectSessions` takes `nowMs`, so "stale" is a question the caller
 * asks at a moment, and the same events can be judged at two different moments in one test.
 */
/**
 * A started session is `running` immediately. There is no separate `starting` state, because
 * nothing transitions out of it except the first heartbeat — a session whose host never sends one
 * would sit in `starting` forever while its lease quietly lapsed, and every consumer would have to
 * re-derive that it is really just running-with-no-beat-yet.
 */
export type SessionLifecycle = 'running' | 'ended' | 'stale' | 'lost'

export interface SessionEvent {
  readonly eventId: string
  readonly sessionId: string
  readonly kind: 'started' | 'heartbeat' | 'ended'
  readonly atMs: number
  /** Present on `started`; a session claims exactly one resource for its lifetime. */
  readonly resource?: string
  /** Present on `started` and `heartbeat`: how long this session's lease is good for. */
  readonly leaseMs?: number
}

export interface SessionConflict {
  readonly sessionId: string
  readonly axis: 'resource' | 'ordering' | 'lifecycle'
  readonly detail: string
}

export interface LeaseOverlap {
  readonly resource: string
  readonly holder: string
  readonly challenger: string
  readonly fromMs: number
  readonly untilMs: number
}

export interface SessionState {
  readonly sessionId: string
  readonly resource: string | null
  readonly lifecycle: SessionLifecycle
  readonly startedAtMs: number
  readonly lastSeenAtMs: number
  readonly leaseExpiresAtMs: number | null
  readonly endedAtMs: number | null
}

export interface SessionProjection {
  readonly sessions: readonly SessionState[]
  readonly conflicts: readonly SessionConflict[]
  readonly overlaps: readonly LeaseOverlap[]
  /** Event ids that were seen more than once and applied once. */
  readonly duplicatesAbsorbed: readonly string[]
}

/**
 * How long after its lease expires a session stops being merely `stale` and is called `lost`.
 *
 * The two are different claims and deserve different words. `stale` says the lease lapsed and the
 * session may still come back — a paused laptop, a long GC. `lost` says enough time has passed that
 * waiting is no longer the reasonable reading. Collapsing them into one status forces every
 * consumer to re-derive the distinction from timestamps, and they will not all do it the same way.
 */
export const LOST_AFTER_LEASE_MS = 15 * 60_000

const compareEvents = (left: SessionEvent, right: SessionEvent): number =>
  left.atMs === right.atMs ? left.eventId.localeCompare(right.eventId) : left.atMs - right.atMs

/**
 * Projects a session stream as it stands at `nowMs`.
 *
 * Duplicate event ids are absorbed rather than applied twice, which is what makes replaying a
 * fixture idempotent: an at-least-once transport is the normal case, not the exceptional one.
 * Ordering is by `(atMs, eventId)` so two events sharing a millisecond still have one order, and
 * the projection of a shuffled fixture equals the projection of a sorted one.
 */
export const projectSessions = (
  events: readonly SessionEvent[],
  nowMs: number
): SessionProjection => {
  const seen = new Set<string>()
  const duplicatesAbsorbed: string[] = []
  const unique: SessionEvent[] = []
  for (const event of events) {
    if (seen.has(event.eventId)) {
      duplicatesAbsorbed.push(event.eventId)
      continue
    }
    seen.add(event.eventId)
    unique.push(event)
  }
  unique.sort(compareEvents)

  const states = new Map<string, SessionState>()
  const conflicts: SessionConflict[] = []

  for (const event of unique) {
    const current = states.get(event.sessionId)
    if (event.kind === 'started') {
      if (current !== undefined) {
        conflicts.push({
          sessionId: event.sessionId,
          axis: 'lifecycle',
          detail: `Session started again at ${event.atMs} while already known.`,
        })
        continue
      }
      states.set(event.sessionId, {
        sessionId: event.sessionId,
        resource: event.resource ?? null,
        lifecycle: 'running',
        startedAtMs: event.atMs,
        lastSeenAtMs: event.atMs,
        leaseExpiresAtMs: event.leaseMs === undefined ? null : event.atMs + event.leaseMs,
        endedAtMs: null,
      })
      continue
    }
    if (current === undefined) {
      conflicts.push({
        sessionId: event.sessionId,
        axis: 'ordering',
        detail: `Received "${event.kind}" before the session started.`,
      })
      continue
    }
    if (current.endedAtMs !== null) {
      conflicts.push({
        sessionId: event.sessionId,
        axis: 'lifecycle',
        detail: `Received "${event.kind}" after the session ended.`,
      })
      continue
    }
    if (event.resource !== undefined && event.resource !== current.resource) {
      conflicts.push({
        sessionId: event.sessionId,
        axis: 'resource',
        detail: `Claimed ${current.resource ?? 'nothing'} at start and ${event.resource} later.`,
      })
      continue
    }
    states.set(event.sessionId, {
      ...current,
      lifecycle: event.kind === 'ended' ? 'ended' : 'running',
      lastSeenAtMs: event.atMs,
      leaseExpiresAtMs:
        event.kind === 'ended'
          ? current.leaseExpiresAtMs
          : event.leaseMs === undefined
            ? current.leaseExpiresAtMs
            : event.atMs + event.leaseMs,
      endedAtMs: event.kind === 'ended' ? event.atMs : null,
    })
  }

  const sessions = [...states.values()]
    .map((state) => withLiveness(state, nowMs))
    .sort((left, right) => left.sessionId.localeCompare(right.sessionId))

  return {
    sessions,
    conflicts,
    overlaps: findLeaseOverlaps(sessions),
    duplicatesAbsorbed,
  }
}

const withLiveness = (state: SessionState, nowMs: number): SessionState => {
  if (state.endedAtMs !== null) return state
  if (state.leaseExpiresAtMs === null || nowMs < state.leaseExpiresAtMs) return state
  return {
    ...state,
    lifecycle: nowMs >= state.leaseExpiresAtMs + LOST_AFTER_LEASE_MS ? 'lost' : 'stale',
  }
}

/**
 * Finds resources held by two sessions whose windows overlap.
 *
 * A claim that quietly takes over a live lease is indistinguishable, after the fact, from an
 * orderly handover — both leave one holder. Reporting the overlap keeps the difference visible at
 * the moment it can still be acted on. A session that has ended or whose lease lapsed before the
 * challenger started is not an overlap: sequential holders of one resource are the normal case.
 */
const findLeaseOverlaps = (sessions: readonly SessionState[]): LeaseOverlap[] => {
  const overlaps: LeaseOverlap[] = []
  const byResource = new Map<string, SessionState[]>()
  for (const session of sessions) {
    if (session.resource === null) continue
    byResource.set(session.resource, [...(byResource.get(session.resource) ?? []), session])
  }
  for (const [resource, held] of byResource) {
    const ordered = [...held].sort((left, right) => left.startedAtMs - right.startedAtMs)
    for (let index = 0; index < ordered.length; index += 1) {
      for (let other = index + 1; other < ordered.length; other += 1) {
        const holder = ordered[index]
        const challenger = ordered[other]
        const holderUntil = holder.endedAtMs ?? holder.leaseExpiresAtMs
        if (holderUntil === null || challenger.startedAtMs >= holderUntil) continue
        overlaps.push({
          resource,
          holder: holder.sessionId,
          challenger: challenger.sessionId,
          fromMs: challenger.startedAtMs,
          untilMs: holderUntil,
        })
      }
    }
  }
  return overlaps
}
