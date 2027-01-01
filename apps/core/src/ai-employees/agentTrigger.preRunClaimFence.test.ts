import { beforeEach, describe, expect, it, vi } from 'vitest'

const mocks = vi.hoisted(() => ({
  db: null as any,
}))

vi.mock('../config/database', () => ({
  getDatabase: () => mocks.db,
}))

vi.mock('../services/DatabaseTenantContext', () => ({
  runWithDatabaseTenantContext: (_context: unknown, run: () => unknown) => run(),
}))

import { recordScheduledWakePreRunFailure } from './agentTrigger'
import { ChatTimerRequesterUnavailableError } from './types'
import { isPreRunClaimFenceActiveForRelease, preRunClaimFenceFromPayload } from './canonical/runtime/SessionWakeInbox'

const tenantId = '20000000-0000-4000-8000-000000000001'
const sessionId = '40000000-0000-4000-8000-000000000001'
const causeId = '50000000-0000-4000-8000-000000000001'
const releaseSha = 'a'.repeat(40)
const failure = Object.assign(new Error('foreign key violation'), {
  code: '23503',
  table: 'agent_session',
  constraint: 'agent_session_agent_loop_version_fkey',
})

function recorderDatabase() {
  const state = {
    transactions: 0,
    session: {
      id: sessionId,
      tenant_id: tenantId,
      status: 'active',
      decision_state: null as string | null,
      awaiting_input: false,
      lock_status: 'processing',
      last_forced_yield_reason: null as string | null,
    },
    wakeRow: {
      id: causeId,
      tenant_id: tenantId,
      session_id: sessionId,
      processed_at: null,
      event_type: 'session.timer_wake',
      created_at: new Date('2026-10-01T12:00:00.000Z'),
      event_payload: {
        session_wake_cause: {
          schema: 'sara.session-wake-cause.v1',
          cause_id: causeId,
          tenant_id: tenantId,
          session_id: sessionId,
          source_run_id: null,
          reason: 'timer.recheck',
          available_at: '2026-10-01T12:00:00.000Z',
        },
      } as Record<string, unknown>,
    },
    events: [] as Array<Record<string, any>>,
  }

  const db: any = {
    transaction: () => ({
      execute: async (run: (trx: unknown) => Promise<unknown>) => {
        state.transactions += 1
        return run(db)
      },
    }),
    selectFrom: (table: string) => {
      const query: any = {
        select: () => query,
        selectAll: () => query,
        where: () => query,
        forUpdate: () => query,
        forNoKeyUpdate: () => query,
        executeTakeFirst: async () =>
          table === 'agent_session'
            ? state.session
            : table === 'agent_session_pending_event'
              ? state.wakeRow
              : undefined,
      }
      return query
    },
    updateTable: (table: string) => {
      let patch: Record<string, any> = {}
      const query: any = {
        set: (values: Record<string, any>) => {
          patch = values
          return query
        },
        where: () => query,
        returning: () => query,
        executeTakeFirst: async () => {
          if (table !== 'agent_session_pending_event') throw new Error(`Unexpected ${table} write`)
          state.wakeRow.event_payload = patch.event_payload
          return { id: causeId }
        },
        execute: async () => {
          if (table !== 'agent_session') throw new Error(`Unexpected ${table} write`)
          Object.assign(state.session, patch)
          return []
        },
      }
      return query
    },
    insertInto: (table: string) => {
      let inserted: Record<string, any> = {}
      const query: any = {
        values: (values: Record<string, any>) => {
          inserted = values
          return query
        },
        execute: async () => {
          if (table !== 'agent_session_event') throw new Error(`Unexpected ${table} insert`)
          state.events.push(inserted)
          return []
        },
      }
      return query
    },
  }

  return { db, state }
}

function jobData() {
  return {
    tenant_id: tenantId,
    source: 'heartbeat' as const,
    reason: 'scheduled_recheck' as const,
    scheduled_wake_claim: {
      sessionId,
      causeId,
      nextRecheckAt: '2026-10-01T12:00:00.000Z',
      sessionVersion: 7,
      updatedAt: '2026-10-01T12:00:00.000Z',
    },
  }
}

