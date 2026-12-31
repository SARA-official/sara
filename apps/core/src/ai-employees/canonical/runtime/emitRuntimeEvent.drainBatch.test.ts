import { CompiledQuery, DummyDriver, Kysely, PostgresDialect } from 'kysely'
import { describe, expect, it, vi } from 'vitest'

const drain = vi.hoisted(() => vi.fn(async () => 0))
vi.mock('./runtimeBookkeepingOutbox', async original => ({
  ...await original<object>(),
  drainChatRuntimeBookkeepingInTransaction: drain,
}))

import type { Database } from '../../../config/database'
import { openRuntimeEventBatch } from './emitRuntimeEvent'

const tenantId = '11111111-1111-4111-8111-111111111111'
const sessionId = '22222222-2222-4222-8222-222222222222'
const session = {
  id: sessionId, status: 'active', session_type: 'chat', source_entity_type: 'chat_thread',
  lock_status: 'processing', next_recheck_at: null,
}

function recordingDb() {
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async <R>(query: CompiledQuery<R>) => {
      const sql = query.sql
      if (sql.includes('from "agent_session"') && sql.includes('for key share')) return { rows: [session] } as never
      if (sql.includes('pg_advisory_xact_lock')) return { rows: [] } as never
      if (sql.includes('max(sequence)')) return { rows: [{ next_sequence: '1' }] } as never
      return { rows: [] } as never
    },
    streamQuery: async function* () {
      throw new Error('Event persistence executes without streaming')
    },
  }) as never
  const dialect = new PostgresDialect({ pool: {} as never })
  dialect.createDriver = () => driver
  return new Kysely<Database>({ dialect })
}

describe('direct runtime event batch drain', () => {
  it('drains queued chat groups through the existing phase materializer in one batch', async () => {
    drain.mockClear()
    const db = recordingDb()
    await db.transaction().execute(async trx => {
      await openRuntimeEventBatch(trx, { tenantId, sessionId, durabilityReady: true })
    })
    expect(drain).toHaveBeenCalledOnce()
    expect(drain.mock.calls[0]?.[1]).toMatchObject({
      projectionOnly: true,
      materialize: expect.any(Function),
      materializeMany: expect.any(Function),
    })
  })
})
