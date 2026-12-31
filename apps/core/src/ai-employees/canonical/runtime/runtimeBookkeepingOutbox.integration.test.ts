import { prepareChatWorkingStateEvent, emitChatWorkingStateEvents } from './DeferredChatWorkingState'
/** C4: one isolated SQL rehearsal and the real enqueue/projection/restart transaction boundaries. */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { sql, type Transaction } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { Database } from '../../../config/database'
import { runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { createTestDb, requireDraftMigrationTestDatabaseUrl } from '../../../tests/heartbeat/test-fixtures'
import { captureDeferredBrokerProgress, replayDeferredBrokerProgress } from '../../../toolbroker/DeferredBrokerProgress'
import { applyDeferredToolBrokerSessionMutation, type DeferredToolBrokerSessionMutation } from '../../../toolbroker/ToolBrokerSessionService'
import { createChatRuntimeEventBuffer, enqueueChatRuntimeEvents, persistRuntimeEventInTransaction } from './emitRuntimeEvent'
import type { RuntimeEventDraft, RuntimeEventEnvelope } from './runtimeEvents'
import {
  drainChatRuntimeBookkeeping,
  drainChatRuntimeBookkeepingInTransaction,
  deliverChatRuntimeBookkeepingInTransaction,
  enqueueChatRuntimeEventGroup,
  createChatRuntimeBookkeepingBuffer,
  recoverChatRuntimeBookkeepingForTenant,
  type ChatRuntimeBookkeepingGroup,
} from './runtimeBookkeepingOutbox'

// This guard refuses every remote/live URL before this file may apply SQL or create fixtures.
const connectionString = requireDraftMigrationTestDatabaseUrl()
const db = createTestDb()
const tenants = [randomUUID(), randomUUID()] as const
const agents = [randomUUID(), randomUUID()] as const
const migration = resolve(__dirname, '../../../../../../database/migrations/V20261029003500__chat_runtime_bookkeeping_outbox.sql')
const brokerMigration = resolve(__dirname, '../../../../../../database/migrations/V20261029032500__broker_bookkeeping_payload_v2.sql')
const workingMigration = resolve(__dirname, '../../../../../../database/migrations/V20261029054000__working_bookkeeping_payload_v3.sql')
const workingValidationMigration = resolve(__dirname, '../../../../../../database/migrations/V20261029054001__validate_working_bookkeeping_payload_v3.sql')
const brokerValidationMigration = resolve(__dirname, '../../../../../../database/migrations/V20261029032501__validate_broker_bookkeeping_payload_v2.sql')
const sessionMigration = resolve(__dirname, '../../../../../../database/migrations/V20261029100000__broker_session_bookkeeping_payload_v4.sql')
const sessionValidationMigration = resolve(__dirname, '../../../../../../database/migrations/V20261029100001__validate_broker_session_bookkeeping_payload_v4.sql')
const sessionContextMigration = resolve(__dirname, '../../../../../../database/migrations/V20261029125000__broker_session_context_payload_v5.sql')
const sessionContextValidationMigration = resolve(__dirname, '../../../../../../database/migrations/V20261029125001__validate_broker_session_context_payload_v5.sql')

interface ChatFixture { tenantId: string; sessionId: string; runId: string; threadId: string }
const within = <T>(tenantId: string, operation: () => T): T => runWithDatabaseTenantContext({
  tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false,
}, operation)

async function fixture(tenantIndex = 0): Promise<ChatFixture> {
  const tenantId = tenants[tenantIndex]!
  const sessionId = randomUUID(), runId = randomUUID(), threadId = randomUUID()
  await db.insertInto('agent_session').values({ id: sessionId, tenant_id: tenantId,
    session_type: 'chat', source_entity_type: 'chat_thread', source_entity_id: threadId,
    agent_id: agents[tenantIndex]!, agent_loop_version: 'canonical',
  } as never).execute()
  const now = new Date()
  await db.insertInto('agent_session_run').values({ id: runId, session_id: sessionId, tenant_id: tenantId,
    run_type: 'chat', execution_mode: 'native', agent_loop_version: 'canonical',
    started_at: now, finished_at: now, created_at: now, updated_at: now,
  } as never).execute()
  return { tenantId, sessionId, runId, threadId }
}

async function brokerFixture(own: ChatFixture): Promise<string> {
  const id = randomUUID()
  await sql`INSERT INTO tool_broker_run (id, tenant_id, agent_session_id, agent_session_run_id,
    idempotency_key, capability_id, capability_version, normalized_schema_version, status)
    VALUES (${id}::uuid, ${own.tenantId}::uuid, ${own.sessionId}::uuid, ${own.runId}::uuid,
      ${`n19:${id}`}, 'n19.isolated.read', '1', '1', 'completed')`.execute(db)
  return id
}

async function brokerSessionFixture(own: ChatFixture, brokerId: string): Promise<string> {
  const sessionId = randomUUID()
  await sql`INSERT INTO public.tool_broker_session(id,tenant_id,agent_session_id,status,goal,expires_at)
    VALUES(${sessionId}::uuid,${own.tenantId}::uuid,${own.sessionId}::uuid,'idle','isolated v4 recovery',now()+interval '1 day')`.execute(db)
  await db.updateTable('tool_broker_run').set({ tool_broker_session_id: sessionId })
    .where('tenant_id', '=', own.tenantId).where('id', '=', brokerId).execute()
  return sessionId
}

function group(input: ChatFixture, eventId = randomUUID(), occurredAt = new Date().toISOString()) {
  return { db, tenantId: input.tenantId, sessionId: input.sessionId, runId: input.runId,
    drafts: [{ event_id: eventId, tenant_id: input.tenantId, session_id: input.sessionId,
      run_id: input.runId, occurred_at: occurredAt, type: 'run.started',
      payload_json: { status_key: 'running', run_index: 1 },
    } as RuntimeEventDraft<'run.started'>],
    context: { sourceType: 'chat' as const, userId: null, hatId: null,
      externalSideEffectByEventId: { [eventId]: null } },
  }
}

async function materialize(trx: Transaction<Database>, pending: ChatRuntimeBookkeepingGroup) {
  const events: RuntimeEventEnvelope[] = []
  for (const draft of pending.drafts) events.push((await persistRuntimeEventInTransaction(trx, draft as RuntimeEventDraft, {
    bookkeepingDrained: true, durabilityReady: false,
  })).event)
  return events
}

async function counts(input: ChatFixture) {
  const result = await sql<{ events: number; activities: number; progress: number; delivered: number }>`
    SELECT
      (SELECT count(*)::int FROM agent_session_event
        WHERE tenant_id=${input.tenantId}::uuid AND session_id=${input.sessionId}::uuid) AS events,
      (SELECT count(*)::int FROM activity_events
        WHERE tenant_id=${input.tenantId}::uuid AND session_id=${input.sessionId}::uuid) AS activities,
      (SELECT count(*)::int FROM agent_session_progress_event
        WHERE tenant_id=${input.tenantId}::uuid AND session_id=${input.sessionId}::uuid) AS progress,
      (SELECT count(*)::int FROM chat_runtime_bookkeeping_outbox
        WHERE tenant_id=${input.tenantId}::uuid AND session_id=${input.sessionId}::uuid
          AND state='delivered') AS delivered
  `.execute(db)
  return result.rows[0]
}

describe('Chat runtime bookkeeping outbox', () => {
  beforeAll(async () => {
    const client = new pg.Client({ connectionString })
    await client.connect()
    try {
      const exists = await client.query("SELECT to_regclass('public.chat_runtime_bookkeeping_outbox') AS table_name")
      if (exists.rows[0].table_name === null) {
        await client.query('BEGIN')
        try { await client.query(readFileSync(migration, 'utf8')); await client.query('COMMIT') }
        catch (error) { await client.query('ROLLBACK'); throw error }
      }
      const format = await client.query("SELECT pg_get_constraintdef(oid) AS definition, convalidated FROM pg_constraint WHERE conrelid='public.chat_runtime_bookkeeping_outbox'::regclass AND conname='chat_runtime_bookkeeping_outbox_payload_check'")
      if (!format.rows[0]?.definition.includes("'2'")) {
        await client.query('BEGIN')
        try { await client.query(readFileSync(brokerMigration, 'utf8')); await client.query('COMMIT') }
        catch (error) { await client.query('ROLLBACK'); throw error }
      }
      if (!format.rows[0]?.definition.includes("'2'") || !format.rows[0]?.convalidated) {
        // A separate transaction proves the production split: no validation scan while the
        // preceding replacement still owns ACCESS EXCLUSIVE.
        await client.query('BEGIN')
        try { await client.query(readFileSync(brokerValidationMigration, 'utf8')); await client.query('COMMIT') }
        catch (error) { await client.query('ROLLBACK'); throw error }
      }
      const workingFormat = await client.query("SELECT pg_get_constraintdef(oid) AS definition, convalidated FROM pg_constraint WHERE conrelid='public.chat_runtime_bookkeeping_outbox'::regclass AND conname='chat_runtime_bookkeeping_outbox_payload_check'")
      if (!workingFormat.rows[0]?.definition.includes("'3'")) {
        await client.query('BEGIN')
        try { await client.query(readFileSync(workingMigration, 'utf8')); await client.query('COMMIT') }
        catch (error) { await client.query('ROLLBACK'); throw error }
      }
      if (!workingFormat.rows[0]?.definition.includes("'3'") || !workingFormat.rows[0]?.convalidated) {
        await client.query('BEGIN')
        try { await client.query(readFileSync(workingValidationMigration, 'utf8')); await client.query('COMMIT') }
        catch (error) { await client.query('ROLLBACK'); throw error }
      }
      const sessionFormat = await client.query("SELECT pg_get_constraintdef(oid) AS definition, convalidated FROM pg_constraint WHERE conrelid='public.chat_runtime_bookkeeping_outbox'::regclass AND conname='chat_runtime_bookkeeping_outbox_payload_check'")
      if (!sessionFormat.rows[0]?.definition.includes("'4'")) {
        await client.query('BEGIN')
        try { await client.query(readFileSync(sessionMigration, 'utf8')); await client.query('COMMIT') }
        catch (error) { await client.query('ROLLBACK'); throw error }
      }
      if (!sessionFormat.rows[0]?.definition.includes("'4'") || !sessionFormat.rows[0]?.convalidated) {
        await client.query('BEGIN')
        try { await client.query(readFileSync(sessionValidationMigration, 'utf8')); await client.query('COMMIT') }
        catch (error) { await client.query('ROLLBACK'); throw error }
      }
      const sessionContextFormat = await client.query("SELECT pg_get_constraintdef(oid) AS definition, convalidated FROM pg_constraint WHERE conrelid='public.chat_runtime_bookkeeping_outbox'::regclass AND conname='chat_runtime_bookkeeping_outbox_payload_check'")
      if (!sessionContextFormat.rows[0]?.definition.includes("'5'")) {
        await client.query('BEGIN')
        try { await client.query(readFileSync(sessionContextMigration, 'utf8')); await client.query('COMMIT') }
        catch (error) { await client.query('ROLLBACK'); throw error }
      }
      if (!sessionContextFormat.rows[0]?.definition.includes("'5'") || !sessionContextFormat.rows[0]?.convalidated) {
        await client.query('BEGIN')
        try { await client.query(readFileSync(sessionContextValidationMigration, 'utf8')); await client.query('COMMIT') }
        catch (error) { await client.query('ROLLBACK'); throw error }
      }
      const ready = await client.query("SELECT convalidated FROM pg_constraint WHERE conrelid='public.chat_runtime_bookkeeping_outbox'::regclass AND conname='chat_runtime_bookkeeping_outbox_payload_check'")
      expect(ready.rows[0]?.convalidated).toBe(true)
    } finally { await client.end() }
    for (const [index, tenantId] of tenants.entries()) {
      await db.insertInto('tenant').values({ id: tenantId, name: `C4 isolated ${index}` } as never).execute()
      await db.insertInto('agent').values({ id: agents[index]!, tenant_id: tenantId,
        name: `c4-outbox-${index}`, agent_key: `c4-${agents[index]}`, display_name: 'C4 isolated',
        role: 'communicator', capabilities: [], active_projects: [], status: 'active', created_by: 'system',
        created_at: new Date(), updated_at: new Date(),
      } as never).execute()
    }
  })

  afterAll(async () => {
    try {
      // Only this file's synthetic tenants, on the already-guarded isolated database.
      await sql`DELETE FROM chat_runtime_bookkeeping_outbox WHERE tenant_id=ANY(${[...tenants]}::uuid[])`.execute(db)
      await db.deleteFrom('agent_session_progress_event').where('tenant_id', 'in', [...tenants]).execute()
      await db.deleteFrom('agent_session_event').where('tenant_id', 'in', [...tenants]).execute()
      await sql`DELETE FROM activity_events WHERE tenant_id=ANY(${[...tenants]}::uuid[])`.execute(db)
      await sql`DELETE FROM activity_event_ingest_key WHERE tenant_id=ANY(${[...tenants]}::uuid[])`.execute(db)
      await db.deleteFrom('tool_broker_progress_event').where('tenant_id', 'in', [...tenants]).execute()
      await db.deleteFrom('tool_broker_run').where('tenant_id', 'in', [...tenants]).execute()
      await db.deleteFrom('tool_broker_session').where('tenant_id', 'in', [...tenants]).execute()
      await db.deleteFrom('agent_session_run').where('tenant_id', 'in', [...tenants]).execute()
      await db.deleteFrom('agent_session').where('tenant_id', 'in', [...tenants]).execute()
      await db.deleteFrom('agent').where('tenant_id', 'in', [...tenants]).execute()
      await db.deleteFrom('tenant').where('id', 'in', [...tenants]).execute()
    } finally { await db.destroy() }
  })

  it('applies the real migration with FORCE RLS, minimal grants and two-tenant allow/deny', async () => {
    const own = await fixture(), foreign = await fixture(1)
    const ownEntry = await within(own.tenantId, () => enqueueChatRuntimeEventGroup(group(own)))
    await within(foreign.tenantId, () => enqueueChatRuntimeEventGroup(group(foreign)))
    const client = new pg.Client({ connectionString })
    await client.connect()
    try {
      const metadata = await client.query(`SELECT pg_get_userbyid(relowner) AS owner,
        relrowsecurity, relforcerowsecurity FROM pg_class
        WHERE oid='public.chat_runtime_bookkeeping_outbox'::regclass`)
      expect(metadata.rows).toEqual([{ owner: 'sara_migration_admin', relrowsecurity: true, relforcerowsecurity: true }])
      const grants = await client.query(`SELECT COALESCE(role.rolname, 'PUBLIC') AS grantee, acl.privilege_type
        FROM pg_class AS relation CROSS JOIN LATERAL aclexplode(relation.relacl) AS acl
        LEFT JOIN pg_roles AS role ON role.oid=acl.grantee
        WHERE relation.oid='public.chat_runtime_bookkeeping_outbox'::regclass
          AND acl.grantee<>relation.relowner ORDER BY grantee, acl.privilege_type`)
      expect(grants.rows).toEqual(['INSERT', 'SELECT', 'UPDATE'].map(privilege_type => ({ grantee: 'sara_app', privilege_type })))

      await client.query('BEGIN')
      await client.query('SET LOCAL ROLE sara_app')
      await client.query(`SELECT set_config('app.tenant_id',$1,true), set_config('app.user_id','',true),
        set_config('app.tenant_role','worker',true), set_config('app.is_platform_admin','false',true)`, [own.tenantId])
      expect((await client.query('SELECT id FROM chat_runtime_bookkeeping_outbox WHERE tenant_id=$1', [own.tenantId])).rows).toHaveLength(1)
      expect((await client.query('SELECT id FROM chat_runtime_bookkeeping_outbox WHERE tenant_id=$1', [foreign.tenantId])).rows).toHaveLength(0)
      expect((await client.query("UPDATE chat_runtime_bookkeeping_outbox SET last_error_code='C4_PROOF' WHERE tenant_id=$1 RETURNING id", [foreign.tenantId])).rowCount).toBe(0)
      expect((await client.query("UPDATE chat_runtime_bookkeeping_outbox SET last_error_code='C4_PROOF' WHERE id=$1 RETURNING id", [ownEntry.id])).rowCount).toBe(1)
      const insert = `INSERT INTO chat_runtime_bookkeeping_outbox
        (id,tenant_id,session_id,run_id,append_ordinal,group_key,payload_json)
        VALUES ($1,$2,$3,$4,2,$5,$6::jsonb)`
      const payload = (item: ChatFixture) => {
        const prepared = group(item)
        return JSON.stringify({ version: 1, drafts: prepared.drafts, context: prepared.context })
      }
      await expect(client.query(insert, [randomUUID(), own.tenantId, own.sessionId, own.runId, randomUUID(), payload(own)])).resolves.toMatchObject({ rowCount: 1 })
      await expect(client.query(insert, [randomUUID(), foreign.tenantId, foreign.sessionId, foreign.runId, randomUUID(), payload(foreign)])).rejects.toMatchObject({ code: '42501' })
    } finally { await client.query('ROLLBACK'); await client.end() }
  })

  it('retains original identity/time on uncertain acknowledgement and rejects mismatched run/session', async () => {
    const own = await fixture(), other = await fixture()
    const original = group(own)
    const first = await within(own.tenantId, () => enqueueChatRuntimeEventGroup(original))
    const retry = { ...original, drafts: original.drafts.map(draft => ({ ...draft,
      occurred_at: new Date(Date.parse(draft.occurred_at!) + 1000).toISOString(),
      payload_json: { status_key: 'running' as const, run_index: 999 },
    })) }
    expect(await within(own.tenantId, () => enqueueChatRuntimeEventGroup(retry))).toEqual(first)
    const stored = await sql<{ payload_json: ChatRuntimeBookkeepingGroup }>`SELECT payload_json
      FROM chat_runtime_bookkeeping_outbox WHERE id=${first.id}::uuid`.execute(db)
    expect(stored.rows[0]!.payload_json.drafts[0]).toEqual(original.drafts[0])
    await expect(within(own.tenantId, () => enqueueChatRuntimeEventGroup({ ...group(own),
      runId: other.runId, drafts: group({ ...own, runId: other.runId }).drafts,
    }))).rejects.toThrow('RUNTIME_BOOKKEEPING_RUN_NOT_FOUND')
    await expect(within(own.tenantId, () => enqueueChatRuntimeEventGroup({ ...group(own),
      sessionId: other.sessionId, drafts: group({ ...own, sessionId: other.sessionId }).drafts,
    }))).rejects.toThrow('RUNTIME_BOOKKEEPING_RUN_NOT_FOUND')
    await expect(within(tenants[1], () => enqueueChatRuntimeEventGroup(original)))
      .rejects.toThrow('RUNTIME_BOOKKEEPING_TENANT_CONTEXT_REQUIRED')
  })

  it('collects without SQL, commits one group and recovers every original event after losing the buffer', async () => {
    const own = await fixture(), first = group(own), second = group(own)
    const originalTime = first.drafts[0]!.occurred_at!
    const ids = [first.drafts[0]!.event_id, second.drafts[0]!.event_id]
    const buffer = within(own.tenantId, () => createChatRuntimeEventBuffer({ db, ...own }))
    await within(own.tenantId, async () => {
      await enqueueChatRuntimeEvents(first.drafts, { db, runId: own.runId, buffer })
      await enqueueChatRuntimeEvents(second.drafts, { db, runId: own.runId, buffer })
      expect(() => buffer.append({ ...second,
        context: { ...second.context, userId: randomUUID() },
      })).toThrow('RUNTIME_BOOKKEEPING_BUFFER_CONTEXT_MISMATCH')
    })
    first.drafts[0]!.payload_json.run_index = 777
    first.drafts[0]!.occurred_at = new Date(Date.parse(originalTime) + 1000).toISOString()
    const pendingCount = () => sql<{ count: number }>`SELECT count(*)::int AS count
      FROM chat_runtime_bookkeeping_outbox WHERE tenant_id=${own.tenantId}::uuid
        AND session_id=${own.sessionId}::uuid`.execute(db)
    expect((await pendingCount()).rows[0]!.count).toBe(0)
    await within(own.tenantId, () => buffer.flush())
    expect((await pendingCount()).rows[0]!.count).toBe(1)
    const stored = await sql<{ payload_json: ChatRuntimeBookkeepingGroup }>`SELECT payload_json
      FROM chat_runtime_bookkeeping_outbox WHERE tenant_id=${own.tenantId}::uuid
        AND session_id=${own.sessionId}::uuid`.execute(db)
    expect(stored.rows[0]!.payload_json.drafts.map(draft => draft.event_id)).toEqual(ids)
    expect(stored.rows[0]!.payload_json.drafts[0]!.occurred_at).toBe(originalTime)
    expect(stored.rows[0]!.payload_json.drafts[0]!.payload_json).toEqual({ status_key: 'running', run_index: 1 })
    expect(stored.rows[0]!.payload_json.context.externalSideEffectByEventId)
      .toEqual(Object.fromEntries(ids.map(id => [id!, null])))
    // Restart uses only committed data; it has neither this buffer nor its original callbacks.
    const recovered = await within(own.tenantId, () => recoverChatRuntimeBookkeepingForTenant({
      db, tenantId: own.tenantId, materialize,
    }))
    expect(recovered.errors).toBe(0)
    expect(await counts(own)).toEqual({ events: 2, activities: 2, progress: 0, delivered: 1 })
    expect(await within(own.tenantId, () => drainChatRuntimeBookkeeping({ db, ...own, materialize }))).toBe(0)
  })

  it('retries the exact committed snapshot after an acknowledgement loss before flushing newer appends', async () => {
    const own = await fixture(), first = group(own), later = group(own)
    const brokerId = await brokerFixture(own)
    const sessionId = await brokerSessionFixture(own, brokerId)
    const mutation: DeferredToolBrokerSessionMutation = { kind: 'attach', tenantId: own.tenantId,
      sessionId, brokerRunId: brokerId, agentSessionRunId: own.runId, eventId: randomUUID(),
      occurredAt: new Date().toISOString(), summary: { original: true }, recordRefs: ['ack-first'] }
    const buffer = within(own.tenantId, () => createChatRuntimeBookkeepingBuffer({ db, ...own }))
    within(own.tenantId, () => {
      buffer.brokerSessionBookkeeping.append(mutation)
      buffer.deferBrokerEvent({ tenantId: own.tenantId, runId: brokerId,
        category: 'semantic_progress', eventType: 'broker.reading', status: 'running' })
      buffer.append(first)
    })
    const originalTransaction = db.transaction.bind(db)
    const acknowledgementLoss = vi.spyOn(db, 'transaction').mockImplementationOnce(() => {
      const builder = originalTransaction()
      const execute = builder.execute.bind(builder)
      builder.execute = async <T>(callback: (trx: Transaction<Database>) => Promise<T>): Promise<T> => {
        await execute(callback)
        throw new Error('controlled enqueue acknowledgement loss after COMMIT')
      }
      return builder
    })
    try {
      await expect(within(own.tenantId, () => buffer.flush()))
        .rejects.toThrow('controlled enqueue acknowledgement loss after COMMIT')
    } finally { acknowledgementLoss.mockRestore() }
    within(own.tenantId, () => {
      buffer.brokerSessionBookkeeping.append({ ...mutation, eventId: randomUUID(), summary: { later: true }, recordRefs: ['ack-later'] })
      buffer.deferBrokerEvent({ tenantId: own.tenantId, runId: brokerId,
        category: 'terminal', eventType: 'broker.completed', status: 'completed' })
      buffer.append(later)
    })
    // A newly appended draft must not alter the failed snapshot's durable group_key.
    await within(own.tenantId, () => Promise.all([buffer.flush(), buffer.flush()]))
    const stored = await sql<{ payload_json: ChatRuntimeBookkeepingGroup }>`SELECT payload_json
      FROM chat_runtime_bookkeeping_outbox WHERE tenant_id=${own.tenantId}::uuid
        AND session_id=${own.sessionId}::uuid ORDER BY append_ordinal`.execute(db)
    expect(stored.rows.map(row => row.payload_json.drafts.map(draft => draft.event_id)))
      .toEqual([[first.drafts[0]!.event_id], [later.drafts[0]!.event_id]])
    expect(stored.rows.map(row => row.payload_json.version)).toEqual([4, 4])
    expect(stored.rows[0]!.payload_json.context.brokerSessionUpdates![0]).toEqual(mutation)
    await expect(within(own.tenantId, () => enqueueChatRuntimeEventGroup({ ...first,
      context: { ...stored.rows[0]!.payload_json.context,
        brokerSessionUpdates: [{ ...mutation, summary: { different: true } }] },
    }))).rejects.toThrow('RUNTIME_BOOKKEEPING_IDENTITY_CONFLICT')
    const retainedBrokerIds = stored.rows.flatMap(row => row.payload_json.context.brokerEvents!.map(event => event.id))
    expect(new Set(retainedBrokerIds).size).toBe(2)
    const changedBrokerIdentity = captureDeferredBrokerProgress({ tenantId: own.tenantId,
      runId: brokerId, category: 'terminal', eventType: 'broker.extra', status: 'completed' })
    await expect(within(own.tenantId, () => enqueueChatRuntimeEventGroup({ ...first,
      context: { ...first.context, brokerEvents: [changedBrokerIdentity] },
    }))).rejects.toThrow('RUNTIME_BOOKKEEPING_IDENTITY_CONFLICT')
    await within(own.tenantId, () => recoverChatRuntimeBookkeepingForTenant({ db, tenantId: own.tenantId, materialize }))
    expect(await counts(own)).toEqual({ events: 2, activities: 2, progress: 0, delivered: 2 })
    expect((await db.selectFrom('tool_broker_progress_event').select('id')
      .where('tenant_id', '=', own.tenantId).where('broker_run_id', '=', brokerId)
      .orderBy('sequence').execute()).map(row => row.id)).toEqual(retainedBrokerIds)
    expect(await within(own.tenantId, () => drainChatRuntimeBookkeeping({ db, ...own, materialize }))).toBe(0)
  })

  it('recovers all deferred Broker frames from one durable carrier without the original buffer', async () => {
    const own = await fixture(), brokerId = await brokerFixture(own), first = group(own), second = group(own)
    const buffer = within(own.tenantId, () => createChatRuntimeEventBuffer({ db, ...own }))
    await within(own.tenantId, async () => {
      for (const phase of ['reading', 'normalizing', 'completed']) buffer.deferBrokerEvent({
        tenantId: own.tenantId, runId: brokerId,
        category: phase === 'completed' ? 'terminal' : 'semantic_progress',
        eventType: `broker.${phase}`, phase, status: phase === 'completed' ? 'completed' : 'running',
        safeDetail: { ordinal: phase },
      })
      // No invented runtime envelope: broker-only flush rejects and retains all frames.
      await expect(buffer.flush()).rejects.toThrow('RUNTIME_BOOKKEEPING_BROKER_CARRIER_REQUIRED')
      await enqueueChatRuntimeEvents(first.drafts, { db, runId: own.runId, buffer })
      await enqueueChatRuntimeEvents(second.drafts, { db, runId: own.runId, buffer })
      await buffer.flush()
    })
    const before = await db.selectFrom('tool_broker_progress_event').selectAll()
      .where('tenant_id', '=', own.tenantId).where('broker_run_id', '=', brokerId).execute()
    expect(before).toHaveLength(0)
    const stored = await sql<{ payload_json: ChatRuntimeBookkeepingGroup }>`SELECT payload_json
      FROM chat_runtime_bookkeeping_outbox WHERE tenant_id=${own.tenantId}::uuid
        AND session_id=${own.sessionId}::uuid`.execute(db)
    expect(stored.rows).toHaveLength(1)
    expect(stored.rows[0]!.payload_json.version).toBe(2)
    const frames = stored.rows[0]!.payload_json.context.brokerEvents!
    expect(frames).toHaveLength(3)
    // A restarted producer has only the DB, not the callback, memory or collection scope.
    const recovered = await within(own.tenantId, () => recoverChatRuntimeBookkeepingForTenant({
      db, tenantId: own.tenantId, materialize,
    }))
    expect(recovered.errors).toBe(0)
    const after = await db.selectFrom('tool_broker_progress_event').selectAll()
      .where('tenant_id', '=', own.tenantId).where('broker_run_id', '=', brokerId).orderBy('sequence').execute()
    expect(after.map(row => row.id)).toEqual(frames.map(frame => frame.id))
    expect(after.map(row => row.phase)).toEqual(['reading', 'normalizing', 'completed'])
    expect(after.map(row => row.created_at.toISOString())).toEqual(frames.map(frame => frame.createdAt))
    expect(await counts(own)).toEqual({ events: 2, activities: 2, progress: 0, delivered: 1 })
    expect(await within(own.tenantId, () => drainChatRuntimeBookkeeping({ db, ...own, materialize }))).toBe(0)
    expect(await db.selectFrom('tool_broker_progress_event').select('id')
      .where('tenant_id', '=', own.tenantId).where('broker_run_id', '=', brokerId).execute()).toHaveLength(3)
  })

  it('retains Broker intents on an identity conflict, rolls activity and ack back, and denies foreign lineage', async () => {
    const own = await fixture(), brokerId = await brokerFixture(own), carrier = group(own)
    const foreign = await fixture(1), foreignBroker = await brokerFixture(foreign)
    const frames = ['reading', 'completed'].map(phase => captureDeferredBrokerProgress({
      tenantId: own.tenantId, runId: brokerId, category: 'semantic_progress',
      eventType: `broker.${phase}`, phase, status: 'running',
    }))
    const foreignFrame = captureDeferredBrokerProgress({ tenantId: own.tenantId,
      runId: foreignBroker, category: 'terminal', eventType: 'broker.completed', status: 'completed' })
    const appScope = async (trx: Transaction<Database>) => {
      await sql`SET LOCAL ROLE sara_app`.execute(trx)
      await sql`SELECT set_config('app.tenant_id', ${own.tenantId}, true),
        set_config('app.is_platform_admin', 'false', true)`.execute(trx)
    }
    await expect(within(own.tenantId, () => db.transaction().execute(async trx => {
      await appScope(trx)
      await replayDeferredBrokerProgress(trx, { tenantId: own.tenantId, runId: own.runId, events: [foreignFrame] })
    }))).rejects.toThrow('BROKER_BOOKKEEPING_RUN_SCOPE_MISMATCH')
    const allowed = captureDeferredBrokerProgress({ tenantId: own.tenantId, runId: brokerId,
      category: 'terminal', eventType: 'allowed.isolated.probe', status: 'completed' })
    await expect(within(own.tenantId, () => db.transaction().execute(async trx => {
      await appScope(trx)
      await replayDeferredBrokerProgress(trx, { tenantId: own.tenantId, runId: own.runId, events: [allowed] })
      expect(await trx.selectFrom('tool_broker_progress_event').select('id')
        .where('id', '=', allowed.id).execute()).toHaveLength(1)
      throw new Error('controlled app-role proof rollback')
    }))).rejects.toThrow('controlled app-role proof rollback')
    await within(own.tenantId, () => enqueueChatRuntimeEventGroup({ ...carrier,
      context: { ...carrier.context, brokerEvents: frames } }))
    // Existing id with different payload must not be silently acknowledged; the newly inserted
    // other frame and strict Activity writes must roll back with the failed acknowledgement.
    await sql`INSERT INTO tool_broker_progress_event
      (id, tenant_id, broker_run_id, category, event_type, status)
      VALUES (${frames[1]!.id}::uuid, ${own.tenantId}::uuid, ${brokerId}::uuid,
        'semantic_progress', 'conflicting.isolated.fixture', 'running')`.execute(db)
    const rejected = await within(own.tenantId, () => recoverChatRuntimeBookkeepingForTenant({
      db, tenantId: own.tenantId, materialize,
    }))
    expect(rejected.errors).toBe(1)
    expect(await counts(own)).toEqual({ events: 1, activities: 0, progress: 0, delivered: 0 })
    expect(await db.selectFrom('tool_broker_progress_event').select('id')
      .where('tenant_id', '=', own.tenantId).where('broker_run_id', '=', brokerId).execute())
      .toEqual([{ id: frames[1]!.id }])
    const pending = await sql<{ state: string }>`SELECT state FROM chat_runtime_bookkeeping_outbox
      WHERE tenant_id=${own.tenantId}::uuid AND session_id=${own.sessionId}::uuid`.execute(db)
    expect(pending.rows).toEqual([{ state: 'error' }])
    await sql`DELETE FROM tool_broker_progress_event WHERE id=${frames[1]!.id}::uuid
      AND tenant_id=${own.tenantId}::uuid`.execute(db)
    const retry = await within(own.tenantId, () => recoverChatRuntimeBookkeepingForTenant({
      db, tenantId: own.tenantId, materialize,
    }))
    expect(retry.errors).toBe(0)
    expect(await counts(own)).toEqual({ events: 1, activities: 1, progress: 0, delivered: 1 })
    expect(await db.selectFrom('tool_broker_progress_event').select('id')
      .where('tenant_id', '=', own.tenantId).where('broker_run_id', '=', brokerId).execute()).toHaveLength(2)
  })

  it('recovers all deferred Working rows with immutable payloads from v3 after losing the producer', async () => {
    const own = await fixture(), first = group(own)
    const buffer = within(own.tenantId, () => createChatRuntimeEventBuffer({ db, ...own }))
    const rows = ['resolving', 'reading', 'complete'].map((detail, stepIndex) => ({
      ...own, stepIndex, toolName: 'workspace_read', presentationScope: 'primary' as const,
      phase: detail === 'complete' ? 'completed' as const : 'started' as const,
      status: detail === 'complete' ? 'complete' as const : 'running' as const,
      detail, progressKey: detail,
    }))
    await within(own.tenantId, async () => {
      for (const row of rows) buffer.deferChatWorkingState(row)
      expect(() => buffer.deferChatWorkingState({ ...rows[0]!, tenantId: tenants[1] }))
        .toThrow('WORKING_BOOKKEEPING_SCOPE_MISMATCH')
      await expect(buffer.flush()).rejects.toThrow('RUNTIME_BOOKKEEPING_BROKER_CARRIER_REQUIRED')
      buffer.append(first)
      await buffer.flush()
    })
    expect((await counts(own))?.progress).toBe(0)
    const stored = await sql<{ payload_json: ChatRuntimeBookkeepingGroup }>`SELECT payload_json
      FROM chat_runtime_bookkeeping_outbox WHERE tenant_id=${own.tenantId}::uuid
        AND session_id=${own.sessionId}::uuid`.execute(db)
    const snapshot = stored.rows[0]!.payload_json
    expect(snapshot.version).toBe(3)
    expect(snapshot.context.workingEvents).toHaveLength(3)
    const captured = snapshot.context.workingEvents!
    rows[0]!.detail = 'mutated after collection'
    await within(own.tenantId, () => db.transaction().execute(trx =>
      drainChatRuntimeBookkeepingInTransaction(trx, { ...own, materialize, projectionOnly: true })))
    expect((await counts(own))?.progress).toBe(0)
    // Real recovery has no producer/buffer. All UI writes and Activity/ack roll back together.
    await expect(within(own.tenantId, () => db.transaction().execute(async trx => {
      await deliverChatRuntimeBookkeepingInTransaction(trx, own)
      throw new Error('controlled Working transaction rollback')
    }))).rejects.toThrow('controlled Working transaction rollback')
    expect((await counts(own))?.progress).toBe(0)
    const recovered = await within(own.tenantId, () => recoverChatRuntimeBookkeepingForTenant({
      db, tenantId: own.tenantId, materialize,
    }))
    expect(recovered.errors).toBe(0)
    expect(await counts(own)).toEqual({ events: 1, activities: 1, progress: 3, delivered: 1 })
    const actual = await db.selectFrom('agent_session_progress_event').selectAll()
      .where('tenant_id', '=', own.tenantId).where('session_id', '=', own.sessionId).execute()
    expect(new Set(actual.map(row => row.id))).toEqual(new Set(captured.map(row => row.id)))
    for (const event of captured) {
      const row = actual.find(row => row.id === event.id)!
      expect(row.event_payload).toEqual(event.payload)
      expect(row.created_at.toISOString()).toBe(event.createdAt)
    }
    expect(await within(own.tenantId, () => drainChatRuntimeBookkeeping({ db, ...own, materialize }))).toBe(0)
    expect((await counts(own))?.progress).toBe(3)
  })

  it('writes early Working frames in one batch while preserving scope and legacy deduplication', async () => {
    const own = await fixture()
    const frames = [0, 1, 2].map(stepIndex => ({ ...own, stepIndex, toolName: 'workspace_read',
      presentationScope: 'primary' as const, phase: 'started' as const, status: 'running' as const,
      detail: `working-${stepIndex}` }))
    await within(own.tenantId, () => db.transaction().execute(async trx => {
      const insert = vi.spyOn(trx, 'insertInto')
      await emitChatWorkingStateEvents({ db: trx, events: frames })
      expect(insert.mock.calls.filter(args => args[0] === 'agent_session_progress_event')).toHaveLength(1)
      insert.mockRestore()
    }))
    expect((await counts(own))?.progress).toBe(3)
    const foreign = await fixture(1)
    await expect(within(own.tenantId, () => db.transaction().execute(async trx => {
      await sql`SET LOCAL ROLE sara_app`.execute(trx)
      await sql`SELECT set_config('app.tenant_id', ${own.tenantId}, true),
        set_config('app.user_id', '', true), set_config('app.tenant_role', 'worker', true),
        set_config('app.is_platform_admin', 'false', true)`.execute(trx)
      await emitChatWorkingStateEvents({ db: trx, events: [{ ...frames[0]!, stepIndex: 99 }] })
      const visible = await trx.selectFrom('agent_session_progress_event').select('id')
        .where('tenant_id', '=', own.tenantId).where('session_id', '=', own.sessionId).execute()
      expect(visible).toHaveLength(4)
      await expect(emitChatWorkingStateEvents({ db: trx, events: [{ ...frames[0]!, ...foreign }] }))
        .rejects.toThrow('WORKING_BOOKKEEPING_RUN_SCOPE_MISMATCH')
      throw new Error('controlled Working ACL probe rollback')
    }))).rejects.toThrow('controlled Working ACL probe rollback')
    expect((await counts(own))?.progress).toBe(3)
    // Repeated semantic frames keep the original rows, including their original UUIDs/times.
    await within(own.tenantId, () => emitChatWorkingStateEvents({ db, events: frames }))
    expect((await counts(own))?.progress).toBe(3)
    const forged = prepareChatWorkingStateEvent({ ...frames[0]!, threadId: randomUUID(), stepIndex: 9 })!
    const { writeChatWorkingStateEvents } = await import('./DeferredChatWorkingState')
    await expect(within(own.tenantId, () => writeChatWorkingStateEvents(db,
      { ...own, events: [forged] }))).rejects.toThrow('WORKING_BOOKKEEPING_RUN_SCOPE_MISMATCH')
    expect((await counts(own))?.progress).toBe(3)
  })

  it('records distinct native reads at one ordinal, audits collisions, and replays exact frames idempotently', async () => {
    const own = await fixture()
    const start = Date.now() - 5000
    const nativeIds = [randomUUID(), randomUUID(), randomUUID()]
    await db.insertInto('agent_session_step').values(nativeIds.map((id, index) => ({
      id, tenant_id: own.tenantId, session_id: own.sessionId, run_id: own.runId,
      step_index: 8, tool_call_id: `working-call-${id}`, tool_key: 'connected_system_read',
      handler_kind: 'native_tool', result_status: 'success',
      input_json: { record_ref: `record-${index}` }, created_at: new Date(start + index * 1000),
    } as never))).execute()
    const frames = ['first public summary', 'second public summary', 'first public summary'].map((detail, index) => ({
      ...prepareChatWorkingStateEvent({ ...own, stepIndex: 8, toolName: 'connected_system_read',
        presentationScope: 'primary', phase: 'started', status: 'running', detail })!,
      createdAt: new Date(start + index * 1000 + 100).toISOString(),
    }))
    const { writeChatWorkingStateEvents } = await import('./DeferredChatWorkingState')
    for (const frame of frames) await within(own.tenantId, () => writeChatWorkingStateEvents(db,
      { ...own, events: [frame] }))
    await within(own.tenantId, () => writeChatWorkingStateEvents(db,
      { ...own, events: [frames[2]!, frames[0]!, frames[1]!, { ...frames[0]!, id: randomUUID() }] }))
    const actual = await db.selectFrom('agent_session_progress_event').selectAll()
      .where('tenant_id', '=', own.tenantId).where('session_id', '=', own.sessionId).execute()
    expect(actual).toHaveLength(3)
    expect(new Set(actual.map(row => row.dedupe_key)).size).toBe(3)
    expect(new Set(actual.map(row => row.id))).toEqual(new Set(frames.map(frame => frame.id)))
    for (const frame of frames) {
      const retained = actual.find(row => row.id === frame.id)!
      expect(retained.event_payload).toEqual(frame.payload)
      expect(retained.created_at.toISOString()).toBe(frame.createdAt)
    }
    const audit = await db.selectFrom('agent_session_event').select('event_payload')
      .where('tenant_id', '=', own.tenantId).where('session_id', '=', own.sessionId)
      .where('event_type', '=', 'harness.intervention').execute()
    expect(audit).toHaveLength(2)
    for (const row of audit) {
      const payload = row.event_payload as Record<string, unknown>
      expect(payload.kind).toBe('working_state_identity_conflict')
      expect(payload.existing_event_id).toBe(frames[0]!.id)
      expect([frames[1]!.id, frames[2]!.id]).toContain(payload.incoming_event_id)
      expect(Object.keys(payload).sort()).toEqual(['existing_event_id', 'incoming_event_id',
        'key_fingerprint', 'kind', 'reason', 'thread_id', 'turn_id'])
      expect(JSON.stringify(payload)).not.toContain('public summary')
    }
  })

  it('recovers v4 Broker-session intents atomically after reply without the originating buffer', async () => {
    const own = await fixture(), foreign = await fixture(1), brokerId = await brokerFixture(own)
    const sessionId = await brokerSessionFixture(own, brokerId)
    const active: DeferredToolBrokerSessionMutation = { kind: 'active', eventId: randomUUID(),
      tenantId: own.tenantId, sessionId, brokerRunId: brokerId, agentSessionRunId: own.runId,
      occurredAt: new Date().toISOString() }
    const attach: DeferredToolBrokerSessionMutation = { ...active, kind: 'attach', eventId: randomUUID(),
      recordRefs: ['v4-record'], summary: { result: 'original' },
      statePatch: { record_source_bindings: { 'v4-record': { source_id: 'v4-source', original_ref: 'native-record' } } } }
    const buffer = within(own.tenantId, () => createChatRuntimeBookkeepingBuffer({ db, ...own }))
    await within(own.tenantId, async () => {
      buffer.brokerSessionBookkeeping.append(active)
      buffer.brokerSessionBookkeeping.append(attach)
      await expect(buffer.flush()).rejects.toThrow('RUNTIME_BOOKKEEPING_BROKER_CARRIER_REQUIRED')
      buffer.append(group(own))
      await buffer.brokerSessionBookkeeping.beforeResult()
      // The pending authorization view survives durable enqueue; caller mutation never changes it.
      attach.summary!.result = 'mutated after append'
      const pending = buffer.brokerSessionBookkeeping.pending(own.tenantId, sessionId, own.runId)
      expect(pending).toHaveLength(2)
      expect(pending[1]!.summary).toEqual({ result: 'original' })
      pending[1]!.summary!.result = 'mutated returned view'
      expect(buffer.brokerSessionBookkeeping.pending(own.tenantId, sessionId, own.runId)[1]!.summary)
        .toEqual({ result: 'original' })
      expect(() => buffer.brokerSessionBookkeeping.pending(tenants[1], sessionId, own.runId))
        .toThrow('BROKER_SESSION_BOOKKEEPING_SCOPE_MISMATCH')
      expect(() => buffer.brokerSessionBookkeeping.append({ ...active, agentSessionRunId: randomUUID() }))
        .toThrow('BROKER_SESSION_BOOKKEEPING_SCOPE_MISMATCH')
    })
    const stored = await sql<{ payload_json: ChatRuntimeBookkeepingGroup }>`SELECT payload_json
      FROM public.chat_runtime_bookkeeping_outbox WHERE tenant_id=${own.tenantId}::uuid
      AND session_id=${own.sessionId}::uuid`.execute(db)
    expect(stored.rows[0]!.payload_json.version).toBe(4)
    expect(stored.rows[0]!.payload_json.context.brokerSessionUpdates).toHaveLength(2)
    const sessionRow = () => db.selectFrom('tool_broker_session').selectAll()
      .where('tenant_id', '=', own.tenantId).where('id', '=', sessionId).executeTakeFirstOrThrow()
    const events = () => db.selectFrom('tool_broker_session_event').selectAll()
      .where('tenant_id', '=', own.tenantId).where('session_id', '=', sessionId).orderBy('created_at').execute()
    expect((await sessionRow()).last_broker_run_id).toBeNull()
    expect(await events()).toHaveLength(0)
    await within(own.tenantId, () => drainChatRuntimeBookkeeping({ db, ...own, materialize, projectionOnly: true }))
    expect((await sessionRow()).last_broker_run_id).toBeNull()
    await expect(within(own.tenantId, () => db.transaction().execute(async trx => {
      await sql`SET LOCAL ROLE sara_app`.execute(trx)
      await sql`SELECT set_config('app.tenant_id', ${own.tenantId}, true),
        set_config('app.user_id', '', true), set_config('app.tenant_role', 'worker', true),
        set_config('app.is_platform_admin', 'false', true)`.execute(trx)
      await deliverChatRuntimeBookkeepingInTransaction(trx, own)
      expect((await trx.selectFrom('tool_broker_session').select('last_broker_run_id')
        .where('tenant_id', '=', own.tenantId).where('id', '=', sessionId).executeTakeFirstOrThrow()).last_broker_run_id)
        .toBe(brokerId)
      await expect(applyDeferredToolBrokerSessionMutation(trx,
        { ...active, eventId: randomUUID(), tenantId: foreign.tenantId, agentSessionRunId: foreign.runId }))
        .rejects.toThrow('Deferred Tool Broker session lineage is unavailable.')
      throw new Error('controlled v4 rollback before acknowledgement')
    }))).rejects.toThrow('controlled v4 rollback before acknowledgement')
    expect((await sessionRow()).last_broker_run_id).toBeNull()
    expect(await events()).toHaveLength(0)
    // DB-only recovery has no original producer, pending callback, or in-memory session view.
    await within(own.tenantId, () => recoverChatRuntimeBookkeepingForTenant({ db, tenantId: own.tenantId, materialize }))
    expect((await sessionRow()).last_broker_run_id).toBe(brokerId)
    expect((await sessionRow()).state_json).toMatchObject({ record_refs: ['v4-record'] })
    expect((await sessionRow()).summary_json).toEqual({ result: 'original' })
    const delivered = await events()
    expect(new Set(delivered.map(row => row.id))).toEqual(new Set([active.eventId, attach.eventId]))
    expect(delivered.find(row => row.id === attach.eventId)?.created_at.toISOString()).toBe(attach.occurredAt)
    expect((await counts(own))?.delivered).toBe(1)
    expect(await within(own.tenantId, () => drainChatRuntimeBookkeeping({ db, ...own, materialize }))).toBe(0)
    expect(await events()).toHaveLength(2)
  })

  it('persists late session bindings without a lifecycle carrier across queued barriers and lost acknowledgement', async () => {
    const own = await fixture(), brokerId = await brokerFixture(own)
    const sessionId = await brokerSessionFixture(own, brokerId), first = group(own)
    const active: DeferredToolBrokerSessionMutation = { kind: 'active', eventId: randomUUID(),
      tenantId: own.tenantId, sessionId, brokerRunId: brokerId, agentSessionRunId: own.runId,
      occurredAt: new Date().toISOString() }
    const attach = (recordRef: string): DeferredToolBrokerSessionMutation => ({ ...active,
      kind: 'attach', eventId: randomUUID(), summary: { result: recordRef }, recordRefs: [recordRef],
      statePatch: { record_source_bindings: { [recordRef]: { source_id: `${recordRef}-source`, original_ref: recordRef } } } })
    const earlyAttach = attach('late-a'), laterAttach = attach('late-b')
    const buffer = within(own.tenantId, () => createChatRuntimeEventBuffer({ db, ...own }))
    await within(own.tenantId, async () => {
      buffer.brokerSessionBookkeeping.append(active)
      // No prior server-owned actor still fails closed; there is no fabricated carrier.
      await expect(buffer.brokerSessionBookkeeping.beforeResult())
        .rejects.toThrow('RUNTIME_BOOKKEEPING_BROKER_CARRIER_REQUIRED')
      buffer.append(first)
      await buffer.flush()
      buffer.brokerSessionBookkeeping.append(earlyAttach)
      buffer.deferBrokerEvent({ tenantId: own.tenantId, runId: brokerId,
        category: 'semantic_progress', eventType: 'broker.reading', status: 'running' })
      buffer.deferChatWorkingState({ ...own, stepIndex: 1, toolName: 'workspace_read',
        presentationScope: 'primary', phase: 'completed', status: 'complete', progressKey: 'late-a' })
    })
    let committed!: () => void, release!: () => void
    const afterCommit = new Promise<void>(resolve => { committed = resolve })
    const acknowledgement = new Promise<void>(resolve => { release = resolve })
    const originalTransaction = db.transaction.bind(db)
    let enqueueIndex = 0
    const lostAcknowledgement = vi.spyOn(db, 'transaction').mockImplementation(() => {
      const currentEnqueue = ++enqueueIndex
      const builder = originalTransaction(), execute = builder.execute.bind(builder)
      builder.execute = async <T>(callback: (trx: Transaction<Database>) => Promise<T>): Promise<T> => {
        const result = await execute(callback)
        if (currentEnqueue === 1) {
          committed()
          await acknowledgement
          throw new Error('controlled v5 acknowledgement loss after COMMIT')
        }
        if (currentEnqueue === 3) {
          // Unrelated telemetry can arrive after the final binding INSERT committed. It must
          // not fail this read-result barrier or disappear from the next ordinary flush.
          buffer.deferBrokerEvent({ tenantId: own.tenantId, runId: brokerId,
            category: 'terminal', eventType: 'broker.completed', status: 'completed' })
        }
        return result
      }
      return builder
    })
    try {
      const firstBarrier = within(own.tenantId, () => buffer.brokerSessionBookkeeping.beforeResult())
        .then(() => null, error => error as Error)
      await Promise.race([afterCommit, firstBarrier.then(error => { if (error) throw error })])
      // Another result arrives while the first result's durability acknowledgement is pending.
      within(own.tenantId, () => buffer.brokerSessionBookkeeping.append(laterAttach))
      const queuedBarrier = within(own.tenantId, () => buffer.brokerSessionBookkeeping.beforeResult())
      release()
      expect((await firstBarrier)?.message).toBe('controlled v5 acknowledgement loss after COMMIT')
      await queuedBarrier
    } finally { release(); lostAcknowledgement.mockRestore() }
    const stored = await sql<{ id: string; payload_json: ChatRuntimeBookkeepingGroup }>`SELECT id, payload_json
      FROM chat_runtime_bookkeeping_outbox WHERE tenant_id=${own.tenantId}::uuid
        AND session_id=${own.sessionId}::uuid ORDER BY append_ordinal`.execute(db)
    expect(stored.rows.map(row => row.payload_json.version)).toEqual([4, 5, 5])
    expect(stored.rows.map(row => row.payload_json.drafts.map(draft => draft.event_id)))
      .toEqual([[first.drafts[0]!.event_id], [], []])
    expect(stored.rows.map(row => row.payload_json.context.brokerSessionUpdates!.map(item => item.eventId)))
      .toEqual([[active.eventId], [earlyAttach.eventId], [laterAttach.eventId]])
    const late = stored.rows[1]!
    expect(await within(own.tenantId, () => enqueueChatRuntimeEventGroup({ db, ...own,
      drafts: [], context: late.payload_json.context }))).toMatchObject({ id: late.id })
    await expect(within(own.tenantId, () => enqueueChatRuntimeEventGroup({ db, ...own, drafts: [],
      context: { ...late.payload_json.context, brokerSessionUpdates: [{ ...earlyAttach, summary: { changed: true } }] },
    }))).rejects.toThrow('RUNTIME_BOOKKEEPING_IDENTITY_CONFLICT')
    await expect(within(own.tenantId, () => enqueueChatRuntimeEventGroup({ db, ...own, drafts: [],
      context: { ...late.payload_json.context, brokerSessionUpdates: [{ ...earlyAttach, tenantId: tenants[1] }] },
    }))).rejects.toThrow('BROKER_SESSION_BOOKKEEPING_SCOPE_MISMATCH')
    // Missing or null intents must not pass CHECK through SQL's three-valued logic.
    for (const brokerSessionUpdates of [undefined, null, []]) {
      const invalid = JSON.stringify({ version: 5, drafts: [],
        context: { sourceType: 'chat', userId: null, hatId: null, brokerSessionUpdates } })
      await expect(sql`INSERT INTO public.chat_runtime_bookkeeping_outbox
        (id, tenant_id, session_id, run_id, append_ordinal, group_key, payload_json)
        VALUES (${randomUUID()}::uuid, ${own.tenantId}::uuid, ${own.sessionId}::uuid,
          ${own.runId}::uuid, 4, ${randomUUID()}, ${invalid}::jsonb)`.execute(db))
        .rejects.toMatchObject({ code: '23514' })
    }
    await expect(within(own.tenantId, () => buffer.flush()))
      .rejects.toThrow('RUNTIME_BOOKKEEPING_BROKER_CARRIER_REQUIRED')
    expect((await db.selectFrom('tool_broker_session_event').select('id')
      .where('tenant_id', '=', own.tenantId).where('session_id', '=', sessionId).execute())).toHaveLength(0)
    expect(await counts(own)).toEqual({ events: 0, activities: 0, progress: 0, delivered: 0 })
    const laterCarrier = group(own) // The next real lifecycle transition, not a fabricated v5 event.
    await within(own.tenantId, async () => { buffer.append(laterCarrier); await buffer.flush() })
    // Recovery uses only durable rows, with no producer buffer or callback. Empty projection
    // arrays are committed markers, so the existing ACK tail materializes the session intents.
    const recovered = await within(own.tenantId, () => recoverChatRuntimeBookkeepingForTenant({
      db, tenantId: own.tenantId, materialize,
    }))
    expect(recovered.errors).toBe(0)
    expect(await counts(own)).toEqual({ events: 2, activities: 2, progress: 1, delivered: 4 })
    const delivered = await db.selectFrom('tool_broker_session_event').select(['id', 'created_at'])
      .where('tenant_id', '=', own.tenantId).where('session_id', '=', sessionId).execute()
    expect(new Set(delivered.map(row => row.id)))
      .toEqual(new Set([active.eventId, earlyAttach.eventId, laterAttach.eventId]))
    expect(delivered.find(row => row.id === laterAttach.eventId)?.created_at.toISOString()).toBe(laterAttach.occurredAt)
    const session = await db.selectFrom('tool_broker_session').select('state_json')
      .where('tenant_id', '=', own.tenantId).where('id', '=', sessionId).executeTakeFirstOrThrow()
    expect(session.state_json).toMatchObject({ record_refs: ['late-a', 'late-b'],
      record_source_bindings: { 'late-a': { source_id: 'late-a-source' }, 'late-b': { source_id: 'late-b-source' } } })
    expect((await db.selectFrom('tool_broker_progress_event').select('id')
      .where('tenant_id', '=', own.tenantId).where('broker_run_id', '=', brokerId).execute())).toHaveLength(2)
    expect(await within(own.tenantId, () => drainChatRuntimeBookkeeping({ db, ...own, materialize }))).toBe(0)
    expect(await counts(own)).toEqual({ events: 2, activities: 2, progress: 1, delivered: 4 })
  })

  it('recovers failed/rolled-back projection with no lost or duplicate event/activity rows', async () => {
    const own = await fixture(), original = group(own)
    const createdAt = original.drafts[0]!.occurred_at!
    await within(own.tenantId, () => enqueueChatRuntimeEventGroup(original))
    await expect(within(own.tenantId, () => drainChatRuntimeBookkeeping({ db, ...own,
      materialize: async () => { throw new Error('controlled projection failure') },
    }))).rejects.toThrow('RUNTIME_BOOKKEEPING_PROJECTION_FAILED')
    expect((await sql<{ last_error_code: string }>`SELECT last_error_code
      FROM chat_runtime_bookkeeping_outbox WHERE tenant_id=${own.tenantId}::uuid
        AND session_id=${own.sessionId}::uuid AND state='error'`.execute(db)).rows)
      .toEqual([{ last_error_code: 'RUNTIME_BOOKKEEPING_PROJECTION_FAILED' }])

    await expect(within(own.tenantId, () => db.transaction().execute(async trx => {
      await drainChatRuntimeBookkeepingInTransaction(trx, { ...own, materialize, projectionOnly: true })
      throw new Error('controlled rollback before projection commit')
    }))).rejects.toThrow('controlled rollback before projection commit')
    expect(await counts(own)).toEqual({ events: 0, activities: 0, progress: 0, delivered: 0 })

    await within(own.tenantId, () => db.transaction().execute(trx =>
      drainChatRuntimeBookkeepingInTransaction(trx, { ...own, materialize, projectionOnly: true })))
    expect(await counts(own)).toEqual({ events: 1, activities: 0, progress: 0, delivered: 0 })
    const markers = await sql<{ projected_events_json: RuntimeEventEnvelope[] }>`SELECT projected_events_json
      FROM chat_runtime_bookkeeping_outbox WHERE tenant_id=${own.tenantId}::uuid
        AND session_id=${own.sessionId}::uuid ORDER BY append_ordinal`.execute(db)
    expect(markers.rows.map(row => row.projected_events_json.length)).toEqual([1])
    expect(markers.rows[0]!.projected_events_json[0]!.occurred_at).toBe(createdAt)

    await expect(within(own.tenantId, () => db.transaction().execute(async trx => {
      await deliverChatRuntimeBookkeepingInTransaction(trx, own)
      // Keep the actual activity+ack transaction open while a new dispatcher locks the session.
      // Both the former KEY SHARE and FOR UPDATE drain implementations fail this proof.
      const dispatcher = new pg.Client({ connectionString })
      await dispatcher.connect()
      try {
        await dispatcher.query('BEGIN')
        await dispatcher.query('SET LOCAL ROLE sara_app')
        await dispatcher.query(`SELECT set_config('app.tenant_id',$1,true), set_config('app.user_id','',true),
          set_config('app.tenant_role','worker',true), set_config('app.is_platform_admin','false',true)`, [own.tenantId])
        await dispatcher.query("SET LOCAL lock_timeout = '500ms'")
        const claim = await dispatcher.query(`SELECT id FROM agent_session
          WHERE tenant_id=$1 AND id=$2 FOR UPDATE`, [own.tenantId, own.sessionId])
        expect(claim.rows).toEqual([{ id: own.sessionId }])
      } finally { await dispatcher.query('ROLLBACK'); await dispatcher.end() }
      // A short canonical barrier must also skip the already-projected outbox row held above.
      expect(await db.transaction().execute(async projection => {
        await sql`SET LOCAL lock_timeout = '500ms'`.execute(projection)
        return drainChatRuntimeBookkeepingInTransaction(projection, { ...own, materialize, projectionOnly: true })
      })).toBe(0)
      throw new Error('controlled rollback after activity before ack commit')
    }))).rejects.toThrow('controlled rollback after activity before ack commit')
    expect(await counts(own)).toEqual({ events: 1, activities: 0, progress: 0, delivered: 0 })
    expect(await within(own.tenantId, () => drainChatRuntimeBookkeeping({ db, ...own, materialize }))).toBe(1)
    expect(await within(own.tenantId, () => drainChatRuntimeBookkeeping({ db, ...own, materialize }))).toBe(0)
    expect(await counts(own)).toEqual({ events: 1, activities: 1, progress: 0, delivered: 1 })
    const activity = await sql<{ occurred_at: Date }>`SELECT occurred_at FROM activity_events
      WHERE tenant_id=${own.tenantId}::uuid AND session_id=${own.sessionId}::uuid`.execute(db)
    expect(activity.rows[0]!.occurred_at.toISOString()).toBe(createdAt)

  })
  it('delivers an old finished origin during a new run but defers that new origin until its own finish', async () => {
    const own = await fixture()
    await within(own.tenantId, () => enqueueChatRuntimeEventGroup(group(own)))
    const newRunId = randomUUID(), now = new Date()
    await db.insertInto('agent_session_run').values({ id: newRunId, session_id: own.sessionId,
      tenant_id: own.tenantId, run_type: 'chat', execution_mode: 'native', agent_loop_version: 'canonical',
      started_at: now, finished_at: null, created_at: now, updated_at: now,
      lease_owner: 'c4-proof-new-origin', lease_expires_at: new Date(now.getTime() + 60_000),
    } as never).execute()
    const newer = { ...own, runId: newRunId }
    const current = await within(own.tenantId, () => enqueueChatRuntimeEventGroup(group(newer)))
    const recovered = await within(own.tenantId, () => recoverChatRuntimeBookkeepingForTenant({
      db, tenantId: own.tenantId, materialize,
    }))
    expect(recovered.errors).toBe(0)
    expect(await counts(own)).toEqual({ events: 1, activities: 1, progress: 0, delivered: 1 })
    const deferred = await sql<{ projected_events_json: unknown; state: string }>`
      SELECT projected_events_json, state FROM chat_runtime_bookkeeping_outbox
      WHERE id=${current.id}::uuid`.execute(db)
    expect(deferred.rows).toEqual([{ projected_events_json: null, state: 'pending' }])

    // Direct canonical ordering is allowed to project the new run's event before its answer.
    // That marker must not let an old finally/recovery callback deliver current-run activity.
    await within(own.tenantId, () => db.transaction().execute(trx =>
      drainChatRuntimeBookkeepingInTransaction(trx, { ...own, materialize, projectionOnly: true })))
    expect(await within(own.tenantId, () => drainChatRuntimeBookkeeping({
      db, ...own, materialize, recoveryOnly: true,
    }))).toBe(0)
    expect(await counts(own)).toEqual({ events: 2, activities: 1, progress: 0, delivered: 1 })
    await db.updateTable('agent_session_run').set({ finished_at: new Date() })
      .where('tenant_id', '=', own.tenantId).where('id', '=', newRunId).execute()
    expect(await within(own.tenantId, () => drainChatRuntimeBookkeeping({
      db, ...own, materialize, recoveryOnly: true,
    }))).toBe(1)
    expect(await counts(own)).toEqual({ events: 2, activities: 2, progress: 0, delivered: 2 })
  })

})
