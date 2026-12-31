/**
 * Statement shape of one event phase.
 *
 * A chat turn writes its events in a few phase transactions. What this file pins is the cost of
 * one phase: the session row is read once, the per-session sequence mutex is taken once and MAX
 * is asked once, no matter how many drafts the phase carries. It runs against a recording driver
 * rather than Postgres because the property under test is the number and order of statements, not
 * their result; the ordering/dedup guarantees themselves stay in the integration suite.
 */

import { CompiledQuery, DummyDriver, Kysely, PostgresDialect } from 'kysely'
import { describe, expect, it } from 'vitest'

import type { Database } from '../../../config/database'
import { openRuntimeEventBatch, persistRuntimeEventInBatch } from './emitRuntimeEvent'
import { type AnyRuntimeEventDraft } from './runtimeEvents'

const tenantId = '11111111-1111-4111-8111-111111111111'
const sessionId = '22222222-2222-4222-8222-222222222222'

function recordingDb(respond: (query: CompiledQuery) => { rows: unknown[] } | undefined) {
  const statements: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async <R>(query: CompiledQuery<R>) => {
      statements.push(query as CompiledQuery)
      return (respond(query as CompiledQuery) ?? { rows: [] }) as never
    },
    streamQuery: async function* () {
      throw new Error('Event persistence executes without streaming')
    },
  }) as never
  const dialect = new PostgresDialect({ pool: {} as never })
  dialect.createDriver = () => driver
  return { db: new Kysely<Database>({ dialect }), statements }
}

function draft(overrides: Partial<AnyRuntimeEventDraft> = {}): AnyRuntimeEventDraft {
  return {
    tenant_id: tenantId,
    session_id: sessionId,
    type: 'run.started',
    payload_json: { status_key: 'running', run_index: 1 },
    ...overrides,
  } as AnyRuntimeEventDraft
}

const sessionRow = {
  id: sessionId,
  status: 'active',
  session_type: 'task',
  source_entity_type: 'task',
  lock_status: 'idle',
  next_recheck_at: null,
}

/** The insert's VALUES order is the emitter's own; the returned envelope mirrors it. */
function insertedRow(query: CompiledQuery) {
  const [id, draftSessionId, draftTenantId, runId, stepId, eventType, payload, eventId,
    sequence, expectedNextWithinMs, occurredAt] = query.parameters as unknown[]
  return {
    id, session_id: draftSessionId, tenant_id: draftTenantId, run_id: runId, step_id: stepId,
    event_type: eventType, event_payload: payload, event_id: eventId, sequence,
    expected_next_within_ms: expectedNextWithinMs, occurred_at: occurredAt,
  }
}

function isInsert(query: CompiledQuery): boolean {
  return query.sql.startsWith('insert into "agent_session_event"')
}

function respondWith(maxSequence: string, dedup: Record<string, unknown> = {}) {
  return (query: CompiledQuery): { rows: unknown[] } | undefined => {
    if (query.sql.includes('pg_advisory_xact_lock')) return { rows: [] }
    if (query.sql.includes('from "agent_session"') && query.sql.includes('for key share')) {
      return { rows: [sessionRow] }
    }
    if (query.sql.includes('max(sequence)')) return { rows: [{ next_sequence: maxSequence }] }
    if (isInsert(query)) {
      const eventId = query.parameters[7] as string
      if (eventId in dedup) return { rows: [] }
      return { rows: [insertedRow(query)] }
    }
    if (query.sql.includes('from "agent_session_event"') && query.sql.includes('"event_id" =')) {
      const eventId = query.parameters[0] as string
      return { rows: [dedup[eventId]] }
    }
    return undefined
  }
}

describe('emitRuntimeEvent phase batch', () => {
  it('reads the session, takes the mutex and asks MAX once for five drafts', async () => {
    const { db, statements } = recordingDb(respondWith('1'))
    const drafts = Array.from({ length: 5 }, () => draft())

    await db.transaction().execute(async (trx) => {
      const batch = await openRuntimeEventBatch(trx, {
        tenantId, sessionId, durabilityReady: true,
      })
      for (const entry of drafts) {
        await persistRuntimeEventInBatch(trx, batch, entry)
      }
    })

    const sql = statements.map(entry => entry.sql)
    expect(sql.filter(text => text.includes('pg_advisory_xact_lock'))).toHaveLength(1)
    expect(sql.filter(text => text.includes('max(sequence)'))).toHaveLength(1)
    expect(sql.filter(text => text.includes('from "agent_session"') &&
      text.includes('for key share'))).toHaveLength(1)
    const inserts = statements.filter(isInsert)
    expect(inserts).toHaveLength(5)
    // One ordinal per written row, dense and in draft order.
    expect(inserts.map(query => query.parameters[8])).toEqual(['1', '2', '3', '4', '5'])
  })

  it('keeps ordinals dense when a middle draft is deduplicated', async () => {
    const dedupEventId = '33333333-3333-4333-8333-333333333333'
    const existing = {
      event_id: dedupEventId, tenant_id: tenantId, session_id: sessionId, run_id: null,
      step_id: null, sequence: '2', expected_next_within_ms: null, event_type: 'run.started',
      occurred_at: new Date('2026-12-11T09:00:00.000Z'), event_payload: { status_key: 'running' },
    }
    const { db, statements } = recordingDb(respondWith('3', { [dedupEventId]: existing }))

    const stored = await db.transaction().execute(async (trx) => {
      const batch = await openRuntimeEventBatch(trx, { tenantId, sessionId, durabilityReady: true })
      const results = []
      results.push(await persistRuntimeEventInBatch(trx, batch, draft()))
      results.push(await persistRuntimeEventInBatch(trx, batch,
        draft({ event_id: dedupEventId })))
      results.push(await persistRuntimeEventInBatch(trx, batch, draft()))
      return results
    })

    expect(stored.map(entry => entry.deduplicated)).toEqual([false, true, false])
    expect(stored.map(entry => entry.event.sequence)).toEqual(['3', '2', '4'])
    // Three INSERT statements run; the conflicting one writes no row and consumes no ordinal, so
    // the draft after it reuses the same ordinal instead of leaving a hole.
    expect(statements.filter(isInsert).map(query => query.parameters[8])).toEqual(['3', '4', '4'])
  })

  it('refuses a draft from another session before it writes anything', async () => {
    const { db, statements } = recordingDb(respondWith('1'))

    await expect(db.transaction().execute(async (trx) => {
      const batch = await openRuntimeEventBatch(trx, { tenantId, sessionId, durabilityReady: true })
      await persistRuntimeEventInBatch(trx, batch,
        draft({ session_id: '44444444-4444-4444-8444-444444444444' }))
    })).rejects.toThrow('one tenant and session')

    expect(statements.filter(isInsert)).toHaveLength(0)
  })
})