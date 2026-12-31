import { LOST_AFTER_LEASE_MS, projectSessions, type SessionEvent } from '@sara/plugin-contracts'
import { describe, expect, it } from 'vitest'

/**
 * DEV-406's exit proofs: session state, conflict, stale/lost, lease overlap, and an idempotent
 * fixture projection.
 *
 * The gate is here rather than beside the projector for the reason recorded in #867: the gate
 * registry selects no plugin path, so a test in `plugins/dev-control` would never run in CI.
 */
const T0 = Date.parse('2026-09-08T00:00:00.000Z')
const MINUTE = 60_000
const LEASE = 5 * MINUTE

const started = (sessionId: string, atMs: number, resource: string): SessionEvent => ({
  eventId: `${sessionId}-started`,
  sessionId,
  kind: 'started',
  atMs,
  resource,
  leaseMs: LEASE,
})
const heartbeat = (sessionId: string, atMs: number, n = 1): SessionEvent => ({
  eventId: `${sessionId}-beat-${n}`,
  sessionId,
  kind: 'heartbeat',
  atMs,
  leaseMs: LEASE,
})
const ended = (sessionId: string, atMs: number): SessionEvent => ({
  eventId: `${sessionId}-ended`,
  sessionId,
  kind: 'ended',
  atMs,
})

const FIXTURE: readonly SessionEvent[] = [
  started('s1', T0, 'worktree-a'),
  heartbeat('s1', T0 + MINUTE),
  started('s2', T0 + 2 * MINUTE, 'worktree-b'),
  ended('s1', T0 + 3 * MINUTE),
]

describe('sessions and claims projection', () => {
  it('derives lifecycle from the event stream', () => {
    const projection = projectSessions(FIXTURE, T0 + 3 * MINUTE)
    expect(projection.sessions.map((s) => [s.sessionId, s.lifecycle])).toEqual([
      ['s1', 'ended'],
      ['s2', 'running'],
    ])
    expect(projection.conflicts).toEqual([])
    expect(projection.overlaps).toEqual([])
  })

  it('projects the same fixture identically however it arrives', () => {
    const once = projectSessions(FIXTURE, T0 + 3 * MINUTE)
    const shuffled = [...FIXTURE].reverse()
    const twice = projectSessions([...shuffled, ...FIXTURE], T0 + 3 * MINUTE)
    expect(twice.sessions).toEqual(once.sessions)
    expect(twice.conflicts).toEqual(once.conflicts)
    // The duplicates were absorbed, not applied: an at-least-once transport is the normal case.
    expect(twice.duplicatesAbsorbed.length).toBe(FIXTURE.length)
  })

  it('records a conflict instead of letting the last writer win', () => {
    const projection = projectSessions(
      [
        started('s1', T0, 'worktree-a'),
        { ...heartbeat('s1', T0 + MINUTE), resource: 'worktree-b' },
        { ...started('s1', T0 + 2 * MINUTE, 'worktree-a'), eventId: 's1-restarted' },
        heartbeat('s9', T0, 2),
        ended('s1', T0 + 3 * MINUTE),
        heartbeat('s1', T0 + 4 * MINUTE, 3),
      ],
      T0 + 4 * MINUTE
    )
    // Ordering is by (atMs, eventId), not by arrival, so the out-of-order heartbeat for an unknown
    // session is judged first even though it was appended in the middle.
    expect(projection.conflicts.map((c) => c.axis)).toEqual([
      'ordering',
      'resource',
      'lifecycle',
      'lifecycle',
    ])
    // The session kept the resource it claimed at start; the disagreement did not overwrite it.
    expect(projection.sessions.find((s) => s.sessionId === 's1')?.resource).toBe('worktree-a')
  })

  it('calls a lapsed session stale, and only later lost', () => {
    const events = [started('s1', T0, 'worktree-a')]
    const expiry = T0 + LEASE
    expect(projectSessions(events, expiry - 1).sessions[0].lifecycle).toBe('running')
    expect(projectSessions(events, expiry).sessions[0].lifecycle).toBe('stale')
    expect(projectSessions(events, expiry + LOST_AFTER_LEASE_MS - 1).sessions[0].lifecycle).toBe(
      'stale'
    )
    expect(projectSessions(events, expiry + LOST_AFTER_LEASE_MS).sessions[0].lifecycle).toBe('lost')
    // A session that ended is neither: it was closed, not lost.
    expect(
      projectSessions([...events, ended('s1', T0 + MINUTE)], expiry + LOST_AFTER_LEASE_MS)
        .sessions[0].lifecycle
    ).toBe('ended')
  })

  it('reports two sessions holding one resource at the same time', () => {
    const projection = projectSessions(
      [started('s1', T0, 'worktree-a'), started('s2', T0 + MINUTE, 'worktree-a')],
      T0 + MINUTE
    )
    expect(projection.overlaps).toEqual([
      {
        resource: 'worktree-a',
        holder: 's1',
        challenger: 's2',
        fromMs: T0 + MINUTE,
        untilMs: T0 + LEASE,
      },
    ])
  })

  it('does not call sequential holders of one resource an overlap', () => {
    const projection = projectSessions(
      [
        started('s1', T0, 'worktree-a'),
        ended('s1', T0 + MINUTE),
        started('s2', T0 + 2 * MINUTE, 'worktree-a'),
      ],
      T0 + 2 * MINUTE
    )
    expect(projection.overlaps).toEqual([])
  })
})
