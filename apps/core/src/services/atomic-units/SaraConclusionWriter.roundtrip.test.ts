import { randomBytes, randomUUID } from 'node:crypto'
import { sql } from 'kysely'
import { expect, it, vi } from 'vitest'
import { createTenantContextTestDb, createTestDb, ensureTenant } from '../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { AtomicUnitStore, KyselyAtomicUnitPersistenceAdapter } from './AtomicUnitStore'
import { writeSaraConclusion } from './SaraConclusionWriter'

it.runIf(process.env.SARA_INTEGRATION_TESTS === '1')('activates a SARA conclusion after reloading its origin fence', async () => {
  vi.stubEnv('ATOMIC_UNIT_FINGERPRINT_KEK_V1', randomBytes(32).toString('base64url'))
  const admin = createTestDb()
  const db = createTenantContextTestDb()
  try {
    const tenantId = randomUUID()
    const agentId = randomUUID()
    const threadId = randomUUID()
    const sourceMessageId = randomUUID()
    const sessionId = randomUUID()
    const turnId = randomUUID()
    const runId = randomUUID()
    const stepId = randomUUID()
    const leaseOwner = 'conclusion-roundtrip'
    const leaseGeneration = 1
    const writerAt = new Date(Date.now() - 1_000)
    const { id: userId } = (await sql<{ id: string }>`select id from auth.users order by id limit 1`.execute(admin)).rows[0]!

    await admin.transaction().execute(async trx => {
      await ensureTenant(trx, tenantId)
      await sql`insert into public.user_roles (tenant_id, user_id, role)
        values (${tenantId}::uuid, ${userId}::uuid, 'admin')`.execute(trx)
      await sql`insert into public.agent (id, tenant_id, name, role, agent_key, display_name, status)
        values (${agentId}::uuid, ${tenantId}::uuid, 'conclusion-roundtrip', 'communicator',
          ${`conclusion-roundtrip-${agentId}`}, 'Conclusion round trip', 'active')`.execute(trx)
      await trx.insertInto('chat_threads').values({
        id: threadId, tenant_id: tenantId, owner_user_id: userId, title: 'TEST 1.101 S12',
        visibility: 'private', assigned_agent_id: agentId,
      } as never).execute()
      await trx.insertInto('agent_session').values({
        id: sessionId, tenant_id: tenantId, session_type: 'chat', source_entity_type: 'chat_thread',
        source_entity_id: threadId, agent_id: agentId,
      } as never).execute()
      await trx.insertInto('chat_messages').values({
        id: sourceMessageId, thread_id: threadId, agent_session_id: sessionId, role: 'user',
        content: 'TEST 1.101 S12', message_params: { sender: { class: 'owner' } },
      } as never).execute()
      await trx.insertInto('chat_turn').values({
        id: turnId, tenant_id: tenantId, thread_id: threadId, agent_session_id: sessionId, agent_id: agentId,
        user_message_id: sourceMessageId, requested_by_user_id: userId, status: 'running',
      } as never).execute()
      await trx.insertInto('agent_session_run').values({
        id: runId, tenant_id: tenantId, session_id: sessionId, run_type: 'chat', chat_turn_id: turnId,
        started_at: new Date(writerAt.getTime() - 1_000), lease_owner: leaseOwner,
        lease_generation: leaseGeneration, lease_expires_at: new Date(Date.now() + 60_000),
      } as never).execute()
      await trx.updateTable('chat_turn').set({ active_run_id: runId }).where('id', '=', turnId).execute()
      await trx.updateTable('agent_session').set({ active_run_id: runId }).where('id', '=', sessionId).execute()
      await trx.insertInto('agent_session_step').values({
        id: stepId, tenant_id: tenantId, session_id: sessionId, run_id: runId, step_index: 1,
        tool_call_id: stepId, tool_key: 'knowledge_remember', handler_kind: 'read', input_json: {},
        result_json: {}, result_status: 'success', created_at: writerAt,
      } as never).execute()
    })

    await runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'owner' }, async () => {
      const statement = 'The delivery date depends on approval.'
      const result = await writeSaraConclusion(db, {
        scope: { tenantId, userId, sessionId, runId, stepId, leaseOwner, leaseGeneration, threadId, turnId, sourceMessageId },
        statement,
      })
      expect(result).toMatchObject({ status: 'activated', statement })

      const { id: candidateId } = await admin.selectFrom('atomic_unit_candidate').select('id')
        .where('tenant_id', '=', tenantId).where('origin_run_id', '=', runId).executeTakeFirstOrThrow()
      const store = new AtomicUnitStore(new KyselyAtomicUnitPersistenceAdapter(db as never, {
        readSourcePolicy: async () => undefined,
        readOriginFence: async () => undefined,
      }))
      const candidate = await store.transaction(trx => trx.getCandidate(candidateId))
      expect(candidate?.originFence).toEqual({
        originRunId: runId,
        terminalArtifactId: expect.any(String),
        terminalSequence: 1,
        cancellationVersion: 0,
        ownershipEpoch: writerAt.getTime(),
      })
      expect(candidate?.inheritedPolicy.extraction_confidence).toEqual({ kind: 'model_self_assessment' })
    })
  } finally {
    await db.destroy()
    await admin.destroy()
    vi.unstubAllEnvs()
  }
})
