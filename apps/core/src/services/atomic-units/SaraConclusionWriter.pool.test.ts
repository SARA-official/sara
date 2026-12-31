import { randomBytes, randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { expect, it, vi } from 'vitest'
import { closeDatabase, getDatabase } from '../../config/database'
import { env } from '../../config/env'
import { createTestDb, ensureTenant } from '../../tests/heartbeat/test-fixtures'
import { assertTenantContextTestDatabaseEnvironment } from '../../tests/heartbeat/tenant-context-test-database'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { ProactiveThoughtService } from '../ProactiveThoughtService'

it.runIf(process.env.SARA_INTEGRATION_TESTS === '1')('saves a sourced wake conclusion through my_topics with one pool connection', async () => {
  assertTenantContextTestDatabaseEnvironment({
    integrationTests: process.env.SARA_INTEGRATION_TESTS,
    databaseIdentity: process.env.SARA_TEST_DATABASE_IDENTITY,
    testDatabaseUrl: process.env.TEST_DATABASE_URL,
    adminDatabaseUrl: process.env.SARA_TEST_ADMIN_DATABASE_URL,
    runtimeDatabaseUrl: env.DATABASE_URL,
  })
  await closeDatabase()
  vi.stubEnv('DATABASE_POOL_MAX', '1')
  vi.stubEnv('ATOMIC_UNIT_FINGERPRINT_KEK_V1', randomBytes(32).toString('base64url'))
  const admin = createTestDb()
  const db = getDatabase()
  try {
    const tenantId = randomUUID(), agentId = randomUUID(), threadId = randomUUID(), sessionId = randomUUID()
    const runId = randomUUID(), turnId = randomUUID(), messageId = randomUUID(), wakeId = randomUUID(), stepId = randomUUID()
    const leaseOwner = 'thought-conclusion-pool', leaseGeneration = 1
    const title = 'TEST 2.69 S18'
    const quote = 'The TEST schedule lists a review before delivery.'
    const statement = 'Review precedes delivery on the TEST schedule.'
    const { id: userId } = (await sql<{ id: string }>`select id from auth.users order by id limit 1`.execute(admin)).rows[0]!
    const snapshot = { schema: 'sara.proactive.run.v1', user_id: userId, source_turn_id: turnId,
      config_revision: 1, system_prompt: title, model: null, tool_denylist: [], hash: 'thought-conclusion-pool' }

    await admin.transaction().execute(async trx => {
      await ensureTenant(trx, tenantId)
      await sql`insert into public.user_roles (tenant_id, user_id, role)
        values (${tenantId}::uuid, ${userId}::uuid, 'admin')`.execute(trx)
      await sql`insert into public.agent (id, tenant_id, name, role, agent_key, display_name, status)
        values (${agentId}::uuid, ${tenantId}::uuid, ${title}, 'communicator', ${`thought-conclusion-pool-${agentId}`},
          ${title}, 'active')`.execute(trx)
      await trx.insertInto('chat_threads').values({
        id: threadId, tenant_id: tenantId, owner_user_id: userId, title, visibility: 'private', assigned_agent_id: agentId,
      } as never).execute()
      await trx.insertInto('agent_session').values({
        id: sessionId, tenant_id: tenantId, agent_id: agentId, session_type: 'chat',
        source_entity_type: 'chat_thread', source_entity_id: threadId,
      } as never).execute()
      await trx.insertInto('chat_messages').values({
        id: messageId, thread_id: threadId, agent_session_id: sessionId, role: 'system', semantic_type: 'system_notice',
        message_key: 'chat.runtime.proactiveWake', content: quote,
      } as never).execute()
      await trx.insertInto('chat_turn').values({
        id: turnId, tenant_id: tenantId, thread_id: threadId, agent_session_id: sessionId, agent_id: agentId,
        user_message_id: messageId, requested_by_user_id: userId, status: 'running',
      } as never).execute()
      await trx.updateTable('chat_messages').set({ chat_turn_id: turnId }).where('id', '=', messageId).execute()
      await trx.insertInto('agent_session_run').values({
        id: runId, tenant_id: tenantId, session_id: sessionId, run_type: 'chat', chat_turn_id: turnId,
        started_at: new Date(), lease_owner: leaseOwner, lease_generation: leaseGeneration,
        lease_expires_at: new Date(Date.now() + 60_000), tool_scope_snapshot_json: { proactive: snapshot },
      } as never).execute()
      await trx.updateTable('chat_turn').set({ active_run_id: runId }).where('id', '=', turnId).execute()
      await trx.updateTable('agent_session').set({ active_run_id: runId }).where('id', '=', sessionId).execute()
      await trx.insertInto('user_settings').values({
        id: randomUUID(), tenant_id: tenantId, user_id: userId, key: 'sara.proactive',
        value: { agent_id: agentId, thread_id: threadId, session_id: sessionId, config_revision: 1 },
      }).execute()
      await trx.insertInto('agent_session_pending_event').values([
        { id: randomUUID(), tenant_id: tenantId, session_id: sessionId, event_type: 'proactive.run.snapshot',
          dedupe_key: `proactive:snapshot:${turnId}`, event_payload: snapshot },
        { id: wakeId, tenant_id: tenantId, session_id: sessionId, event_type: 'proactive.wakeup',
          dedupe_key: `test:wake:${wakeId}`, event_payload: {
            message_id: messageId, chat_turn_id: turnId, execution_principal: userId,
            proactive_format_version: 5, proactive_instruction_text: quote,
            session_wake_cause: { schema: 'sara.session-wake-cause.v1', cause_id: wakeId, session_id: sessionId },
          } },
      ] as never).execute()
      await trx.insertInto('agent_session_step').values({
        id: stepId, tenant_id: tenantId, session_id: sessionId, run_id: runId, step_index: 1, tool_call_id: stepId,
        tool_key: 'my_topics', handler_kind: 'write', input_json: {}, result_json: {}, result_status: 'success',
      } as never).execute()
      await trx.insertInto('agent_session_pending_event').values({
        id: randomUUID(), tenant_id: tenantId, session_id: sessionId, event_type: 'proactive.topic',
        dedupe_key: 'proactive:topic:1', disposition: 'record_only', processed_at: new Date(),
        event_payload: { schema: 'sara.topic.v1', n: 1, title, state: 'open', importance: 'normal',
          why: null, importance_reason: null, progress: null, sources: [], findings: [],
          origin: { kind: 'Proactive', title, class: 'test', thread_category: null, speaker: 'System',
            at: new Date().toISOString(), thread_id: threadId, turn_id: turnId, message_id: messageId } },
      } as never).execute()
    })

    const identity = { tenantId, userId, agentId, threadId, sessionId, runId, turnId, leaseOwner, leaseGeneration }
    const result = await runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'owner',
      canonicalAgentOperation: identity }, () => new ProactiveThoughtService(db).save({ tenantId, userId },
      { topic: 'T1', findings: [{ statement, source_quote: quote }] }, {
        origin: { kind: 'Proactive', title, class: 'test', thread_category: null, speaker: 'System',
          at: new Date().toISOString(), thread_id: threadId, turn_id: turnId, message_id: messageId },
        sources: [{ ref: `chat_message:${messageId}`, title, href: null }], sharedChat: false,
      }, { sessionId, runId, stepId, chatThreadId: threadId, chatTurnId: turnId, sourceMessageId: messageId,
        runLeaseOwner: leaseOwner, runLeaseGeneration: leaseGeneration }))

    expect(result?.finding_results).toEqual([{ index: 0, status: 'saved', unit_id: expect.any(String) }])
    const stored = await admin.selectFrom('agent_session_pending_event').select('event_payload')
      .where('tenant_id', '=', tenantId).where('session_id', '=', sessionId).where('dedupe_key', '=', 'proactive:topic:1')
      .executeTakeFirstOrThrow()
    const unitId = stored.event_payload.findings[0].unit_id as string
    expect(stored.event_payload.findings).toEqual([
      { unit_id: unitId, statement },
    ])
    const unit = await admin.selectFrom('atomic_unit').select(['value_json', 'qualifiers_json'])
      .where('tenant_id', '=', tenantId).where('id', '=', unitId).executeTakeFirstOrThrow()
    expect(unit).toMatchObject({
      value_json: { type: 'string', value: statement },
      qualifiers_json: { fields: { speaker: 'sara' } },
    })
    const evidence = await admin.selectFrom('atomic_unit_evidence as evidence')
      .innerJoin('object_ref as source', 'source.id', 'evidence.evidence_object_ref_id')
      .select(['source.object_type', 'source.object_id', 'evidence.policy_snapshot_json', 'evidence.quote_text'])
      .where('evidence.tenant_id', '=', tenantId).where('evidence.unit_id', '=', unitId).executeTakeFirstOrThrow()
    expect(evidence).toMatchObject({ object_type: 'chat_message', object_id: messageId, quote_text: quote,
      policy_snapshot_json: { provenance: { origin: 'proactive_wake' } } })
  } finally {
    await closeDatabase()
    await admin.destroy()
    vi.unstubAllEnvs()
  }
})
