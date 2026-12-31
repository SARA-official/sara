import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { sql } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestDb, createTenantContextTestDb } from '../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { ChatTurnLifecycleService } from './ChatTurnLifecycleService'

// vitest.integration's canonical integration-guard verifies the isolated server identity before
// fixtures run. Both helpers refuse live/non-isolated URLs; no provider is invoked.
const admin = createTestDb()
const runtime = createTenantContextTestDb()
const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2'
const agentId = '11111111-bbbb-4111-8111-111111111111'
const threadId = randomUUID()
const messageId = randomUUID()
const actor = { tenantId, userId, tenantRole: 'admin', isPlatformAdmin: false }
const asActor = <T>(operation: () => T) => runWithDatabaseTenantContext(actor, operation)
function signal<T = void>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

beforeAll(async () => {
  expect(await admin.selectFrom('user_profiles').select('id')
    .where('tenant_id', '=', tenantId).where('user_id', '=', userId).executeTakeFirst()).toBeTruthy()
  expect(await admin.selectFrom('agent').select('id')
    .where('tenant_id', '=', tenantId).where('id', '=', agentId).executeTakeFirst()).toBeTruthy()
  await admin.insertInto('chat_threads').values({ id: threadId, tenant_id: tenantId,
    owner_user_id: userId, visibility: 'private', title: 'Controlled turn/arrival lock-order test' } as never).execute()
  await admin.insertInto('chat_messages').values({ id: messageId, thread_id: threadId, role: 'user',
    content: 'Synthetic isolated message; no provider work requested.' } as never).execute()
})
afterAll(async () => {
  try {
    await admin.deleteFrom('chat_turn').where('tenant_id', '=', tenantId).where('user_message_id', '=', messageId).execute()
    await admin.deleteFrom('chat_messages').where('id', '=', messageId).execute()
    await admin.deleteFrom('chat_threads').where('tenant_id', '=', tenantId).where('id', '=', threadId).execute()
  } finally { await Promise.all([admin.destroy(), runtime.destroy()]) }
})

describe('actual Postgres Chat turn/arrival FK lock order', () => {
  it('waits for the source message before holding the thread, so arrival can finish and duplicate admission returns one turn', async () => {
    const before = await sql<{ deadlocks: string }>`SELECT deadlocks::text AS deadlocks
      FROM pg_stat_database WHERE datname = current_database()`.execute(admin)
    const messageLocked = signal<number>(), requestThreadLock = signal(), threadLocked = signal()
    const arrival = asActor(() => runtime.transaction().execute(async trx => {
      await sql`SET LOCAL lock_timeout = '2s'`.execute(trx)
      const identity = await sql<{ actor: string; platform_admin: string; pid: number }>`
        SELECT current_user AS actor, current_setting('app.is_platform_admin', true) AS platform_admin,
          pg_backend_pid() AS pid`.execute(trx)
      expect(identity.rows[0]?.actor).toBe('sara_app')
      expect(identity.rows[0]?.platform_admin).toBe('false')
      await trx.selectFrom('chat_messages').select('id').where('id', '=', messageId).forUpdate().executeTakeFirstOrThrow()
      messageLocked.resolve(identity.rows[0]!.pid)
      await requestThreadLock.promise
      await trx.selectFrom('chat_threads').select('id').where('tenant_id', '=', tenantId)
        .where('id', '=', threadId).forUpdate().executeTakeFirstOrThrow()
      threadLocked.resolve()
    }))
    // Observe an early failure immediately; never strand the controlled lock on a failed assertion.
    void arrival.catch(() => { requestThreadLock.resolve() })
    let turn: Promise<Awaited<ReturnType<ChatTurnLifecycleService['createOrGet']>>> | undefined
    try {
      const arrivalPid = await Promise.race([messageLocked.promise, arrival.then(() => {
        throw new Error('Arrival ended before its source-message lock was acquired')
      })])
      const service = new ChatTurnLifecycleService(runtime, null, { register: async () => undefined } as never, null, false)
      const input = { tenantId, threadId, userMessageId: messageId, requestedByUserId: userId,
        agentId, agentLoopVersion: 'canonical', agentSessionId: null }
      turn = asActor(() => service.createOrGet(input))
      void turn.catch(() => undefined)
      let blockedSource = false
      const deadline = Date.now() + 2500
      do {
        const waiting = await sql<{ waiting: boolean }>`SELECT EXISTS (
          SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
            AND wait_event_type = 'Lock' AND ${arrivalPid} = ANY(pg_blocking_pids(pid))
            AND query ILIKE '%for key share of "chat_messages"%'
        ) AS waiting`.execute(admin)
        blockedSource = waiting.rows[0]?.waiting === true
        if (!blockedSource) await delay(10)
      } while (!blockedSource && Date.now() < deadline)
      expect(blockedSource, 'Actual createOrGet must wait at source KEY SHARE, before any thread FK lock').toBe(true)
      requestThreadLock.resolve()
      await Promise.race([threadLocked.promise, arrival])
      await arrival
      const created = await turn
      expect((await asActor(() => service.createOrGet(input))).id).toBe(created.id)
      const rows = await admin.selectFrom('chat_turn').select('id').where('tenant_id', '=', tenantId)
        .where('user_message_id', '=', messageId).execute()
      expect(rows.map(row => row.id)).toEqual([created.id])
      const after = await sql<{ deadlocks: string }>`SELECT deadlocks::text AS deadlocks
        FROM pg_stat_database WHERE datname = current_database()`.execute(admin)
      expect(after.rows[0]?.deadlocks).toBe(before.rows[0]?.deadlocks)
    } finally {
      requestThreadLock.resolve()
      await Promise.allSettled([arrival, ...(turn ? [turn] : [])])
    }
  })
})