describe('scheduled wake pre-run failure recorder', () => {
  beforeEach(() => {
    mocks.db = null
  })

  it('parks the exact requester-less timer after two failures, retaining release scope and an honest reason', async () => {
    const { db, state } = recorderDatabase()
    mocks.db = db
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      await expect(recordScheduledWakePreRunFailure({ data: jobData(), workerReleaseSha: releaseSha,
        error: new ChatTimerRequesterUnavailableError() })).resolves.toEqual({
        recorded: true, blocked: attempt === 2, consecutiveFailures: attempt,
      })
    }
    const fence = preRunClaimFenceFromPayload(state.wakeRow.event_payload)
    expect(fence).toMatchObject({ cause_id: causeId, reason: 'chat_timer_requester_unavailable' })
    expect(isPreRunClaimFenceActiveForRelease(fence, releaseSha)).toBe(true)
    expect(isPreRunClaimFenceActiveForRelease(fence, 'b'.repeat(40))).toBe(false)
    expect(state.events).toHaveLength(1)
    expect(state.events[0].event_payload).toMatchObject({
      error_class: 'ChatTimerRequesterUnavailableError', reason: 'chat_timer_requester_unavailable',
    })
  })

  it('does not fence a non-timer cause for a requester-less Chat failure', async () => {
    const { db, state } = recorderDatabase()
    mocks.db = db
    state.wakeRow.event_type = 'chat.message.created'
    await expect(recordScheduledWakePreRunFailure({ data: jobData(), workerReleaseSha: releaseSha,
      error: new ChatTimerRequesterUnavailableError() })).resolves.toEqual({
      recorded: false, blocked: false, consecutiveFailures: 0,
    })
    expect(state.wakeRow.event_payload).not.toHaveProperty('pre_run_claim_fence')
    expect(state.events).toHaveLength(0)
  })

  it('persists the second identical 23503 failure as a visible blocked session without repeating its event', async () => {
    const { db, state } = recorderDatabase()
    mocks.db = db

    await expect(
      recordScheduledWakePreRunFailure({
        data: jobData(),
        workerReleaseSha: releaseSha,
        error: failure,
        now: new Date('2026-10-01T12:00:01.000Z'),
      })
    ).resolves.toEqual({ recorded: true, blocked: false, consecutiveFailures: 1 })
    expect(state.session.decision_state).toBeNull()
    expect(state.events).toHaveLength(0)

    await expect(
      recordScheduledWakePreRunFailure({
        data: jobData(),
        workerReleaseSha: releaseSha,
        error: failure,
        now: new Date('2026-10-01T12:00:02.000Z'),
      })
    ).resolves.toEqual({ recorded: true, blocked: true, consecutiveFailures: 2 })

    expect(state.wakeRow.event_payload).toMatchObject({
      pre_run_claim_fence: {
        cause_id: causeId,
        release_sha: releaseSha,
        consecutive_failures: 2,
        blocked: true,
      },
    })
    expect(state.session).toMatchObject({
      status: 'active',
      decision_state: 'blocked',
      awaiting_input: true,
      lock_status: 'yielding',
      last_forced_yield_reason: 'deterministic_agent_session_fk_setup_failure',
    })
    expect(state.events).toHaveLength(1)
    expect(state.events[0]).toMatchObject({
      event_type: 'session.force_yield',
      run_id: null,
      event_payload: {
        reason: 'deterministic_agent_session_fk_setup_failure',
        cause_id: causeId,
        consecutive_failures: 2,
        message: expect.stringContaining(
          'blocked after two identical deterministic session setup failures'
        ),
      },
    })

    await expect(
      recordScheduledWakePreRunFailure({
        data: jobData(),
        workerReleaseSha: releaseSha,
        error: failure,
        now: new Date('2026-10-01T12:00:03.000Z'),
      })
    ).resolves.toEqual({ recorded: true, blocked: true, consecutiveFailures: 2 })
    expect(state.events).toHaveLength(1)
  })

  it('does not record or park transient setup errors', async () => {
    const { db, state } = recorderDatabase()
    mocks.db = db

    await expect(
      recordScheduledWakePreRunFailure({
        data: jobData(),
        workerReleaseSha: releaseSha,
        error: Object.assign(new Error('serialization retry'), {
          code: '40001',
          table: 'agent_session',
          constraint: 'agent_session_agent_loop_version_fkey',
        }),
      })
    ).resolves.toEqual({ recorded: false, blocked: false, consecutiveFailures: 0 })

    expect(state.transactions).toBe(0)
    expect(state.wakeRow.event_payload).not.toHaveProperty('pre_run_claim_fence')
    expect(state.session).toMatchObject({
      decision_state: null,
      awaiting_input: false,
      lock_status: 'processing',
    })
    expect(state.events).toHaveLength(0)
  })
})
