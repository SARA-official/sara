import { describe, expect, it } from 'vitest'

import {
  advancePreRunClaimFence,
  loadOldestDueSessionWakeCause,
  sessionWakeCausesFromRows,
  withPreRunClaimFence,
  withSessionWakeCause,
} from './SessionWakeInbox'

const tenantId = '20000000-0000-4000-8000-000000000001'
const sessionId = '40000000-0000-4000-8000-000000000001'
const timerCauseId = '50000000-0000-4000-8000-000000000001'
const humanCauseId = '50000000-0000-4000-8000-000000000002'
const releaseA = 'a'.repeat(40)
const releaseB = 'b'.repeat(40)
const fingerprint = 'f'.repeat(64)
const now = new Date('2026-10-01T12:00:00.000Z')

function wakeRow(input: {
  causeId: string
  eventType: string
  reason: string
  availableAt: string
  createdAt: string
  payload?: Record<string, unknown>
}) {
  const rowPayload = withSessionWakeCause(input.payload ?? {}, {
    causeId: input.causeId,
    tenantId,
    sessionId,
    sourceRunId: null,
    reason: input.reason,
    availableAt: new Date(input.availableAt),
  })
  return {
    id: input.causeId,
    event_type: input.eventType,
    event_payload: rowPayload,
    created_at: new Date(input.createdAt),
  }
}

function wakeCauseDb(rows: readonly ReturnType<typeof wakeRow>[]) {
  const query: any = new Proxy(
    {},
    {
      get: (_target, key) => {
        if (key === 'then') return undefined
        if (key === 'execute') return async () => rows
        return () => query
      },
    }
  )
  return { selectFrom: () => query } as any
}

describe('session wake pre-run claim fence', () => {
  it('parks the same cause after two identical deterministic setup failures, scoped to a release', () => {
    const first = advancePreRunClaimFence({
      previous: null,
      causeId: timerCauseId,
      releaseSha: releaseA,
      failureFingerprint: fingerprint,
      at: now,
    })
    expect(first).toMatchObject({ consecutive_failures: 1, blocked: false, blocked_at: null })

    const second = advancePreRunClaimFence({
      previous: first,
      causeId: timerCauseId,
      releaseSha: releaseA,
      failureFingerprint: fingerprint,
      at: new Date(now.getTime() + 1_000),
    })
    expect(second).toMatchObject({ consecutive_failures: 2, blocked: true })

    const nextRelease = advancePreRunClaimFence({
      previous: second,
      causeId: timerCauseId,
      releaseSha: releaseB,
      failureFingerprint: fingerprint,
      at: new Date(now.getTime() + 2_000),
    })
    expect(nextRelease).toMatchObject({
      consecutive_failures: 1,
      blocked: false,
      release_sha: releaseB,
    })
  })

  it('suppresses a fenced timer cause while selecting a newer human cause and keeps fence metadata out of model payload', async () => {
    const first = advancePreRunClaimFence({
      previous: null,
      causeId: timerCauseId,
      releaseSha: releaseA,
      failureFingerprint: fingerprint,
      at: now,
    })
    const fence = advancePreRunClaimFence({
      previous: first,
      causeId: timerCauseId,
      releaseSha: releaseA,
      failureFingerprint: fingerprint,
      at: new Date(now.getTime() + 1_000),
    })
    const timer = wakeRow({
      causeId: timerCauseId,
      eventType: 'session.timer_wake',
      reason: 'timer.recheck',
      availableAt: '2026-10-01T11:58:00.000Z',
      createdAt: '2026-10-01T11:58:00.000Z',
      payload: { timer_kind: 'recheck' },
    })
    timer.event_payload = withPreRunClaimFence(timer.event_payload, fence)
    const human = wakeRow({
      causeId: humanCauseId,
      eventType: 'session.user_message',
      reason: 'human.comment',
      availableAt: '2026-10-01T11:59:00.000Z',
      createdAt: '2026-10-01T11:59:00.000Z',
      payload: { comment_id: 'human-1' },
    })

    const selected = await loadOldestDueSessionWakeCause({
      db: wakeCauseDb([timer, human]),
      tenantId,
      sessionId,
      now,
      releaseSha: releaseA,
    })
    expect(selected).toEqual({
      causeId: humanCauseId,
      availableAt: new Date('2026-10-01T11:59:00.000Z'),
    })
    expect(sessionWakeCausesFromRows([timer], { tenantId, sessionId })[0]?.payload).toEqual({
      timer_kind: 'recheck',
    })
  })

  it('reports the fenced cause when it is alone, then permits it under a different verified release', async () => {
    const first = advancePreRunClaimFence({
      previous: null,
      causeId: timerCauseId,
      releaseSha: releaseA,
      failureFingerprint: fingerprint,
      at: now,
    })
    const fence = advancePreRunClaimFence({
      previous: first,
      causeId: timerCauseId,
      releaseSha: releaseA,
      failureFingerprint: fingerprint,
      at: new Date(now.getTime() + 1_000),
    })
    const timer = wakeRow({
      causeId: timerCauseId,
      eventType: 'session.timer_wake',
      reason: 'timer.recheck',
      availableAt: '2026-10-01T11:58:00.000Z',
      createdAt: '2026-10-01T11:58:00.000Z',
    })
    timer.event_payload = withPreRunClaimFence(timer.event_payload, fence)
    const db = wakeCauseDb([timer])

    await expect(
      loadOldestDueSessionWakeCause({ db, tenantId, sessionId, now, releaseSha: releaseA })
    ).resolves.toMatchObject({ causeId: timerCauseId, blockedForRelease: true })
    await expect(
      loadOldestDueSessionWakeCause({ db, tenantId, sessionId, now, releaseSha: releaseB })
    ).resolves.toEqual({
      causeId: timerCauseId,
      availableAt: new Date('2026-10-01T11:58:00.000Z'),
    })
    await expect(loadOldestDueSessionWakeCause({ db, tenantId, sessionId, now })).resolves.toEqual({
      causeId: timerCauseId,
      availableAt: new Date('2026-10-01T11:58:00.000Z'),
      blockedForRelease: true,
    })
  })
})
