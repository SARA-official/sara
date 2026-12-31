import { MemoryCommitService } from '../atomic-units/MemoryCommitService'
import { KnowledgeRememberService } from '../atomic-units/KnowledgeRememberService'
import { MEMORY_SOURCE_AUTHORSHIP_UNVERIFIED } from '../atomic-units/MemoryWriteJudgment'
import { AIModelGateway } from '../../ai-runtime/gateway/AIModelGateway'
import type { TypeSafeJudgmentResult } from '../../ai-runtime/adapters/TypeSafeSystemOneAdapter'
import { chatMemoryPassRunId } from '../chat/memory-pass/ChatMemoryPassTrigger'
import { DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS } from '@sara/contracts'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Database } from '../../config/database'
import {
  createTestDb,
  createTenantContextTestDb,
  ensureTenant,
} from '../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { assertOwnChatOrRunFact, KyselyAtomicUnitGovernedSemanticAdapter, readAtomicUnitGovernedFence } from '../atomic-units/AtomicUnitGovernedSemanticAdapter'
import { AtomicUnitGovernedActionCoordinator, type AtomicUnitGovernedActionInput } from '../atomic-units/AtomicUnitGovernedActionCoordinator'
import { KyselyAtomicUnitGovernedActionStore } from '../atomic-units/AtomicUnitGovernedActionStore'
import { KyselyAtomicUnitAu7GovernanceGate } from '../atomic-units/AtomicUnitAu7Governance'
import { OWN_STATEMENT_WITHDRAWAL_REVISION, OWN_RUN_FACT_WITHDRAWAL_REVISION,
  OWN_RUN_FACT_WITHDRAWAL_REVERT_REVISION } from '../atomic-units/AtomicUnitOwnStatementWithdrawalPolicy'
import { createChatAtomicUnitSourceRegistrationService } from '../chat/ChatAtomicUnitSourceRegistrationService'
import { createAtomicContextService } from '../atomic-units/AtomicContextService'
import { getAtomicUnitProductionRuntime } from '../atomic-units/AtomicUnitProductionRuntime'
import { getAtomicContextProfileContract } from '../atomic-units/AtomicContextProfileContract'
import { ChatAtomicUnitSourceDiscoveryAdapter } from '../atomic-units/ChatAtomicUnitSourceDiscoveryAdapter'
import { AtomicUnitSemanticResolutionFacade } from '../atomic-units/AtomicUnitSemanticResolutionFacade'
import { buildObjectWikiInput } from '../semantic-memory/wiki/ObjectWikiInputAssembler'
import { KyselyObjectWikiSourceCitationResolver } from '../semantic-memory/wiki/ObjectWikiSourceCitationResolver'
import { contactWikiProjection } from '../semantic-memory/wiki/ContactWikiProjection'
import { renderObjectWikiContent } from '../semantic-memory/wiki/ObjectWikiRenderer'
import { ATOMIC_SEMANTIC_RESOLUTION_REQUEST_SCHEMA } from '../atomic-units/AtomicUnitSemanticResolutionContracts'
import { PreparedWorkLedgerService } from './PreparedWorkLedgerService'
import {
  GovernedChatAtomicUnitMaterializer,
  PreparedAtomicUnitChatMaterializationPipelineService,
  preparedAtomicUnitChatMaterializationInternals,
  type PreparedAtomicUnitChatMaterializationExecutionResult,
  type ChatAtomicUnitSemanticExtractionInput,
  type ChatAtomicUnitSemanticExtractionResult,
  type ChatAtomicUnitMaterializationSource,
} from './PreparedAtomicUnitChatMaterializationPipelineService'
import {
  CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID,
  CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID,
  CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
  CHAT_ATOMIC_UNIT_MATERIALIZATION_PROMPT_VERSION,
  CHAT_ATOMIC_UNIT_PROCESSING_REVISION,
} from '../chat/ChatAtomicUnitMaterializationContract'

const COMPLETED_AT = new Date('2026-09-09T10:00:00.000Z')
interface Fixture {
  tenantId: string
  otherTenantId: string
  userId: string
  agentId: string
  threadId: string
  sessionId: string
  runId: string
  userMessageId: string
  finalMessageId: string
  turnId: string
  sourceId: string
  threadRefId: string
}
async function seedTurn(
  trx: Transaction<Database>,
  owner: Pick<Fixture, 'tenantId' | 'otherTenantId' | 'userId' | 'agentId'>
): Promise<Fixture> {
  const fixture: Fixture = {
    ...owner,
    threadId: randomUUID(),
    sessionId: randomUUID(),
    runId: randomUUID(),
    userMessageId: randomUUID(),
    finalMessageId: randomUUID(),
    turnId: randomUUID(),
    sourceId: randomUUID(),
    threadRefId: randomUUID(),
  }
  const f = fixture
  await sql`
    INSERT INTO public.chat_threads (id, tenant_id, owner_user_id, title)
    VALUES (${f.threadId}::uuid, ${f.tenantId}::uuid, ${f.userId}::uuid, 'Chat materialization fixture')
  `.execute(trx)
  await sql`
    INSERT INTO public.agent_session
      (id, tenant_id, session_type, source_entity_type, source_entity_id, agent_id)
    VALUES (${f.sessionId}::uuid, ${f.tenantId}::uuid, 'chat', 'chat_thread',
            ${f.threadId}::uuid, ${f.agentId}::uuid)
  `.execute(trx)
  await sql`
    INSERT INTO public.chat_messages (id, thread_id, role, content, created_at)
    VALUES (${f.userMessageId}::uuid, ${f.threadId}::uuid, 'user', 'I will ship the feature.',
            ${new Date(COMPLETED_AT.getTime() - 1_000)})
  `.execute(trx)
  await sql`
    INSERT INTO public.chat_turn
      (id, tenant_id, thread_id, user_message_id, requested_by_user_id, agent_id,
       agent_session_id, status, terminal_reason, completed_at, active_run_id)
    VALUES (${f.turnId}::uuid, ${f.tenantId}::uuid, ${f.threadId}::uuid,
            ${f.userMessageId}::uuid, ${f.userId}::uuid, ${f.agentId}::uuid,
            ${f.sessionId}::uuid, 'completed', 'assistant_reply_persisted', ${COMPLETED_AT}, NULL)
  `.execute(trx)
  await sql`
    INSERT INTO public.agent_session_run
      (id, session_id, tenant_id, run_type, chat_turn_id, finished_at)
    VALUES (${f.runId}::uuid, ${f.sessionId}::uuid, ${f.tenantId}::uuid, 'chat',
            ${f.turnId}::uuid, ${COMPLETED_AT})
  `.execute(trx)
  await sql`
    INSERT INTO public.chat_messages
      (id, thread_id, role, content, agent_session_run_id, chat_turn_id, created_at)
    VALUES (${f.finalMessageId}::uuid, ${f.threadId}::uuid, 'assistant', 'Recorded.',
            ${f.runId}::uuid, ${f.turnId}::uuid, ${COMPLETED_AT})
  `.execute(trx)
  await sql`
    UPDATE public.chat_turn SET final_message_id = ${f.finalMessageId}::uuid
    WHERE id = ${f.turnId}::uuid
  `.execute(trx)
  return fixture
}

describe.sequential('chat canonical atomic intake and completion checkpoint', () => {
  let admin: Kysely<Database>
  let db: Kysely<Database>
  let fixture: Fixture
  let priorKey: string | undefined
  let jobId: string

  beforeEach(async () => {
    priorKey = process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1
    process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1 = randomBytes(32).toString('base64url')
    admin = createTestDb()
    db = createTenantContextTestDb()
    const tenantId = randomUUID()
    await ensureTenant(admin, tenantId)
    fixture = await admin.transaction().execute(async (trx) => {
      const user = await sql<{ id: string }>`SELECT id FROM auth.users ORDER BY id LIMIT 1`
        .execute(trx)
        .then((r) => r.rows[0])
      if (!user) throw new Error('Isolated baseline auth user is required')
      const agentId = randomUUID()
      await sql`INSERT INTO public.agent (id,tenant_id,name,role,agent_key,display_name)
        VALUES (${agentId}::uuid,${tenantId}::uuid,'chat-proof','communicator',${`chat-proof-${agentId}`},'Chat proof')`.execute(
        trx
      )
      const f = await seedTurn(trx, { tenantId, otherTenantId: tenantId, userId: user.id, agentId })
      const evidence = JSON.stringify({
        schema: 'sara.toolbroker.rollout-decision-evidence.v1',
        transition: {
          operator_activation_opt_in: true,
          operator_activation_allowed: true,
          operator_activation_scorecard_required: false,
          target_scorecard_required: false,
          legal_transition: true,
          operator_activation_target_stage: 'default',
        },
      })
      await sql`INSERT INTO public.tool_broker_capability_rollout_decision
        (tenant_id,capability_id,capability_version,idempotency_key,to_stage,decision,reason,evidence_json,decision_hash)
        VALUES (${tenantId}::uuid,${CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID},${CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION},${randomUUID()},'default','applied','Isolated transaction proof fixture',${evidence}::jsonb,${'d'.repeat(64)})`.execute(
        trx
      )
      return f
    })
    await registerAndEnsureCurrentSource(COMPLETED_AT)
  })
  async function registerAndEnsureCurrentSource(
    observationUpperBound: Date,
    processingRevision: string = CHAT_ATOMIC_UNIT_PROCESSING_REVISION
  ) {
    const tenantId = fixture.tenantId
    // Production dispatch registers these canonical source/origin identities before admission.
    const registration = await createChatAtomicUnitSourceRegistrationService(
      admin
    ).registerExplicitTurn({
      tenantId,
      threadId: fixture.threadId,
      turnId: fixture.turnId,
      runId: fixture.runId,
      finalMessageId: fixture.finalMessageId,
      userMessageId: fixture.userMessageId,
    })
    expect(registration.ok).toBe(true)
    const registeredRefs = await admin
      .selectFrom('object_ref')
      .select(['id', 'object_type', 'object_id', 'source_hash', 'source_version', 'updated_at'])
      .where('tenant_id', '=', tenantId)
      .execute()
    for (const [type, id] of [
      ['chat_thread', fixture.threadId],
      ['chat_run', fixture.runId],
      ['chat_turn', fixture.turnId],
      ['chat_message', fixture.userMessageId],
    ])
      expect(registeredRefs.some((ref) => ref.object_type === type && ref.object_id === id)).toBe(
        true
      )
    expect(registeredRefs.some((ref) => ref.object_id === fixture.finalMessageId)).toBe(false)
    const source = registeredRefs.find(
      (ref) => ref.object_type === 'chat_message' && ref.object_id === fixture.userMessageId
    )!
    expect(source.source_hash).toBeTruthy()
    expect(source.updated_at.getTime()).toBeLessThanOrEqual(observationUpperBound.getTime())
    fixture.sourceId = source.id
    fixture.threadRefId = registeredRefs.find(
      (ref) => ref.object_type === 'chat_thread' && ref.object_id === fixture.threadId
    )!.id
    const job = await new PreparedWorkLedgerService(admin).ensure({
      tenantId,
      objectRefId: fixture.sourceId,
      lane: 'prepared.atomic_unit',
      requirementKey: 'atomic_units',
      requirementProfileKey: 'chat',
      requirementDependencyKeys: [],
      sourceJobTable: 'chat_turn',
      sourceJobId: fixture.turnId,
      requirementVariant: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID,
      sourceHash: source.source_hash!,
      sourceVersion: Number(source.source_version),
      processingRevision,
      jobVersion: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID,
      idempotencyKey: `chat-proof:${source.id}:${source.source_version}:${processingRevision}`,
      priorityClass: 'p2',
      maxAttempts: 3,
      metrics: {
        schema: 'sara.chat.atomic-unit-materialization-job.v1',
        capability_id: CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID,
        capability_version: CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
        profile_id: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROFILE_ID,
        source_version: Number(source.source_version),
        processing_revision: processingRevision,
        tenant_id: tenantId,
        thread_id: fixture.threadId,
        turn_id: fixture.turnId,
        run_id: fixture.runId,
        user_message_id: fixture.userMessageId,
        final_message_id: fixture.finalMessageId,
        requested_by_user_id: fixture.userId,
      },
    })
    jobId = job.id
  }

  afterEach(async () => {
    vi.restoreAllMocks()
    // The isolated database runner owns disposal. Preserve append-only AU/rollout history here.
    if (admin && fixture)
      await admin
        .updateTable('prepared_job')
        .set({ status: 'cancelled', lease_owner: null, lease_until: null })
        .where('tenant_id', '=', fixture.tenantId)
        .where('status', 'in', ['pending', 'running', 'retry_scheduled'])
        .execute()
    await db?.destroy()
    await admin?.destroy()
    if (priorKey === undefined) delete process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1
    else process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1 = priorKey
  })
  async function lease() {
    const job = await admin
      .selectFrom('prepared_job')
      .selectAll()
      .where('id', '=', jobId)
      .executeTakeFirstOrThrow()
    const claimed = await new PreparedWorkLedgerService(admin).claim({
      tenantId: fixture.tenantId,
      preparedJobId: jobId,
      workerId: 'chat-proof',
      leaseSeconds: 120,
      now: new Date(Math.max(Date.now(), job.run_after.getTime() + 1)),
    })
    expect(claimed.claimed).toBe(true)
    return {
      tenantId: fixture.tenantId,
      preparedJobId: jobId,
      workerId: 'chat-proof',
      leaseGeneration: claimed.envelope!.leaseGeneration,
    }
  }
  function result(summary: string): ChatAtomicUnitSemanticExtractionResult {
    return {
      provider: 'deterministic-fixture',
      model: 'fixture',
      promptVersion: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROMPT_VERSION,
      sourceQuote: 'I will ship the feature.',
      sourceAttribution: 'user_explicit',
      proposals: preparedAtomicUnitChatMaterializationInternals.compileModelProposals(
        [{ category: 'goal', source_act: 'assertion' as const, label_key: 'chat.current_goal', summary }],
        {
          sourceMessageId: fixture.userMessageId,
          provider: 'deterministic-fixture',
          model: 'fixture',
        }
      ),
    }
  }
  function inTenant<T>(work: () => Promise<T>) {
    return runWithDatabaseTenantContext(
      {
        tenantId: fixture.tenantId,
        userId: fixture.userId,
        tenantRole: 'owner',
        isPlatformAdmin: false,
      },
      work
    )
  }
  async function makeTurnRunning(content: string, createdAt = new Date('2026-10-20T08:00:00Z')) {
    await admin
      .updateTable('chat_messages')
      .set({ content, created_at: createdAt, superseded_by_message_id: null })
      .where('id', '=', fixture.userMessageId)
      .execute()
    await admin
      .updateTable('agent_session_run')
      .set({ finished_at: null })
      .where('id', '=', fixture.runId)
      .execute()
    await admin
      .updateTable('chat_turn')
      .set({
        status: 'running',
        terminal_reason: null,
        completed_at: null,
        final_message_id: null,
        active_run_id: fixture.runId,
        cancel_requested_at: null,
      })
      .where('id', '=', fixture.turnId)
      .execute()
  }
  function explicitPreferenceInput(
    sourceQuote: string,
    dimension: 'communication' | 'terminology' | 'scheduling',
    weeklyPriority = false,
    requestedByUserId = fixture.userId
  ) {
    return {
      tenantId: fixture.tenantId,
      requestedByUserId,
      threadId: fixture.threadId,
      turnId: fixture.turnId,
      runId: fixture.runId,
      userMessageId: fixture.userMessageId,
      sourceQuote,
      labelKey: weeklyPriority
        ? ('user.weekly_priority' as const)
        : (`user.${dimension}_preference` as const),
      value: {
        type: 'structured' as const,
        schema_id: 'preference.v1' as const,
        fields: { dimension, preference: sourceQuote },
      },
      qualifiers: {
        schema_id: 'preference.v1' as const,
        schema_version: 1 as const,
        fields: { dimension },
      },
    }
  }
  function semanticRequest() {
    return {
      schema: ATOMIC_SEMANTIC_RESOLUTION_REQUEST_SCHEMA,
      server_owned: true,
      actor: {
        tenant_id: fixture.tenantId,
        user_id: fixture.userId,
        workspace_key: 'tenant',
        visibility_policy_revision: 'visibility-v1',
        source_policy_revision: 'source-policy-v1',
        allowed_visibility_scopes: ['tenant', 'scope'],
        deletion_enforced: true,
        no_ai_usage_enforced: true,
        memory_firewall_enforced: true,
      },
      route: {
        consumer_key: 'canonical-agent-context',
        profile_key: 'canonical-agent.atomic-context.v1',
        capability_id: 'atomic-context.read',
        capability_version: '1.0.0',
        cohort: 'control',
        route_revision: 'route-v1',
      },
      query: { text: 'all source facts', normalized_hash: 'source-facts-hash-aaaa' },
      current_refs: [{ object_ref_id: fixture.threadRefId, selection_reason: 'selected_object' }],
      working_context: {
        schema: 'sara.working-context.v1',
        items: [],
        omissions: { total_count: 0, reason_codes: [] },
      },
      effective_selectors: { exact: true, relationships: false, vector: false, evidence: 'none' },
      bounds: { max_claims: 1, max_chars: 10_000, deadline_ms: 30_000 },
    } as const
  }
  async function count(executor: Kysely<Database>, table: string) {
    return Number(
      (
        await sql<{
          count: string
        }>`SELECT count(*)::text AS count FROM ${sql.table(table)} WHERE tenant_id=${fixture.tenantId}::uuid`.execute(
          executor
        )
      ).rows[0].count
    )
  }

  it.each((['chat', 'background_run', 'proactive_wake'] as const).flatMap(origin =>
    (['workspace_read', 'email_message_lookup_one', 'email_message_search'] as const).map(readTool => ({ origin, readTool }))))(
    'W1 run tool fact persists with exact $origin provenance from $readTool and refuses a system-message quote', async ({ origin, readTool }) => {
    await sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES(${fixture.tenantId}::uuid,${fixture.userId}::uuid,'admin')`.execute(admin)
    const text = 'Die Testfirma hat 15 Mitarbeiter.'
    await makeTurnRunning('Lies die Mail und merke dir den Fakt.', new Date())
    const readStep = randomUUID(), writeStep = randomUUID()
    await admin.updateTable('agent_session_run').set({ lease_owner: 'w1', lease_generation: 1,
      lease_expires_at: new Date(Date.now() + 3600000), ...(origin === 'background_run' ? { chat_turn_id: null } : {}) })
      .where('id', '=', fixture.runId).execute()
    await admin.updateTable('agent_session').set({ active_run_id: fixture.runId,
      ...(origin === 'background_run' ? { session_type: 'task', source_entity_type: 'task', source_entity_id: randomUUID() } : {}) })
      .where('id', '=', fixture.sessionId).execute()
    if (origin === 'proactive_wake') {
      await admin.updateTable('agent').set({ status: 'active' }).where('id', '=', fixture.agentId).execute()
      await admin.updateTable('chat_threads').set({ visibility: 'private', assigned_agent_id: fixture.agentId })
        .where('id', '=', fixture.threadId).execute()
      await admin.updateTable('chat_messages').set({ role: 'system' }).where('id', '=', fixture.userMessageId).execute()
      const snapshot = { schema: 'sara.proactive.run.v1', user_id: fixture.userId, source_turn_id: fixture.turnId,
        config_revision: 1, system_prompt: 'W1 isolated wake', model: null, tool_denylist: [], hash: 'w1' }
      await admin.updateTable('agent_session_run').set({ tool_scope_snapshot_json: { proactive: snapshot } })
        .where('id', '=', fixture.runId).execute()
      await admin.insertInto('user_settings').values({ id: randomUUID(), tenant_id: fixture.tenantId,
        user_id: fixture.userId, key: 'sara.proactive', value: { agent_id: fixture.agentId,
          thread_id: fixture.threadId, session_id: fixture.sessionId, config_revision: 1 } } as never).execute()
      const wake = randomUUID()
      for (const [id, type, key, payload] of [
        [randomUUID(), 'proactive.run.snapshot', `proactive:snapshot:${fixture.turnId}`, snapshot],
        [wake, 'proactive.wakeup', `w1:wake:${wake}`, { message_id: fixture.userMessageId,
          execution_principal: fixture.userId, session_wake_cause: { schema: 'sara.session-wake-cause.v1',
            cause_id: wake, session_id: fixture.sessionId } }],
      ] as const) await admin.insertInto('agent_session_pending_event').values({ id, tenant_id: fixture.tenantId,
        session_id: fixture.sessionId, event_type: type, dedupe_key: key, event_payload: payload } as never).execute()
    }
    for (const [id, index, tool, result] of [[readStep, 1, readTool, text], [writeStep, 2, 'knowledge_remember', null]] as const)
      await admin.insertInto('agent_session_step').values({ id, tenant_id: fixture.tenantId, session_id: fixture.sessionId,
        run_id: fixture.runId, step_index: index, tool_call_id: id, tool_key: tool, handler_kind: 'read',
        input_json: { domain: 'email' }, result_json: { tool_result: result }, result_status: 'success' } as never).execute()
    const scope = { tenantId: fixture.tenantId, userId: fixture.userId, sessionId: fixture.sessionId,
      runId: fixture.runId, stepId: writeStep, leaseOwner: 'w1', leaseGeneration: 1,
      ...(origin !== 'background_run' ? { threadId: fixture.threadId, turnId: fixture.turnId, sourceMessageId: fixture.userMessageId } : {}) }
    const run = <T>(work: () => T) => runWithDatabaseTenantContext({ tenantId: fixture.tenantId, userId: fixture.userId,
      canonicalAgentOperation: { ...scope, agentId: fixture.agentId, threadId: scope.threadId ?? null,
        turnId: scope.turnId ?? null } }, work)
    const input = { scope, classifier: { provider: 'fixture', model: 'fixture', promptVersion: 'w1' },
      proposal: { assertionId: 'sara-test-t0041-w1-bg-0041', category: 'source_fact', labelKey: 'chat.source_fact', summary: text,
        confidence: 0.9, occurredAt: '2026-11-02',
        sourceQuote: text, sourceStart: 0, sourceEnd: text.length } }
    const materializer = new GovernedChatAtomicUnitMaterializer(db)
    // A fresh live turn has no post-terminal source registration yet.
    await admin.deleteFrom('object_ref').where('tenant_id', '=', fixture.tenantId)
      .where('object_type', '=', 'chat_turn').where('object_id', '=', fixture.turnId).execute()
    const result = await run(() => materializer.materializeRunToolStatement(input))
    expect(result, JSON.stringify(result)).toMatchObject({ status: 'activated', unitId: expect.any(String) })
    const evidence = await admin.selectFrom('atomic_unit_evidence').selectAll()
      .where('unit_id', '=', result.unitId!).executeTakeFirstOrThrow()
    expect(evidence.policy_snapshot_json).toMatchObject({ provenance: { source: 'mail', origin, form: 'literal' } })
    expect(evidence.locator_json).toMatchObject({ type: 'tool_artifact', result_path: ['steps', `step-${readStep}`, 'tool_result'] })
    const beforeRejectedQuote = await count(admin, 'atomic_unit')
    await expect(run(() => materializer.materializeRunToolStatement({ ...input,
      proposal: { ...input.proposal, sourceQuote: 'Lies die Mail und merke dir den Fakt.' } })))
      .resolves.toMatchObject({ status: 'rejected', reason: 'SAME_RUN_TOOL_QUOTE_REQUIRED' })
    expect(await count(admin, 'atomic_unit')).toBe(beforeRejectedQuote)
    // Rejection is not a write, and a later admissible replay remains the same assertion.
    for (let replay = 0; replay < 3; replay += 1) {
      const repeated = await run(() => materializer.materializeRunToolStatement(input))
      expect(repeated, JSON.stringify(repeated)).toMatchObject({ unitId: result.unitId })
      expect(['activated', 'confirmed']).toContain(repeated.status)
      expect(await count(admin, 'atomic_unit')).toBe(beforeRejectedQuote)
    }
    await expect(run(() => materializer.materializeRunToolStatement({ ...input,
      proposal: { ...input.proposal, labelKey: 'chat.stable_constraint' } })))
      .resolves.toMatchObject({ status: 'rejected', reason: 'FOREIGN_CONTENT_FACTS_ONLY' })
    const settings = { ...DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS, learning: {
      chat_statements: 'off', research_results: 'off', documents: 'off', mail_new: 'off', mail_before_start: 'off',
    } }
    await admin.insertInto('tenant_settings').values({ tenant_id: fixture.tenantId, key: 'semantic_memory.sources.v1', value: settings } as never).execute()
    await expect(run(() => materializer.materializeRunToolStatement(input)))
      .resolves.toMatchObject({ status: 'rejected', reason: 'RESEARCH_LEARNING_DISABLED_OR_INSTRUCTION_REQUIRED' })
    await expect(run(() => materializer.materializeExplicitStatement({ tenantId: fixture.tenantId } as never)))
      .resolves.toMatchObject({ status: 'rejected', reason: 'MEMORY_LEARNING_DISABLED' })
    await expect(run(() => materializer.materialize({ source: { tenantId: fixture.tenantId } } as never)))
      .resolves.toMatchObject({ status: 'rejected', reason: 'MEMORY_LEARNING_DISABLED' })
    await admin.updateTable('tenant_settings').set({ value: DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS })
      .where('tenant_id', '=', fixture.tenantId).where('key', '=', 'semantic_memory.sources.v1').execute()
    const nextRead = randomUUID(), nextWrite = randomUUID(), nextText = 'Die Testfirma hat 16 Mitarbeiter.'
    for (const [id, index, tool, value] of [[nextRead, 3, readTool, nextText], [nextWrite, 4, 'knowledge_remember', null]] as const)
      await admin.insertInto('agent_session_step').values({ id, tenant_id: fixture.tenantId, session_id: fixture.sessionId,
        run_id: fixture.runId, step_index: index, tool_call_id: id, tool_key: tool, handler_kind: 'read',
        input_json: { domain: 'email' }, result_json: { tool_result: value }, result_status: 'success' } as never).execute()
    const resumed = await run(() => materializer.materializeRunToolStatement({ ...input, scope: { ...scope, stepId: nextWrite },
      proposal: { ...input.proposal, assertionId: 'a2', summary: nextText, sourceQuote: nextText } }))
    expect(resumed, JSON.stringify(resumed)).toMatchObject({ status: 'activated', unitId: expect.any(String) })
    expect(resumed.unitId).not.toBe(result.unitId)
    await admin.updateTable('object_ref').set({ no_ai_usage: true })
      .where('tenant_id', '=', fixture.tenantId).where('object_type', '=', 'chat_run').where('object_id', '=', fixture.runId).execute()
    await expect(run(() => materializer.materializeRunToolStatement({ ...input, scope: { ...scope, stepId: nextWrite } })))
      .rejects.toThrow('nicht zum Lernen freigegeben')
    expect((await admin.selectFrom('object_ref').select('no_ai_usage').where('tenant_id', '=', fixture.tenantId)
      .where('object_type', '=', 'chat_run').where('object_id', '=', fixture.runId).executeTakeFirstOrThrow()).no_ai_usage).toBe(true)
    if (readTool === 'workspace_read') await proveOwnRunWithdrawal(result.unitId!, origin)
  })

  it.each(['existing contact 1', 'existing contact 2', 'existing contact 3', 'absent contact'] as const)(
    '1.74 run-tool uses the canonical contact resolver: %s', async (scenario) => {
      await sql`INSERT INTO public.user_roles(tenant_id,user_id,role)
        VALUES(${fixture.tenantId}::uuid,${fixture.userId}::uuid,'admin')`.execute(admin)
      const contactId = randomUUID(), contactRefId = randomUUID()
      const firstName = `ZQ${randomUUID().replaceAll('-', '')}`, lastName = 'Zuordnung'
      const name = `${firstName} ${lastName}`, text = `${name} spielt gern Golf.`
      if (scenario !== 'absent contact') {
        await admin.insertInto('contact').values({ id: contactId, tenant_id: fixture.tenantId,
          first_name: firstName, last_name: lastName, formality: 'unknown',
          preferred_language: 'unknown', gender: 'unknown', contacts: {}, tags: {}, metadata: {},
        } as never).execute()
        await sql`INSERT INTO public.object_ref(id,tenant_id,object_type,object_id,source_kind,
          source_hash,source_version,visibility_scope,no_ai_usage)
          VALUES(${contactRefId}::uuid,${fixture.tenantId}::uuid,'contact',${contactId},'user_created',
            ${'b'.repeat(64)},1,'tenant',false)`.execute(admin)
      }
      await makeTurnRunning('Lies die Mail und merke dir den Fakt.', new Date())
      await admin.updateTable('agent_session_run').set({ lease_owner: 'w2-contact', lease_generation: 1,
        lease_expires_at: new Date(Date.now() + 3600000) }).where('id', '=', fixture.runId).execute()
      await admin.updateTable('agent_session').set({ active_run_id: fixture.runId })
        .where('id', '=', fixture.sessionId).execute()
      const readStep = randomUUID(), writeStep = randomUUID()
      for (const [id, index, tool, result] of [[readStep, 1, 'workspace_read', text],
        [writeStep, 2, 'knowledge_remember', null]] as const)
        await admin.insertInto('agent_session_step').values({ id, tenant_id: fixture.tenantId,
          session_id: fixture.sessionId, run_id: fixture.runId, step_index: index, tool_call_id: id,
          tool_key: tool, handler_kind: 'read', input_json: { domain: 'email' },
          result_json: { tool_result: result }, result_status: 'success' } as never).execute()
      const scope = { tenantId: fixture.tenantId, userId: fixture.userId, sessionId: fixture.sessionId,
        runId: fixture.runId, stepId: writeStep, leaseOwner: 'w2-contact', leaseGeneration: 1,
        threadId: fixture.threadId, turnId: fixture.turnId, sourceMessageId: fixture.userMessageId }
      const outcome = await runWithDatabaseTenantContext({ tenantId: fixture.tenantId,
        userId: fixture.userId, tenantRole: 'owner', isPlatformAdmin: false,
        canonicalAgentOperation: { ...scope, agentId: fixture.agentId } }, () =>
        new GovernedChatAtomicUnitMaterializer(db).materializeRunToolStatement({ scope,
          classifier: { provider: 'fixture', model: 'fixture', promptVersion: 'w2-contact' },
          proposal: { assertionId: 'w2-contact', category: 'source_fact', labelKey: 'chat.source_fact',
            summary: text, sourceQuote: text, sourceStart: 0, sourceEnd: text.length,
            confidence: 0.9, about: { kind: 'contact', name } } }))
      expect(outcome, JSON.stringify(outcome)).toMatchObject({ status: 'activated', unitId: expect.any(String) })
      const unit = await admin.selectFrom('atomic_unit').select(['subject_object_ref_id', 'qualifiers_json'])
        .where('tenant_id', '=', fixture.tenantId).where('id', '=', outcome.unitId!).executeTakeFirstOrThrow()
      const links = await admin.selectFrom('atomic_unit_object_link').select(['object_ref_id', 'role'])
        .where('tenant_id', '=', fixture.tenantId).where('unit_id', '=', outcome.unitId!).execute()
      if (scenario === 'absent contact') {
        expect(unit.qualifiers_json).toMatchObject({ fields: {
          subject_unresolved: { kind: 'contact', name, candidate_count: 0 } } })
        expect(unit.qualifiers_json).not.toHaveProperty('fields.subject_resolution_error')
        expect(links).toEqual([])
      } else {
        expect(unit.subject_object_ref_id).toBe(contactRefId)
        expect(unit.qualifiers_json).not.toHaveProperty('fields.subject_unresolved')
        expect(unit.qualifiers_json).not.toHaveProperty('fields.subject_resolution_error')
        expect(links).toEqual([{ object_ref_id: contactRefId, role: 'about' }])
      }
      if (scenario === 'existing contact 1') {
        // A new source-reading step can justify a retry after a quote rejection. Its changed
        // artifact location must add evidence to this fact, not create another identical fact.
        const originalCount = await count(admin, 'atomic_unit')
        for (let replay = 0; replay < 3; replay += 1) {
          const laterRead = randomUUID(), laterWrite = randomUUID()
          for (const [id, index, tool, result] of [[laterRead, 3 + replay * 2, 'workspace_read', text],
            [laterWrite, 4 + replay * 2, 'knowledge_remember', null]] as const)
            await admin.insertInto('agent_session_step').values({ id, tenant_id: fixture.tenantId,
              session_id: fixture.sessionId, run_id: fixture.runId, step_index: index, tool_call_id: id,
              tool_key: tool, handler_kind: 'read', input_json: { domain: 'email' },
              result_json: { tool_result: result }, result_status: 'success' } as never).execute()
          const replayScope = { ...scope, stepId: laterWrite }
          const repeated = await runWithDatabaseTenantContext({ tenantId: fixture.tenantId,
            userId: fixture.userId, tenantRole: 'owner', isPlatformAdmin: false,
            canonicalAgentOperation: { ...replayScope, agentId: fixture.agentId } }, () =>
            new GovernedChatAtomicUnitMaterializer(db).materializeRunToolStatement({ scope: replayScope,
              classifier: { provider: 'fixture', model: 'fixture', promptVersion: 'w2-contact' },
              proposal: { assertionId: `w2-contact-replay-${replay}`, category: 'source_fact',
                labelKey: 'chat.source_fact', summary: text, sourceQuote: text,
                sourceStart: 0, sourceEnd: text.length, confidence: 0.9,
                about: { kind: 'contact', name } } }))
          expect(repeated, JSON.stringify(repeated)).toMatchObject({ unitId: outcome.unitId })
          expect(['activated', 'confirmed']).toContain(repeated.status)
          expect(await count(admin, 'atomic_unit')).toBe(originalCount)
        }
        const liveRunSource = await admin.selectFrom('object_ref').select(['id', 'source_hash', 'source_version'])
          .where('tenant_id', '=', fixture.tenantId).where('object_type', '=', 'chat_run')
          .where('object_id', '=', fixture.runId).executeTakeFirstOrThrow()
        const completedAt = new Date()
        await admin.updateTable('agent_session_run').set({ finished_at: completedAt })
          .where('id', '=', fixture.runId).execute()
        await admin.updateTable('agent_session').set({ active_run_id: null })
          .where('id', '=', fixture.sessionId).execute()
        await admin.updateTable('chat_turn').set({ status: 'completed',
          terminal_reason: 'assistant_reply_persisted', completed_at: completedAt,
          active_run_id: null, final_message_id: fixture.finalMessageId })
          .where('id', '=', fixture.turnId).execute()
        await expect(createChatAtomicUnitSourceRegistrationService(admin).registerExplicitTurn({
          tenantId: fixture.tenantId, threadId: fixture.threadId, turnId: fixture.turnId,
          runId: fixture.runId, finalMessageId: fixture.finalMessageId,
          userMessageId: fixture.userMessageId })).resolves.toMatchObject({ ok: true })
        const terminalRunSource = await admin.selectFrom('object_ref').select(['id', 'source_hash', 'source_version'])
          .where('tenant_id', '=', fixture.tenantId).where('object_type', '=', 'chat_run')
          .where('object_id', '=', fixture.runId).executeTakeFirstOrThrow()
        // Completing the run changes lifecycle state, never the immutable tool-source identity.
        expect(terminalRunSource).toEqual(liveRunSource)

        fixture = await admin.transaction().execute(trx => seedTurn(trx, fixture))
        await registerAndEnsureCurrentSource(COMPLETED_AT)
        await makeTurnRunning('Lies dieselbe Mail und merke dir denselben Fakt.', new Date())
        await admin.updateTable('agent_session_run').set({ lease_owner: 'w2-contact', lease_generation: 1,
          lease_expires_at: new Date(Date.now() + 3600000) }).where('id', '=', fixture.runId).execute()
        await admin.updateTable('agent_session').set({ active_run_id: fixture.runId })
          .where('id', '=', fixture.sessionId).execute()
        const freshRead = randomUUID(), freshWrite = randomUUID()
        for (const [id, index, tool, result] of [[freshRead, 1, 'workspace_read', text],
          [freshWrite, 2, 'knowledge_remember', null]] as const)
          await admin.insertInto('agent_session_step').values({ id, tenant_id: fixture.tenantId,
            session_id: fixture.sessionId, run_id: fixture.runId, step_index: index, tool_call_id: id,
            tool_key: tool, handler_kind: 'read', input_json: { domain: 'email' },
            result_json: { tool_result: result }, result_status: 'success' } as never).execute()
        const freshScope = { tenantId: fixture.tenantId, userId: fixture.userId,
          sessionId: fixture.sessionId, runId: fixture.runId, stepId: freshWrite,
          leaseOwner: 'w2-contact', leaseGeneration: 1, threadId: fixture.threadId,
          turnId: fixture.turnId, sourceMessageId: fixture.userMessageId }
        const fromFreshRun = await runWithDatabaseTenantContext({ tenantId: fixture.tenantId,
          userId: fixture.userId, tenantRole: 'owner', isPlatformAdmin: false,
          canonicalAgentOperation: { ...freshScope, agentId: fixture.agentId } }, () =>
          new GovernedChatAtomicUnitMaterializer(db).materializeRunToolStatement({ scope: freshScope,
            classifier: { provider: 'fixture', model: 'fixture', promptVersion: 'w2-contact' },
            proposal: { assertionId: 'w2-contact-fresh-run', category: 'source_fact',
              labelKey: 'chat.source_fact', summary: text, sourceQuote: text,
              sourceStart: 0, sourceEnd: text.length, confidence: 0.9,
              about: { kind: 'contact', name } } }))
        expect(fromFreshRun, JSON.stringify(fromFreshRun)).toMatchObject({
          status: 'confirmed', unitId: outcome.unitId })
        expect(await count(admin, 'atomic_unit')).toBe(originalCount)
        const freshRunSource = await admin.selectFrom('object_ref').select('id')
          .where('tenant_id', '=', fixture.tenantId).where('object_type', '=', 'chat_run')
          .where('object_id', '=', fixture.runId).executeTakeFirstOrThrow()
        const evidenceRuns = await admin.selectFrom('atomic_unit_evidence').select('evidence_object_ref_id')
          .where('tenant_id', '=', fixture.tenantId).where('unit_id', '=', outcome.unitId!)
          .where('evidence_object_ref_id', 'in', [liveRunSource.id, freshRunSource.id]).execute()
        expect(new Set(evidenceRuns.map(row => row.evidence_object_ref_id)))
          .toEqual(new Set([liveRunSource.id, freshRunSource.id]))
      }
    }
  )

  async function proveOwnRunWithdrawal(unitId: string, origin: string) {
    const scope = { tenantId: fixture.tenantId, consumerId: 'w1-own-run', objectFamily: 'user',
      profileId: 'w1-own-run', labelKey: 'chat.source_fact', sourceClass: 'system_created',
      capabilityId: 'w1-own-run', capabilityVersion: '1.0.0' }
    const own = <T>(work: () => T) => runWithDatabaseTenantContext({ tenantId: fixture.tenantId, userId: fixture.userId }, work)
    const inputFor = async (action: 'retract' | 'reinstate' | 'confirm', actorUserId = fixture.userId): Promise<AtomicUnitGovernedActionInput> => {
      const fence = await own(() => readAtomicUnitGovernedFence(db, fixture.tenantId, unitId))
      const heads = await admin.selectFrom('atomic_unit_head').select(['head_key_hash', 'head_version'])
        .where('tenant_id', '=', fixture.tenantId).where('current_unit_id', '=', unitId).execute()
      const revision = await sql<{ revision: string }>`SELECT max(unit_sequence)::text revision FROM atomic_unit_transition
        WHERE tenant_id=${fixture.tenantId}::uuid AND unit_id=${unitId}::uuid`.execute(admin)
      const saved = action === 'reinstate' ? await admin.selectFrom('atomic_unit_trash').select('heads_json')
        .where('tenant_id', '=', fixture.tenantId).where('unit_id', '=', unitId).executeTakeFirstOrThrow() : null
      return { action, scope, tenantId: fixture.tenantId, actorUserId, targetKind: 'unit', targetId: unitId,
        requestId: randomUUID(), reasonCode: action === 'reinstate' ? 'USER_RESTORED' : 'USER_WITHDREW',
        expectedRevision: action === 'reinstate' ? Number(revision.rows[0].revision) : null,
        expectedPolicyRevision: fence!.policyRevision,
        expectedHeadVersions: saved ? Object.fromEntries((saved.heads_json as Array<{ head_key_hash: string; head_version: number }>)
          .map(h => [h.head_key_hash, h.head_version + 1]))
          : Object.fromEntries(heads.map(h => [h.head_key_hash.toString('hex'), Number(h.head_version)])),
        correctionText: null, proposedScope: null, canonicalUpdate: null }
    }
    const check = async (actorUserId = fixture.userId) => {
      const input = { tenantId: fixture.tenantId, actorUserId, targetId: unitId } as AtomicUnitGovernedActionInput
      return own(() => db.transaction().execute(trx => assertOwnChatOrRunFact(trx, input)))
    }
    await expect(check()).rejects.toMatchObject({ code: 'AU7_OPERATION_DENIED' }) // current noAI remains effective
    await admin.updateTable('object_ref').set({ no_ai_usage: false }).where('tenant_id', '=', fixture.tenantId)
      .where('object_type', '=', 'chat_run').where('object_id', '=', fixture.runId).execute()
    // Withdrawal uses the recorded principal after the producing run and its lease have ended.
    await admin.updateTable('agent_session_run').set({ finished_at: new Date(), lease_expires_at: new Date(0) })
      .where('id', '=', fixture.runId).execute()
    await expect(check()).resolves.toBeUndefined()
    await admin.updateTable('object_ref').set({ source_hash: 'e'.repeat(64), source_version: 2, creator_user_id: null })
      .where('tenant_id', '=', fixture.tenantId).where('object_type', '=', 'chat_run').where('object_id', '=', fixture.runId).execute()
    await expect(check()).resolves.toBeUndefined() // post-terminal run bookkeeping is not a different tool artifact
    const other = randomUUID()
    await sql`INSERT INTO auth.users(id,email) VALUES (${other}::uuid,${`${other}@example.test`})`.execute(admin)
    await sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES(${fixture.tenantId}::uuid,${other}::uuid,'admin')`.execute(admin)
    await expect(check(other)).rejects.toMatchObject({ code: 'AU7_OPERATION_DENIED' })
    await admin.updateTable('object_ref').set({ owner_user_id: other })
      .where('tenant_id', '=', fixture.tenantId).where('object_type', '=', 'chat_run').where('object_id', '=', fixture.runId).execute()
    // Even mutable ownership metadata cannot replace the principal captured at materialization.
    // Use the fixture administrator so this tests the explicit guard rather than an RLS denial.
    await expect(admin.transaction().execute(trx => assertOwnChatOrRunFact(trx, {
      tenantId: fixture.tenantId, actorUserId: other, targetId: unitId,
    } as AtomicUnitGovernedActionInput))).rejects.toMatchObject({ code: 'AU7_OPERATION_DENIED' })
    await admin.updateTable('object_ref').set({ owner_user_id: fixture.userId })
      .where('tenant_id', '=', fixture.tenantId).where('object_type', '=', 'chat_run').where('object_id', '=', fixture.runId).execute()
    await admin.updateTable('object_ref').set({ visibility_scope: 'tenant' })
      .where('tenant_id', '=', fixture.tenantId).where('object_type', '=', 'chat_run').where('object_id', '=', fixture.runId).execute()
    await expect(check()).rejects.toMatchObject({ code: 'AU7_OPERATION_DENIED' })
    await admin.updateTable('object_ref').set({ visibility_scope: 'scope' })
      .where('tenant_id', '=', fixture.tenantId).where('object_type', '=', 'chat_run').where('object_id', '=', fixture.runId).execute()
    // A mail-pipeline source cannot acquire the own-run policy by sharing an actor or subject.
    await admin.updateTable('object_ref').set({ object_type: 'email_message', source_kind: 'provider_synced' })
      .where('tenant_id', '=', fixture.tenantId).where('object_type', '=', 'chat_run').where('object_id', '=', fixture.runId).execute()
    await expect(check()).rejects.toMatchObject({ code: 'AU7_OPERATION_DENIED' })
    await admin.updateTable('object_ref').set({ object_type: 'chat_run', source_kind: 'system_created' })
      .where('tenant_id', '=', fixture.tenantId).where('object_type', '=', 'email_message').where('object_id', '=', fixture.runId).execute()
    const decide = async (revision: string) => {
      await sql`INSERT INTO atomic_unit_au7_governance_decision(tenant_id,consumer_id,object_family,profile_id,
        label_key,source_class,capability_id,capability_version,stage,enabled,decision_revision,evidence_hash,allowed_operations,decided_by)
        VALUES(${fixture.tenantId}::uuid,${scope.consumerId},${scope.objectFamily},${scope.profileId},${scope.labelKey},
          ${scope.sourceClass},${scope.capabilityId},${scope.capabilityVersion},'default',true,${revision},${'d'.repeat(64)},
          ARRAY['governed_update']::text[],'operator')`.execute(admin)
    }
    const coordinator = new AtomicUnitGovernedActionCoordinator(new KyselyAtomicUnitAu7GovernanceGate(db),
      new KyselyAtomicUnitGovernedActionStore(db), new KyselyAtomicUnitGovernedSemanticAdapter(db), {} as never)
    await decide(OWN_STATEMENT_WITHDRAWAL_REVISION)
    await expect(own(async () => coordinator.execute(await inputFor('retract')))).rejects.toMatchObject({ code: 'AU7_OPERATION_DENIED' })
    await decide(OWN_RUN_FACT_WITHDRAWAL_REVISION)
    await expect(own(async () => coordinator.execute(await inputFor('confirm')))).rejects.toMatchObject({ code: 'AU7_OPERATION_DENIED' })
    const input = await inputFor('retract')
    const withdrawn = await own(() => coordinator.execute(input))
    expect(withdrawn, origin).toMatchObject({ state: 'completed', semantic: { status: 'unit_retract' } })
    expect((await own(() => coordinator.execute(input))).exactRetry).toBe(true)
    expect(await admin.selectFrom('atomic_unit').select('id').where('id', '=', unitId).execute()).toHaveLength(1)
    expect(await admin.selectFrom('atomic_unit_head').select('id').where('current_unit_id', '=', unitId).execute()).toHaveLength(0)
    const restored = await own(async () => coordinator.execute(await inputFor('reinstate')))
    expect(restored, origin).toMatchObject({ state: 'completed' })
    expect(await admin.selectFrom('atomic_unit_head').select('id').where('current_unit_id', '=', unitId)
      .where('exposure_state', '=', 'active').execute()).toHaveLength(1)
    await decide(OWN_RUN_FACT_WITHDRAWAL_REVERT_REVISION)
    await expect(own(async () => coordinator.execute(await inputFor('retract')))).rejects.toMatchObject({ code: 'AU7_OPERATION_DENIED' })
  }

  it('S2c commits a completed owner turn through the claimed pass and rejects an expired lease', async () => {
    for (const profile of ['current', 'timeline'] as const) {
      await sql`INSERT INTO tool_broker_capability_rollout_decision
        (tenant_id,capability_id,capability_version,idempotency_key,to_stage,decision,reason,evidence_json,decision_hash)
        SELECT tenant_id,${getAtomicContextProfileContract(profile).rolloutCapabilityId},'1.0.0',${randomUUID()},
          'default','applied','S2c isolated reader fixture',evidence_json,${'c'.repeat(64)}
        FROM tool_broker_capability_rollout_decision WHERE tenant_id=${fixture.tenantId}::uuid
          AND capability_id=${CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID} LIMIT 1`.execute(admin)
    }

    await sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES(${fixture.tenantId}::uuid,${fixture.userId}::uuid,'admin')`.execute(admin)
    const text = 'Bitte merk dir für später: Ich trinke gern Verbenentee.'
    await admin.updateTable('chat_messages').set({ content: text }).where('id', '=', fixture.userMessageId).execute()
    await admin.insertInto('tenant_settings').values({ tenant_id: fixture.tenantId, key: 'chat.memory_pass',
      value: { enabled: true, dry_run: false, catalog_variant: true } } as never).execute()
    const source = { tenantId: fixture.tenantId, requestedByUserId: fixture.userId, threadId: fixture.threadId,
      turnId: fixture.turnId, sessionId: fixture.sessionId, sourceRunId: fixture.runId,
      userMessageId: fixture.userMessageId, replyMessageId: fixture.finalMessageId }
    const passRunId = chatMemoryPassRunId(fixture.tenantId, fixture.turnId)
    const ledger = new PreparedWorkLedgerService(admin)
    const job = await ledger.ensure({ tenantId: fixture.tenantId, lane: 'prepared.atomic_unit',
      jobVersion: 'chat_memory_pass', sourceJobTable: 'chat_turn', sourceJobId: fixture.turnId,
      sourceHash: 'b'.repeat(64), idempotencyKey: `chat-memory-pass:${fixture.turnId}`, maxAttempts: 2,
      metrics: { memory_pass: { source_run_id: fixture.runId } } })
    const claim = await ledger.claim({ tenantId: fixture.tenantId, preparedJobId: job.id,
      workerId: 'isolated-s2c', leaseSeconds: 60 })
    expect(claim.claimed).toBe(true)
    await admin.insertInto('agent_session_run').values({ id: passRunId, tenant_id: fixture.tenantId,
      session_id: fixture.sessionId, chat_turn_id: fixture.turnId, run_type: 'system',
      tool_scope_snapshot_json: { kind: 'chat_memory_pass', prepared_job_id: job.id } } as never).execute()
    const authority = { source, preparedJobId: job.id, workerId: 'isolated-s2c', leaseGeneration: claim.envelope!.leaseGeneration }
    const input = { authority, model: 'fixture', provider: 'fixture',
      sources: [{ ref: 'u0', id: fixture.userMessageId, type: 'chat_message' as const, role: 'user' as const, text }],
      arguments: { entries: [{ ref: 'e1', kind: 'fact', value: 'Ich trinke gern Verbenentee.', language: 'de',
        derivation: 'owner_statement', sources: [{ ref: 'u0', quote: text }],
        instruction: { ref: 'u0', quote: 'Bitte merk dir für später:' } }] } }
    await runWithDatabaseTenantContext({ tenantId: fixture.tenantId, userId: fixture.userId }, async () => {
      const result = await new MemoryCommitService(db).commit(input)
      expect(result.entries, JSON.stringify(result)).toMatchObject([{ action: 'stored', outcome: 'executed', unit_id: expect.any(String) }])
      const unitId = result.entries[0]!.unit_id!
      const unit = await admin.selectFrom('atomic_unit').selectAll().where('id', '=', unitId).executeTakeFirstOrThrow()
      expect(unit.label_key).toBe('chat.source_fact')
      expect(unit.label_schema_version).toBe(3)
      expect(JSON.stringify(unit.value_json)).not.toContain('Bitte merk dir')
      expect(await admin.selectFrom('atomic_unit_head').select('id').where('current_unit_id', '=', unitId)
        .where('exposure_state', '=', 'active').execute()).toHaveLength(1)
      const evidence = await admin.selectFrom('atomic_unit_evidence').select('locator_json').where('unit_id', '=', unitId).executeTakeFirstOrThrow()
      expect(evidence.locator_json).toMatchObject({ type: 'text_span', start_offset: text.indexOf('Ich trinke'), end_offset: text.length })
      const before = await count(admin, 'atomic_unit')
      await admin.updateTable('chat_messages').set({ message_params: { origin: 'machine' } }).where('id', '=', fixture.userMessageId).execute()
      const denied = await new MemoryCommitService(db).commit(input)
      expect(denied.entries).toMatchObject([{ action: 'rejected', error_code: 'INSTRUCTION_REQUIRED' }])
      expect(await count(admin, 'atomic_unit')).toBe(before)
      await admin.updateTable('chat_messages').set({ message_params: {} }).where('id', '=', fixture.userMessageId).execute()
      const foreign = '<claude>Die Testfirma sitzt in Wien.</claude>'
      await admin.updateTable('chat_messages').set({ content: foreign }).where('id', '=', fixture.userMessageId).execute()
      const blocked = await new MemoryCommitService(db).commit({ ...input,
        sources: [{ ...input.sources[0], text: foreign }], arguments: { entries: [{ ref: 'e2', kind: 'fact',
          value: 'Die Testfirma sitzt in Wien.', language: 'de', derivation: 'owner_statement',
          sources: [{ ref: 'u0', quote: 'Die Testfirma sitzt in Wien.' }] }] } })
      expect(blocked.entries).toMatchObject([{ action: 'rejected', error_code: 'CHAT_ATOMIC_UNIT_SOURCE_NOT_EXPLICIT' }])
      expect(await count(admin, 'atomic_unit')).toBe(before)
      await admin.updateTable('chat_messages').set({ content: text }).where('id', '=', fixture.userMessageId).execute()
      const researched = 'The TEST project uses Amber.'
      await admin.updateTable('chat_messages').set({ content: researched }).where('id', '=', fixture.finalMessageId).execute()
      const research = await new MemoryCommitService(db).commit({ ...input,
        sources: [...input.sources, { ref: 'a0', id: fixture.finalMessageId, type: 'chat_message', role: 'assistant', text: researched }],
        arguments: { entries: [{ ref: 'e3', kind: 'rule', scope: 'user', value: researched, language: 'en',
          derivation: 'sara_research', sources: [{ ref: 'a0', quote: researched }] }] } })
      expect(research.entries, JSON.stringify(research)).toMatchObject([{ action: 'stored', outcome: 'executed', kind: 'fact' }])
      const researchId = research.entries[0]!.unit_id!
      expect((await admin.selectFrom('atomic_unit_evidence').select('policy_snapshot_json')
        .where('unit_id', '=', researchId).executeTakeFirstOrThrow()).policy_snapshot_json)
        .toMatchObject({ provenance: { source: 'sara', form: 'literal', origin: 'chat' } })
      const receiptId = randomUUID()
      await admin.insertInto('agent_session_step').values({ id: receiptId, tenant_id: fixture.tenantId, session_id: fixture.sessionId,
        run_id: passRunId, step_index: 1, tool_call_id: receiptId, tool_key: 'memory_commit', handler_kind: 'runtime_meta',
        result_json: { tool_result: { entries: research.entries } }, result_status: 'success' } as never).execute()
      await expect(db.transaction().execute(trx => assertOwnChatOrRunFact(trx, {
        tenantId: fixture.tenantId, actorUserId: fixture.userId, targetId: researchId,
      } as AtomicUnitGovernedActionInput))).resolves.toBeUndefined()
      const wrongUser = randomUUID()
      await expect(db.transaction().execute(trx => assertOwnChatOrRunFact(trx, {
        tenantId: fixture.tenantId, actorUserId: wrongUser, targetId: researchId,
      } as AtomicUnitGovernedActionInput))).rejects.toMatchObject({ code: 'AU7_OPERATION_DENIED' })
      const scoped = 'In diesem TEST Chat bitte keine Vorschläge.'
      await admin.updateTable('chat_messages').set({content:scoped}).where('id','=',fixture.userMessageId).execute()
      const rule = await new MemoryCommitService(db).commit({...input,sources:[{...input.sources[0],text:scoped}],
        arguments:{entries:[{ref:'r1',kind:'rule',scope:'thread',value:'Keine Vorschläge.',language:'de',derivation:'owner_statement',sources:[{ref:'u0',quote:scoped}]}]}})
      expect(rule.entries,JSON.stringify(rule)).toMatchObject([{action:'stored',outcome:'executed'}])
      const threadRef = await admin.selectFrom('object_ref').select('id').where('tenant_id','=',fixture.tenantId)
        .where('object_type','=','chat_thread').where('object_id','=',fixture.threadId).executeTakeFirstOrThrow()
      expect(await admin.selectFrom('atomic_unit').select(['subject_object_ref_id','primary_scope_object_ref_id'])
        .where('id','=',rule.entries[0]!.unit_id!).executeTakeFirstOrThrow()).toEqual({subject_object_ref_id:threadRef.id,primary_scope_object_ref_id:threadRef.id})
      const credentialText = 'TEST secret canary m165-secret-value-never-index.'
      await admin.updateTable('chat_messages').set({content:credentialText}).where('id','=',fixture.userMessageId).execute()
      const credential = await new MemoryCommitService(db).commit({...input,sources:[{...input.sources[0],text:credentialText}],
        arguments:{entries:[{ref:'c1',kind:'fact',value:credentialText,contains_credential:true,language:'de',derivation:'owner_statement',sources:[{ref:'u0',quote:credentialText}]}]}})
      expect(credential.entries,JSON.stringify(credential)).toMatchObject([{action:'stored',sources:[{quote:null}]}])
      const credentialId=credential.entries[0]!.unit_id!
      const persisted = {unit:await admin.selectFrom('atomic_unit').selectAll().where('id','=',credentialId).executeTakeFirstOrThrow(),
        evidence:await admin.selectFrom('atomic_unit_evidence').selectAll().where('unit_id','=',credentialId).execute()}
      expect(JSON.stringify(persisted)).not.toContain('m165-secret-value-never-index')
      expect(JSON.stringify(credential)).not.toContain('m165-secret-value-never-index')
      await admin.updateTable('chat_messages').set({content:text}).where('id','=',fixture.userMessageId).execute()
      await sql`UPDATE user_roles SET role='viewer' WHERE tenant_id=${fixture.tenantId}::uuid AND user_id=${fixture.userId}::uuid`.execute(admin)
      await expect(new MemoryCommitService(db).commit(input)).rejects.toThrow('MEMORY_PASS_ACCESS_DENIED')
      await sql`UPDATE user_roles SET role='admin' WHERE tenant_id=${fixture.tenantId}::uuid AND user_id=${fixture.userId}::uuid`.execute(admin)
      await admin.updateTable('chat_messages').set({ai_context_enabled:false}).where('id','=',fixture.userMessageId).execute()
      expect((await new MemoryCommitService(db).commit(input)).entries).toMatchObject([{action:'rejected'}])
      await admin.updateTable('chat_messages').set({ai_context_enabled:true}).where('id','=',fixture.userMessageId).execute()
      const afterResearch = await count(admin, 'atomic_unit')
      await admin.updateTable('prepared_job').set({ lease_until: new Date(0) }).where('id', '=', job.id).execute()
      await expect(new MemoryCommitService(db).commit(input)).rejects.toThrow('MEMORY_PASS_LEASE_INVALID')
      expect(await count(admin, 'atomic_unit')).toBe(afterResearch)
      // Independent committed turns keep the earlier evidence immutable while testing relations.
      async function freshPass(statement:string) {
        const f=await admin.transaction().execute(trx=>seedTurn(trx,fixture))
        const observed=new Date()
        await admin.updateTable('chat_messages').set({content:statement,created_at:observed,
          message_params: { sender: { class: 'owner' } } }).where('id','=',f.userMessageId).execute()
        await admin.updateTable('chat_messages').set({created_at:new Date(observed.getTime()+1)}).where('id','=',f.finalMessageId).execute()
        const source={tenantId:f.tenantId,requestedByUserId:f.userId,threadId:f.threadId,turnId:f.turnId,sessionId:f.sessionId,
          sourceRunId:f.runId,userMessageId:f.userMessageId,replyMessageId:f.finalMessageId}
        const runId=chatMemoryPassRunId(f.tenantId,f.turnId)
        const job=await ledger.ensure({tenantId:f.tenantId,lane:'prepared.atomic_unit',jobVersion:'chat_memory_pass',
          sourceJobTable:'chat_turn',sourceJobId:f.turnId,sourceHash:'b'.repeat(64),idempotencyKey:`chat-memory-pass:${f.turnId}`,
          metrics:{memory_pass:{source_run_id:f.runId}}})
        const claim=await ledger.claim({tenantId:f.tenantId,preparedJobId:job.id,workerId:'isolated-s2d',leaseSeconds:60})
        expect(claim.claimed).toBe(true)
        await admin.insertInto('agent_session_run').values({id:runId,tenant_id:f.tenantId,session_id:f.sessionId,chat_turn_id:f.turnId,run_type:'system',
          tool_scope_snapshot_json:{kind:'chat_memory_pass',prepared_job_id:job.id}} as never).execute()
        const authority={source,preparedJobId:job.id,workerId:'isolated-s2d',leaseGeneration:claim.envelope!.leaseGeneration}
        return {authority,sources:[{ref:'u0',id:f.userMessageId,type:'chat_message' as const,role:'user' as const,text:statement}],
          finish:async()=>{await ledger.complete({tenantId:f.tenantId,preparedJobId:job.id,workerId:'isolated-s2d',leaseGeneration:claim.envelope!.leaseGeneration})}}
      }
      const shippingQuote = 'Verschicke künftig keine TEST-Nachricht ohne meine Freigabe.'
      const miraQuote = 'Nimm künftig keine Einladungen für mich an.'
      const miraMessage = `<excerpt>Vorschlag aus der TEST-Mail:</excerpt> „${miraQuote}“`
      const native = vi.spyOn(AIModelGateway.prototype, 'evaluateNativeIntent').mockImplementation(async ({ questions, state }) => {
        const selected = (state as Record<string, unknown>).selected_quote
        const answers: TypeSafeJudgmentResult['answers'] = questions.self_authored
          ? { self_authored: { type: 'noul', noul: selected === miraQuote ? 0.49 : 0.96 } }
          : questions.action ? { action: { type: 'noul', noul: 0.8 }, style_only: { type: 'noul', noul: 0.1 } }
          : questions.preference_duration ? { preference_duration: { type: 'choice', choice: 'durable', confidence: 1 } }
          : { withdraw: { type: 'noul', noul: 0.12 }, foreign: { type: 'noul', noul: 0.30 },
            statement_person: { type: 'choice', choice: 'speaker_only', confidence: 0.99 } }
        return { status: 'completed', provider: 'typesafe', model: 'fixture', trace_id: 's35-fixture', answers }
      })
      try {
        const owned = await freshPass(shippingQuote)
        const userRule = await new MemoryCommitService(db).commit({ ...owned, model: 'fixture', provider: 'fixture',
          arguments: { entries: [{ ref: 'r2', kind: 'preference', scope: 'user', dimension: 'communication', language: 'de',
            value: 'Nur nach Freigabe verschicken.', derivation: 'owner_statement', sources: [{ ref: 'u0', quote: shippingQuote }] }] } })
        expect(userRule.entries, JSON.stringify(userRule)).toMatchObject([{ action: 'stored', kind: 'rule', scope: 'user',
          wording: 'literal', value: shippingQuote }])
        const targetId = userRule.entries[0]!.unit_id!
        const userRef = await admin.selectFrom('object_ref').select('id').where('tenant_id', '=', fixture.tenantId)
          .where('object_type', '=', 'user').where('object_id', '=', fixture.userId).executeTakeFirstOrThrow()
        expect(await admin.selectFrom('atomic_unit').select(['subject_object_ref_id', 'primary_scope_object_ref_id', 'label_key'])
          .where('id', '=', targetId).executeTakeFirstOrThrow()).toEqual({ subject_object_ref_id: userRef.id,
          primary_scope_object_ref_id: userRef.id, label_key: 'chat.stable_constraint' })
        await owned.finish()
        const targetHead = await admin.selectFrom('atomic_unit_head').selectAll().where('current_unit_id', '=', targetId).executeTakeFirstOrThrow()

        const quoted = await freshPass(miraMessage)
        const result = await new MemoryCommitService(db).commit({ ...quoted, model: 'fixture', provider: 'fixture',
          memories: [{ ref: 'm1', unitId: targetId }],
          arguments: { entries: [{ ref: 'r3', kind: 'rule', scope: 'user', language: 'de', relation: 'same_as', target: 'm1',
            value: miraQuote, derivation: 'owner_statement', sources: [{ ref: 'u0', quote: miraQuote }] }] } })
        const start = miraMessage.indexOf(miraQuote)
        expect(result.entries, JSON.stringify(result)).toMatchObject([{ action: 'stored', kind: 'fact', scope: 'thread',
          value: miraQuote, target_unit_id: null, authority_class: 'source_explicit', limitations: [MEMORY_SOURCE_AUTHORSHIP_UNVERIFIED],
          sources: [{ id: quoted.sources[0]!.id, quote: miraQuote, source_start: start, source_end: start + miraQuote.length }] }])
        const unitId = result.entries[0]!.unit_id!
        const quotedThread = await admin.selectFrom('object_ref').select('id').where('tenant_id', '=', fixture.tenantId)
          .where('object_type', '=', 'chat_thread').where('object_id', '=', quoted.authority.source.threadId).executeTakeFirstOrThrow()
        expect(await admin.selectFrom('atomic_unit').select(['subject_object_ref_id', 'primary_scope_object_ref_id', 'label_key'])
          .where('id', '=', unitId).executeTakeFirstOrThrow()).toEqual({ subject_object_ref_id: quotedThread.id,
          primary_scope_object_ref_id: quotedThread.id, label_key: 'chat.source_fact' })
        expect(await admin.selectFrom('atomic_unit_assessment').select(['resolved_authority_class', 'confirmation_state', 'limitations_json'])
          .where('unit_id', '=', unitId).executeTakeFirstOrThrow()).toMatchObject({ resolved_authority_class: 'source_explicit',
          confirmation_state: 'unreviewed', limitations_json: { items: [MEMORY_SOURCE_AUTHORSHIP_UNVERIFIED] } })
        const evidence = await admin.selectFrom('atomic_unit_evidence').select('locator_json').where('unit_id', '=', unitId).executeTakeFirstOrThrow()
        expect(evidence.locator_json).toMatchObject({ type: 'text_span', start_offset: start, end_offset: start + miraQuote.length })
        expect(await admin.selectFrom('atomic_unit_head').selectAll().where('id', '=', targetHead.id).executeTakeFirstOrThrow()).toEqual(targetHead)
        expect(await admin.selectFrom('atomic_unit_evidence').select('id').where('unit_id', '=', targetId).execute()).toHaveLength(1)
        await quoted.finish()
      } finally {
        native.mockRestore()
      }
      async function factPass(statement:string,relation:'new'|'same_as'|'updates'|'contradicts',target?:string) {
        const pass=await freshPass(statement)
        const result=await new MemoryCommitService(db).commit({...pass,provider:'fixture',model:'fixture',
          memories:target?[{ref:'m1',unitId:target,value:'Mein TEST-Arbeitsort ist Graz.'}]:[],
          arguments:{entries:[{ref:'f1',kind:'fact',value:statement,language:'de',derivation:'owner_statement',sources:[{ref:'u0',quote:statement}],
            relation,...(target?{target:'m1'}:{})}]}})
        await pass.finish()
        return result
      }
      const first=await factPass('Mein TEST-Arbeitsort ist Graz.','new')
      expect(first.entries,JSON.stringify(first)).toMatchObject([{action:'stored',outcome:'executed'}])
      const firstId=first.entries[0]!.unit_id!
      const same=await factPass('Ich arbeite in Graz (TEST).','same_as',firstId)
      expect(same.entries,JSON.stringify(same)).toMatchObject([{action:'unchanged',outcome:'executed',unit_id:firstId}])
      expect(await admin.selectFrom('atomic_unit_evidence').select('id').where('unit_id','=',firstId).execute()).toHaveLength(2)
      const updated=await factPass('Mein TEST-Arbeitsort ist jetzt Linz.','updates',firstId)
      expect(updated.entries,JSON.stringify(updated)).toMatchObject([{action:'updated',outcome:'executed'}])
      const updatedId=updated.entries[0]!.unit_id!
      expect(await admin.selectFrom('atomic_unit_transition').select('superseding_unit_id').where('unit_id','=',firstId)
        .where('transition_type','=','user_correct').executeTakeFirst()).toMatchObject({superseding_unit_id:updatedId})
      const conflict=await factPass('Mein TEST-Arbeitsort ist Graz.','contradicts',updatedId)
      expect(conflict.entries,JSON.stringify(conflict)).toMatchObject([{action:'stored',outcome:'executed',activated:false},{kind:'open_question',action:'stored'}])
      expect(await admin.selectFrom('atomic_unit_head').select('id').where('tenant_id','=',fixture.tenantId)
        .where('exposure_state','=','contested').execute()).toHaveLength(1)
      const companyId=randomUUID(),sameNameId=randomUUID(),companyRefId=randomUUID()
      await sql`INSERT INTO company(id,tenant_id,name) VALUES(${companyId}::uuid,${fixture.tenantId}::uuid,'TEST Zwillingsfirma'),
        (${sameNameId}::uuid,${fixture.tenantId}::uuid,'TEST Zwillingsfirma')`.execute(admin)
      await admin.insertInto('object_ref').values({id:companyRefId,tenant_id:fixture.tenantId,object_type:'company',object_id:companyId,
        source_kind:'user_created',source_hash:'c'.repeat(64),source_version:1,visibility_scope:'tenant',owner_user_id:fixture.userId,creator_user_id:fixture.userId,no_ai_usage:false} as never).execute()
      const companyPass=await freshPass('Die TEST Zwillingsfirma verwendet Amber.')
      const companyFact=await new MemoryCommitService(db).commit({...companyPass,provider:'fixture',model:'fixture',
        objects:[{ref:'o1',id:companyId,type:'company',name:'TEST Zwillingsfirma'}],arguments:{entries:[{ref:'co1',kind:'fact',
          subject:{type:'company',ref:'o1'},value:'Die TEST Zwillingsfirma verwendet Amber.',language:'de',derivation:'owner_statement',
          sources:[{ref:'u0',quote:'Die TEST Zwillingsfirma verwendet Amber.'}]}]}})
      expect(companyFact.entries,JSON.stringify(companyFact)).toMatchObject([{action:'stored',outcome:'executed'}])
      expect(await admin.selectFrom('atomic_unit').select('subject_object_ref_id').where('id','=',companyFact.entries[0]!.unit_id!).executeTakeFirstOrThrow())
        .toEqual({subject_object_ref_id:companyRefId})
      await companyPass.finish()


    })
  })

  it('W1 AU7 new revision preserves own chat-statement eligibility', async () => {
    await sql`INSERT INTO user_roles(tenant_id,user_id,role) VALUES(${fixture.tenantId}::uuid,${fixture.userId}::uuid,'admin')`.execute(admin)
    for (const profile of ['current', 'timeline'] as const) {
      await sql`INSERT INTO tool_broker_capability_rollout_decision
        (tenant_id,capability_id,capability_version,idempotency_key,to_stage,decision,reason,evidence_json,decision_hash)
        SELECT tenant_id,${getAtomicContextProfileContract(profile).rolloutCapabilityId},'1.0.0',${randomUUID()},
          'default','applied','W1 own-chat compatibility read fixture',evidence_json,${'c'.repeat(64)}
        FROM tool_broker_capability_rollout_decision WHERE tenant_id=${fixture.tenantId}::uuid
          AND capability_id=${CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID} LIMIT 1`.execute(admin)
    }
    const text = 'Die Testfirma hat 25 Mitarbeiter.'
    await makeTurnRunning(text, new Date())
    await runWithDatabaseTenantContext({ tenantId: fixture.tenantId, userId: fixture.userId }, async () => {
      const result = await new GovernedChatAtomicUnitMaterializer(db).materializeExplicitStatement({
        tenantId: fixture.tenantId, requestedByUserId: fixture.userId, threadId: fixture.threadId,
        turnId: fixture.turnId, runId: fixture.runId, userMessageId: fixture.userMessageId,
        proposal: { assertionId: 'own-chat', category: 'source_fact', labelKey: 'chat.source_fact',
          summary: text, sourceQuote: text, sourceStart: 0, sourceEnd: text.length },
        classifier: { provider: 'fixture', model: 'fixture', promptVersion: 'w1' },
      })
      expect(result).toMatchObject({ status: 'activated' })
      await expect(db.transaction().execute(trx => assertOwnChatOrRunFact(trx, {
        tenantId: fixture.tenantId, actorUserId: fixture.userId, targetId: result.unitId,
      } as AtomicUnitGovernedActionInput))).resolves.toBeUndefined()
    })
  })

  it('canonically admits a new processing generation while retaining previous failed work', async () => {
    fixture = await admin.transaction().execute((trx) => seedTurn(trx, fixture))
    const previousRevision = '5'.repeat(64)
    expect(CHAT_ATOMIC_UNIT_PROCESSING_REVISION).not.toBe(previousRevision)
    await registerAndEnsureCurrentSource(COMPLETED_AT, previousRevision)
    const previousJobId = jobId
    const previousLease = await lease()
    await new PreparedWorkLedgerService(admin).fail({
      ...previousLease,
      error: {
        code: 'CHAT_SOURCE_INCOMPLETE',
        source_complete: false,
        reason: 'CHAT_ATOMIC_UNIT_RECONCILIATION:CANDIDATE_EXPIRED',
      },
    })
    const before = await admin
      .selectFrom('prepared_job')
      .selectAll()
      .where('id', '=', previousJobId)
      .executeTakeFirstOrThrow()
    await registerAndEnsureCurrentSource(COMPLETED_AT)
    expect(jobId).not.toBe(previousJobId)
    const currentLease = await lease()
    const pipeline = new PreparedAtomicUnitChatMaterializationPipelineService(db, {
      extractor: { extract: vi.fn().mockResolvedValue(result('Ship the feature.')) },
    })
    expect(await inTenant(() => pipeline.executeClaimed(currentLease))).toMatchObject({
      completed: true,
      metrics: { source_complete: true, activated: 1 },
    })
    const previous = await admin
      .selectFrom('prepared_job')
      .selectAll()
      .where('id', '=', previousJobId)
      .executeTakeFirstOrThrow()
    expect(previous.processing_revision).toBe(previousRevision)
    expect(previous.error_json).toEqual(before.error_json)
    expect(previous.status).toBe(before.status)
    expect(previous.metrics_json.source_complete).not.toBe(true)
  })

  it('recovers every source-supported fact through stored units and both canonical reads', async () => {
    const longFact = `Zephyr means ${'a reusable orbit plan '.repeat(48).trim()}.`
    const goal = 'I will ship the feature.'
    const sourceText = `${longFact} ${goal}`
    const expected = [longFact, goal]
    await admin
      .updateTable('chat_messages')
      .set({ content: sourceText })
      .where('id', '=', fixture.userMessageId)
      .execute()
    await registerAndEnsureCurrentSource(new Date(Date.now() + 5_000))
    const extractor = {
      extract: vi.fn(async (input: ChatAtomicUnitSemanticExtractionInput) => ({
        provider: 'deterministic-fixture',
        model: 'fixture',
        promptVersion: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROMPT_VERSION,
        sourceQuote: input.userMessage,
        sourceAttribution: 'user_explicit' as const,
        proposals: preparedAtomicUnitChatMaterializationInternals.compileModelProposals(
          [
            {
              category: 'terminology',
              source_act: 'assertion' as const,
              label_key: 'chat.terminology',
              summary: longFact,
              source_quote: longFact,
            },
            { category: 'goal', source_act: 'assertion' as const, label_key: 'chat.current_goal', summary: goal, source_quote: goal },
          ],
          {
            sourceMessageId: fixture.userMessageId,
            provider: 'deterministic-fixture',
            model: 'fixture',
          }
        ),
      })),
    }
    const currentLease = await lease()
    const final = await inTenant(() =>
      new PreparedAtomicUnitChatMaterializationPipelineService(db, { extractor }).executeClaimed(
        currentLease
      )
    )
    expect(final).toMatchObject({
      completed: true,
      metrics: { source_complete: true, activated: 2 },
    })
    expect(extractor.extract).toHaveBeenCalledOnce()
    expect(extractor.extract.mock.calls[0][0].userMessage).toBe(sourceText)

    const stored = await admin
      .selectFrom('atomic_unit')
      .select(['id', 'value_json', 'label_key'])
      .where('tenant_id', '=', fixture.tenantId)
      .execute()
    expect(stored.map((unit) => (unit.value_json as { value: string }).value).sort()).toEqual(
      [...expected].sort()
    )
    expect(stored.map((unit) => unit.label_key).sort()).toEqual([
      'chat.current_goal',
      'chat.terminology',
    ])
    const source = await admin
      .selectFrom('object_ref')
      .select(['source_hash', 'source_version'])
      .where('id', '=', fixture.sourceId)
      .executeTakeFirstOrThrow()

    const context = createAtomicContextService(db)
    const userPages = await inTenant(async () => {
      const pages = []
      let after: string | undefined
      do {
        const page = await context.readV2({
          tenant_id: fixture.tenantId,
          user_id: fixture.userId,
          object_ref_id: fixture.threadRefId,
          profile: 'current',
          limit: 1,
          ...(after ? { after } : {}),
        })
        expect(page).toBeDefined()
        pages.push(page!)
        after = page!.continuation_ref ?? undefined
      } while (after)
      return pages
    })
    const userAssertions = userPages.flatMap((page) =>
      page.current.units.map((unit) => unit.assertion)
    )
    expect(userPages.length).toBeGreaterThan(1)
    expect(userPages[0].continuation_ref).toBeTruthy()
    expect(userPages.at(-1)?.continuation_ref).toBeNull()
    expect(userPages[0].coverage.status).toBe('partial')
    // The selected thread's tenant-wide source coverage is still explicitly partial in this
    // isolated fixture, even after its two known assertions are fully traversed.
    expect(userPages.at(-1)?.coverage.status).toBe('partial')
    expect(userAssertions.map((unit) => unit.unit_id).sort()).toEqual(
      stored.map((unit) => unit.id).sort()
    )
    expect(new Set(userAssertions.map((unit) => unit.unit_id)).size).toBe(expected.length)
    expect(userAssertions.map((unit) => (unit.value as { value: string }).value).sort()).toEqual(
      [...expected].sort()
    )
    expect(
      userAssertions.every((unit) =>
        unit.lineage.sources.some(
          (lineage) =>
            lineage.object_ref_id === fixture.sourceId &&
            lineage.source_hash === source.source_hash &&
            lineage.source_version === String(source.source_version)
        )
      )
    ).toBe(true)

    const request = semanticRequest()
    const facade = new AtomicUnitSemanticResolutionFacade(
      createAtomicContextService(db),
      undefined,
      async () => 'isolated-au7-cursor-signing-secret-for-integration-tests'
    )
    const agentPages = await inTenant(async () => {
      const pages = []
      let continuation: string | undefined
      do {
        const page = await facade.resolve({
          ...request,
          ...(continuation ? { continuations: { current: continuation } } : {}),
        })
        pages.push(page.result)
        continuation = page.result.continuations.current
      } while (continuation)
      return pages
    })
    const agentClaims = agentPages.flatMap((page) => page.semantic_claims)
    expect(agentPages).toHaveLength(expected.length)
    expect(agentPages[0].coverage.current.status).toBe('partial')
    expect(agentPages[0].continuations.current).toBeTruthy()
    expect(agentPages.at(-1)?.coverage.current.status).toBe('partial')
    expect(agentPages.at(-1)?.continuations.current).toBeUndefined()
    expect(agentClaims.map((claim) => claim.unit_ref).sort()).toEqual(
      stored.map((unit) => unit.id).sort()
    )
    expect(new Set(agentClaims.map((claim) => claim.unit_ref)).size).toBe(expected.length)
    expect(
      agentClaims.every((claim) =>
        claim.source_refs.some(
          (ref) =>
            ref.object_ref === fixture.sourceId &&
            ref.source_hash === source.source_hash &&
            ref.version === String(source.source_version)
        )
      )
    ).toBe(true)
    expect(agentClaims.map((claim) => claim.rendered_content).sort()).toEqual(
      userAssertions
        .map((unit) =>
          JSON.stringify({
            label_key: unit.label_key,
            value: unit.value,
            qualifiers: unit.qualifiers,
          })
        )
        .sort()
    )
    expect(agentClaims).toHaveLength(expected.length)
    expect(agentClaims.some((claim) => claim.rendered_content.includes(longFact))).toBe(true)
  })

  it('persists a full generic source literal as a headless event and renders its exact cited quote', async () => {
    const quote = `The complete source statement is ${'literal detail '.repeat(640)}end.`
    const goal = 'I will ship the feature.'
    expect(quote.length).toBeGreaterThan(8_192)
    const sourceText = `${quote} ${goal}`
    await admin
      .updateTable('chat_messages')
      .set({ content: sourceText })
      .where('id', '=', fixture.userMessageId)
      .execute()
    // A scripted older-contract result, not a measurement from the archived v6 runtime.
    const previousRevision = '5'.repeat(64)
    await registerAndEnsureCurrentSource(new Date(Date.now() + 5_000), previousRevision)
    const previousJobId = jobId
    const sourceBefore = await admin
      .selectFrom('object_ref')
      .select(['id', 'source_hash', 'source_version'])
      .where('id', '=', fixture.sourceId)
      .executeTakeFirstOrThrow()
    const previousLease = await lease()
    await expect(
      inTenant(() =>
        new PreparedAtomicUnitChatMaterializationPipelineService(db, {
          extractor: {
            extract: vi.fn(async (input: ChatAtomicUnitSemanticExtractionInput) => ({
              provider: 'deterministic-fixture',
              model: 'fixture',
              promptVersion: 'chat-atomic-unit-materialization-v6',
              sourceQuote: input.userMessage,
              sourceAttribution: 'user_explicit' as const,
              proposals: [],
              unsupportedReasons: ['CHAT_ATOMIC_UNIT_UNSUPPORTED_STATEMENT'],
            })),
          },
        }).executeClaimed(previousLease)
      )
    ).rejects.toThrow('CHAT_ATOMIC_UNIT_SOURCE_INCOMPLETE')
    const previousJob = await admin
      .selectFrom('prepared_job')
      .select(['status', 'error_json', 'metrics_json'])
      .where('id', '=', previousJobId)
      .executeTakeFirstOrThrow()
    expect(previousJob.status).toBe('permanent_error')
    expect(previousJob.error_json).toMatchObject({ code: 'CHAT_ATOMIC_UNIT_SOURCE_INCOMPLETE' })
    expect(previousJob.metrics_json.source_complete).not.toBe(true)
    expect(
      (
        await inTenant(() =>
          createAtomicContextService(db).readV2({
            tenant_id: fixture.tenantId,
            user_id: fixture.userId,
            object_ref_id: fixture.sourceId,
            profile: 'current',
            limit: 100,
          })
        )
      )?.status
    ).toBe('partial')
    await registerAndEnsureCurrentSource(new Date(Date.now() + 5_000))
    expect(jobId).not.toBe(previousJobId)
    expect(
      await admin
        .selectFrom('object_ref')
        .select(['id', 'source_hash', 'source_version'])
        .where('id', '=', fixture.sourceId)
        .executeTakeFirstOrThrow()
    ).toEqual(sourceBefore)
    const extractor = {
      extract: vi.fn(async (input: ChatAtomicUnitSemanticExtractionInput) => ({
        provider: 'deterministic-fixture',
        model: 'fixture',
        promptVersion: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROMPT_VERSION,
        sourceQuote: input.userMessage,
        sourceAttribution: 'user_explicit' as const,
        proposals: preparedAtomicUnitChatMaterializationInternals.compileModelProposals(
          [
            {
              assertion_id: 'a1',
              category: 'source_fact',
              source_act: 'assertion' as const,
              label_key: 'chat.source_fact',
              summary: 'The user stated complete literal detail.',
              source_quote: quote,
              source_start: 0,
              source_end: quote.length,
            },
            {
              assertion_id: 'a2',
              category: 'goal',
              source_act: 'assertion' as const,
              label_key: 'chat.current_goal',
              summary: goal,
              source_quote: goal,
              source_start: quote.length + 1,
              source_end: sourceText.length,
            },
          ],
          {
            sourceMessageId: fixture.userMessageId,
            provider: 'deterministic-fixture',
            model: 'fixture',
          }
        ),
      })),
    }
    const currentLease = await lease()
    const final = await inTenant(() =>
      new PreparedAtomicUnitChatMaterializationPipelineService(db, { extractor }).executeClaimed(
        currentLease
      )
    )
    expect(final).toMatchObject({
      completed: true,
      metrics: { source_complete: true, activated: 2, unsupported: 0 },
    })
    const stored = await admin
      .selectFrom('atomic_unit')
      .select(['id', 'label_key', 'value_json'])
      .where('tenant_id', '=', fixture.tenantId)
      .execute()
    const literal = stored.find((unit) => unit.label_key === 'chat.source_fact')!
    expect(literal.value_json).toEqual({
      type: 'structured',
      schema_id: 'source_literal.v1',
      fields: { quote },
    })
    expect(stored.some((unit) => unit.label_key === 'chat.current_goal')).toBe(true)
    const heads = await admin
      .selectFrom('atomic_unit_head')
      .select(['label_key', 'current_unit_id'])
      .where('tenant_id', '=', fixture.tenantId)
      .execute()
    expect(heads.filter((head) => head.label_key === 'chat.source_fact')).toEqual([])
    expect(heads.filter((head) => head.current_unit_id === literal.id)).toEqual([])
    expect(heads.some((head) => head.label_key === 'chat.current_goal')).toBe(true)
    const policy = await sql<{ inherited_policy_json: Record<string, unknown> }>`
      SELECT inherited_policy_json FROM public.atomic_unit_candidate
      WHERE tenant_id = ${fixture.tenantId}::uuid AND label_key = 'chat.source_fact'
    `.execute(admin)
    expect(policy.rows[0]?.inherited_policy_json).toMatchObject({
      source_span: { start: 0, end: quote.length },
      source_quote_hash: createHash('sha256').update(quote).digest('hex'),
      processing_revision: CHAT_ATOMIC_UNIT_PROCESSING_REVISION,
    })
    const context = createAtomicContextService(db)
    const current = await inTenant(() =>
      context.readV2({
        tenant_id: fixture.tenantId,
        user_id: fixture.userId,
        object_ref_id: fixture.threadRefId,
        profile: 'current',
        limit: 100,
      })
    )
    const timeline = await inTenant(() =>
      context.readV2({
        tenant_id: fixture.tenantId,
        user_id: fixture.userId,
        object_ref_id: fixture.threadRefId,
        profile: 'timeline',
        limit: 100,
      })
    )
    expect(current?.current.units.map((unit) => unit.assertion.label_key)).toEqual([
      'chat.current_goal',
    ])
    expect(timeline?.events.map((event) => event.assertion.label_key)).toEqual(['chat.source_fact'])
    await expect(
      runWithDatabaseTenantContext(
        {
          tenantId: randomUUID(),
          userId: fixture.userId,
          tenantRole: 'owner',
          isPlatformAdmin: false,
        },
        () =>
          context.readV2({
            tenant_id: fixture.tenantId,
            user_id: fixture.userId,
            object_ref_id: fixture.threadRefId,
            profile: 'timeline',
            limit: 100,
          })
      )
    ).rejects.toMatchObject({ code: 'ATOMIC_UNIT_IDEMPOTENCY_CONFLICT' })
    const event = timeline!.events[0]!
    expect(event.assertion.value).toEqual(literal.value_json)
    expect(event.assertion.lineage.sources).toEqual(
      expect.arrayContaining([expect.objectContaining({ object_ref_id: fixture.sourceId })])
    )
    const wikiInput = await inTenant(() =>
      buildObjectWikiInput(
        new KyselyObjectWikiSourceCitationResolver(db as never),
        {
          tenantId: fixture.tenantId,
          userId: fixture.userId,
          objectType: 'contact',
          objectId: fixture.userId,
          language: 'en',
        },
        {
          object_type: 'contact',
          object_id: fixture.userId,
          object_ref_id: fixture.threadRefId,
          display_name: 'Fixture',
        },
        contactWikiProjection,
        {
          units: [
            {
              assertion: event.assertion,
              head: null,
              contested: false,
              contradiction_group_id: null,
            },
          ],
          omitted: [],
          limitations: [],
          participation: null,
        }
      )
    )
    const wiki = renderObjectWikiContent({
      input: wikiInput,
      validation: {
        status: 'accepted',
        summary: null,
        items: [
          { section: 'current', statement: 'A shortened paraphrase.', unit_ids: [literal.id] },
        ],
        dropped: {},
      },
      vocabulary: contactWikiProjection,
      now: new Date(),
      fingerprint: 'f'.repeat(64),
      generation: { state: 'current', reason: null, model: null, prompt_version: null },
    })
    const item = wiki.sections.find((section) => section.key === 'current')!.items[0]!
    expect(item.statement).toContain(quote)
    expect(item.unit_heads).toEqual([])
    expect(item.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          object_type: 'chat_message',
          source_ref: `chat_message:${fixture.userMessageId}`,
        }),
      ])
    )
  })

  it('atomically persists later supported spans while the source remains incomplete', async () => {
    const text = `${'The earlier statement needs a supported label. '.repeat(18)}I will ship the feature.`
    await admin
      .updateTable('chat_messages')
      .set({ content: text })
      .where('id', '=', fixture.userMessageId)
      .execute()
    await registerAndEnsureCurrentSource(new Date(Date.now() + 5_000))

    const extractor = {
      extract: vi.fn(async (input: ChatAtomicUnitSemanticExtractionInput) => {
        if (input.userMessage.length > 250)
          throw new Error('CHAT_ATOMIC_UNIT_MODEL_INPUT_TOO_LARGE')
        if (input.sourceWindow?.primaryStart === 0) {
          return {
            ...result('Unresolved earlier statement.'),
            sourceQuote: input.userMessage,
            proposals: [],
            unsupportedReasons: ['CHAT_ATOMIC_UNIT_UNSUPPORTED_STATEMENT'],
          }
        }
        if (input.userMessage.includes('I will ship the feature.'))
          return result('I will ship the feature.')
        return {
          ...result('No assertion in this span.'),
          sourceQuote: input.userMessage,
          proposals: [],
        }
      }),
    }
    const pipeline = new PreparedAtomicUnitChatMaterializationPipelineService(db, { extractor })
    let final: PreparedAtomicUnitChatMaterializationExecutionResult | undefined
    for (let span = 0; span < 40; span++) {
      const currentLease = await lease()
      final = await inTenant(() => pipeline.executeClaimed(currentLease))
      if (final.metrics.status === 'incomplete') break
    }
    if (!final) throw new Error('CHAT_ATOMIC_UNIT_SOURCE_SPAN_LIMIT_NOT_REACHED')

    expect(final).toMatchObject({
      completed: false,
      metrics: {
        status: 'incomplete',
        source_complete: false,
        processed: 1,
        activated: 1,
        unsupported: 1,
        remaining_source_span_count: 0,
        chat_continuation: {
          pending_spans: [],
          unsupported: 1,
        },
      },
    })
    expect(await count(admin, 'atomic_unit_candidate')).toBe(1)
    expect(await count(admin, 'atomic_unit')).toBe(1)
    const job = await admin
      .selectFrom('prepared_job')
      .select(['status', 'error_json', 'metrics_json'])
      .where('id', '=', jobId)
      .executeTakeFirstOrThrow()
    expect(job.status).toBe('permanent_error')
    expect(job.error_json).toMatchObject({
      code: 'CHAT_ATOMIC_UNIT_SOURCE_INCOMPLETE',
      source_complete: false,
    })
    expect(job.metrics_json).toMatchObject({
      status: 'incomplete',
      source_complete: false,
      unsupported: 1,
      activated: 1,
      remaining_source_span_count: 0,
      chat_continuation: { pending_spans: [], unsupported: 1 },
    })
    const source = await admin
      .selectFrom('object_ref')
      .select(['source_hash', 'source_version'])
      .where('id', '=', fixture.sourceId)
      .executeTakeFirstOrThrow()
    expect(job.metrics_json).toMatchObject({
      source_hash: source.source_hash,
      source_version: Number(source.source_version),
      processing_revision: CHAT_ATOMIC_UNIT_PROCESSING_REVISION,
    })
    const partialRead = await inTenant(() =>
      createAtomicContextService(db).readV2({
        tenant_id: fixture.tenantId,
        user_id: fixture.userId,
        object_ref_id: fixture.threadRefId,
        profile: 'current',
        limit: 100,
      })
    )
    expect(partialRead?.status).toBe('partial')
    expect(partialRead?.current.units).toHaveLength(1)
    const sourceRead = await inTenant(() =>
      createAtomicContextService(db).readV2({
        tenant_id: fixture.tenantId,
        user_id: fixture.userId,
        object_ref_id: fixture.sourceId,
        profile: 'current',
        limit: 100,
      })
    )
    expect(sourceRead?.status).toBe('partial')
    expect(sourceRead?.coverage.limitations).toContain('SOURCE_COVERAGE_UNKNOWN')
    const agentRead = await inTenant(() =>
      new AtomicUnitSemanticResolutionFacade(
        createAtomicContextService(db),
        undefined,
        async () => 'isolated-au7-cursor-signing-secret-for-integration-tests'
      ).resolve(semanticRequest())
    )
    expect(agentRead.result.status).toBe('partial')
    expect(agentRead.result.coverage.current.status).toBe('partial')
    expect(agentRead.result.semantic_claims).toHaveLength(1)
    expect(
      await new ChatAtomicUnitSourceDiscoveryAdapter(admin).readCandidates({
        tenantId: fixture.tenantId,
        scanFloorAt: null,
        cursorAt: null,
        cursorSourceId: null,
        limit: 2,
      })
    ).toEqual([])
    expect(extractor.extract.mock.calls.length).toBeGreaterThan(2)
    const continuation = final.metrics.chat_continuation as {
      completed_spans: { start: number; end: number }[]
      pending_spans: { start: number; end: number }[]
    }
    const spans = [...continuation.completed_spans, ...continuation.pending_spans].sort(
      (left, right) => left.start - right.start
    )
    expect(spans[0].start).toBe(0)
    expect(spans.at(-1)?.end).toBe(text.length)
    for (let index = 1; index < spans.length; index++)
      expect(spans[index].start).toBe(spans[index - 1].end)
  })

  it.each(['historical source', 'later context toggle'] as const)(
    'materializes a %s with a current candidate lifetime and historical semantic observations',
    async (pole) => {
      const completedAt = new Date(Date.now() - 45 * 86_400_000)
      const statedAt = new Date(completedAt.getTime() - 1_000)
      const observedAt = pole === 'later context toggle' ? new Date(Date.now() - 60_000) : statedAt
      await admin.transaction().execute(async (trx) => {
        await trx
          .updateTable('chat_turn')
          .set({ completed_at: completedAt })
          .where('id', '=', fixture.turnId)
          .execute()
        await trx
          .updateTable('agent_session_run')
          .set({ finished_at: completedAt })
          .where('id', '=', fixture.runId)
          .execute()
        await trx
          .updateTable('chat_messages')
          .set({ created_at: completedAt })
          .where('id', '=', fixture.finalMessageId)
          .execute()
        await trx
          .updateTable('chat_messages')
          .set({
            created_at: statedAt,
            ai_context_toggled_at: pole === 'later context toggle' ? observedAt : null,
          })
          .where('id', '=', fixture.userMessageId)
          .execute()
      })
      await registerAndEnsureCurrentSource(observedAt)
      const materialize = vi.spyOn(GovernedChatAtomicUnitMaterializer.prototype, 'materialize')
      const startedAt = new Date()
      const pipeline = new PreparedAtomicUnitChatMaterializationPipelineService(db, {
        extractor: { extract: vi.fn().mockResolvedValue(result('Ship the feature.')) },
      })
      const currentLease = await lease()
      const final = await inTenant(() => pipeline.executeClaimed(currentLease))
      const endedAt = new Date()
      expect(final).toMatchObject({
        completed: true,
        metrics: { source_complete: true, activated: 1 },
      })
      const rows = await sql<{
        created_at: Date
        sealed_at: Date
        expires_at: Date
        observed_at: Date
        inherited_policy_json: Record<string, unknown>
      }>`
        SELECT created_at, sealed_at, expires_at, observed_at, inherited_policy_json FROM public.atomic_unit_candidate
        WHERE tenant_id = ${fixture.tenantId}::uuid
      `.execute(admin)
      expect(rows.rows).toHaveLength(1)
      const candidate = rows.rows[0]
      expect(candidate.created_at.getTime()).toBeGreaterThanOrEqual(startedAt.getTime())
      expect(candidate.created_at.getTime()).toBeLessThanOrEqual(endedAt.getTime())
      expect(candidate.created_at.getTime()).toBeLessThanOrEqual(candidate.sealed_at.getTime())
      expect(candidate.expires_at.getTime() - candidate.created_at.getTime()).toBe(30 * 86_400_000)
      expect(candidate.observed_at).toEqual(statedAt)
      expect(candidate.inherited_policy_json.origin_fence).toMatchObject({
        ownershipEpoch: completedAt.getTime(),
      })
      const source = await admin
        .selectFrom('object_ref')
        .select('updated_at')
        .where('id', '=', fixture.sourceId)
        .executeTakeFirstOrThrow()
      expect(source.updated_at).toEqual(observedAt)

      // A direct canonical materializer replay rebuilds the source/meaning/fences and reaches the
      // same Store immutable comparison; wall-clock passage must not renew the producer lifetime.
      const captured = materialize.mock.calls[0][0]
      const replay = await inTenant(() =>
        db
          .transaction()
          .setIsolationLevel('serializable')
          .execute((trx) => new GovernedChatAtomicUnitMaterializer(trx).materialize(captured))
      )
      expect(replay.status).toBe('activated')
      expect(await count(admin, 'atomic_unit_candidate')).toBe(1)
      expect(await count(admin, 'atomic_unit_materialization_operation')).toBe(1)
      const after = await sql<{
        created_at: Date
        expires_at: Date
      }>`SELECT created_at, expires_at FROM public.atomic_unit_candidate WHERE tenant_id=${fixture.tenantId}::uuid`.execute(
        admin
      )
      expect(after.rows[0]).toEqual({
        created_at: candidate.created_at,
        expires_at: candidate.expires_at,
      })
    }
  )

  it('rolls back actual candidate, unit, operation, outbox and checkpoint then accepts a different model paraphrase once', async () => {
    const observedTables = [
      'atomic_unit_candidate',
      'atomic_unit',
      'atomic_unit_materialization_operation',
      'atomic_unit_outbox',
    ]
    const complete = PreparedWorkLedgerService.prototype.complete
    vi.spyOn(PreparedWorkLedgerService.prototype, 'complete').mockImplementationOnce(
      async function (this: PreparedWorkLedgerService, _input) {
        const trx = (this as unknown as { db: Kysely<Database> }).db
        expect(trx.isTransaction).toBe(true)
        for (const table of observedTables) expect(await count(trx, table)).toBe(1)
        const job = await trx
          .selectFrom('prepared_job')
          .select('metrics_json')
          .where('id', '=', jobId)
          .executeTakeFirstOrThrow()
        expect(job.metrics_json).toMatchObject({ source_complete: true, status: 'materialized' })
        throw new Error('injected checkpoint failure after governed intake and reconciliation')
      }
    )
    const extractor = {
      extract: vi
        .fn()
        .mockResolvedValueOnce(result('Ship the feature.'))
        .mockResolvedValueOnce(result('Deliver the feature.')),
    }
    const pipeline = new PreparedAtomicUnitChatMaterializationPipelineService(db, { extractor })
    const firstLease = await lease()
    await expect(inTenant(() => pipeline.executeClaimed(firstLease))).rejects.toThrow(
      'injected checkpoint failure'
    )
    for (const table of observedTables) expect(await count(admin, table)).toBe(0)
    expect(
      (
        await admin
          .selectFrom('prepared_job')
          .select('metrics_json')
          .where('id', '=', jobId)
          .executeTakeFirstOrThrow()
      ).metrics_json.source_complete
    ).not.toBe(true)
    vi.mocked(PreparedWorkLedgerService.prototype.complete).mockImplementation(complete)
    const retryLease = await lease()
    expect(retryLease.leaseGeneration).toBeGreaterThan(firstLease.leaseGeneration)
    const final = await inTenant(() => pipeline.executeClaimed(retryLease))
    expect(final).toMatchObject({
      completed: true,
      metrics: { source_complete: true, activated: 1 },
    })
    for (const table of observedTables) expect(await count(admin, table)).toBe(1)
    expect(extractor.extract).toHaveBeenCalledTimes(2)
    const unit = await sql<{
      value_json: unknown
    }>`SELECT value_json FROM public.atomic_unit WHERE tenant_id = ${fixture.tenantId}::uuid`.execute(
      admin
    )
    expect(unit.rows[0].value_json).toMatchObject({ type: 'string', value: 'Deliver the feature.' })
  })

  it.each(['source', 'context', 'revoked'] as const)(
    'rejects %s mutation during provider work before any AU intake',
    async (pole) => {
      const contextId = randomUUID()
      await sql`INSERT INTO public.chat_messages(id,thread_id,role,content,created_at) VALUES(${contextId}::uuid,${fixture.threadId}::uuid,'user','Earlier context.',${new Date('2026-09-09T09:00:00Z')})`.execute(
        admin
      )
      const extractor = {
        extract: vi.fn().mockImplementation(async () => {
          if (pole === 'source')
            await admin
              .updateTable('object_ref')
              .set({ source_hash: 'e'.repeat(64) })
              .where('id', '=', fixture.sourceId)
              .execute()
          if (pole === 'revoked')
            await admin
              .updateTable('object_ref')
              .set({ no_ai_usage: true })
              .where('id', '=', fixture.sourceId)
              .execute()
          if (pole === 'context')
            await admin
              .updateTable('chat_messages')
              .set({ content: 'Edited earlier context.' })
              .where('id', '=', contextId)
              .execute()
          return result('Ship the feature.')
        }),
      }
      const pipeline = new PreparedAtomicUnitChatMaterializationPipelineService(db, { extractor })
      await expect(inTenant(async () => pipeline.executeClaimed(await lease()))).rejects.toThrow(
        'CHAT_ATOMIC_UNIT_SOURCE_FENCE_INVALID'
      )
      expect(await count(admin, 'atomic_unit_candidate')).toBe(0)
      expect(await count(admin, 'atomic_unit')).toBe(0)
    }
  )
  it.each(['source', 'context', 'revoked'] as const)(
    'blocks %s changes between source continuation leases',
    async (pole) => {
      const contextId = randomUUID()
      await sql`INSERT INTO public.chat_messages(id,thread_id,role,content,created_at)
      VALUES(${contextId}::uuid,${fixture.threadId}::uuid,'user','Earlier context.',${new Date('2026-09-09T09:00:00Z')})`.execute(
        admin
      )
      const extractor = {
        extract: vi.fn().mockRejectedValue(new Error('CHAT_ATOMIC_UNIT_MODEL_INPUT_TOO_LARGE')),
      }
      const pipeline = new PreparedAtomicUnitChatMaterializationPipelineService(db, { extractor })
      expect((await inTenant(async () => pipeline.executeClaimed(await lease()))).completed).toBe(
        false
      )
      if (pole === 'source')
        await admin
          .updateTable('object_ref')
          .set({ source_hash: 'e'.repeat(64) })
          .where('id', '=', fixture.sourceId)
          .execute()
      if (pole === 'revoked')
        await admin
          .updateTable('object_ref')
          .set({ no_ai_usage: true })
          .where('id', '=', fixture.sourceId)
          .execute()
      if (pole === 'context') {
        await admin
          .updateTable('chat_messages')
          .set({ content: 'Changed context between parts.' })
          .where('id', '=', contextId)
          .execute()
        await expect(inTenant(async () => pipeline.executeClaimed(await lease()))).rejects.toThrow(
          'CHAT_ATOMIC_UNIT_CHECKPOINT_STALE_RESTART_REQUIRED'
        )
        const job = await admin
          .selectFrom('prepared_job')
          .select('error_json')
          .where('id', '=', jobId)
          .executeTakeFirstOrThrow()
        expect(job.error_json).toMatchObject({ restart_required: true, source_complete: false })
        const snapshots = job.error_json!.snapshots as {
          previous: { source_digest: string }
          current: { source_digest: string }
        }
        expect(snapshots.previous.source_digest).not.toBe(snapshots.current.source_digest)
      } else {
        const next = await new PreparedWorkLedgerService(admin).claim({
          tenantId: fixture.tenantId,
          preparedJobId: jobId,
          workerId: 'chat-proof',
          leaseSeconds: 120,
        })
        expect(next.claimed).toBe(false)
      }
      expect(extractor.extract).toHaveBeenCalledOnce()
      expect(await count(admin, 'atomic_unit_candidate')).toBe(0)
      expect(await count(admin, 'atomic_unit')).toBe(0)
    }
  )

  it.each([
    ['request_to_assistant', 'CHAT_SPEECH_ACT_NOT_KNOWLEDGE'],
    ['foreign_speaker', 'CHAT_FOREIGN_SPEAKER'],
  ] as const)('W1 rejected %s creates no knowledge and records its actual reason', async (kind, reasonCode) => {
    const extraction = result('I will ship the feature.')
    const proposal = extraction.proposals[0]!
    const guarded: ChatAtomicUnitSemanticExtractionResult = { ...extraction, proposals: [{ ...proposal,
      source_act: kind === 'request_to_assistant' ? 'request_to_assistant' : 'assertion',
      provenance: { speaker: kind === 'foreign_speaker' ? 'sara' : 'owner', form: 'literal' },
    }] }
    const service = new PreparedAtomicUnitChatMaterializationPipelineService(db, {
      extractor: { extract: async () => guarded },
    })
    const execution = await inTenant(async () => service.executeClaimed(await lease()))
    expect(execution.metrics.activated).toBe(0)
    expect(execution.metrics.rejected).toBe(1)
    expect(await count(admin, 'atomic_unit')).toBe(0)
    const operations = await admin.selectFrom('atomic_unit_materialization_operation')
      .select(['outcome', 'reason_code', 'unit_id']).where('tenant_id', '=', fixture.tenantId).execute()
    expect(operations).toEqual([{ outcome: 'rejected', reason_code: reasonCode, unit_id: null }])
  })

  it.each(['user', 'company', 'unknown company', '5a run 1', '5a run 2', '5a run 3'] as const)(
    'activates a v3 %s statement and reads its subject from a new thread', async (scenario) => {
      const case5a = scenario.startsWith('5a')
      const kind = case5a ? 'user' : scenario
      let userRefId = randomUUID()
      const companyId = randomUUID()
      const companyRefId = randomUUID()
      const companyName = `ZQ company ${randomUUID()}`
      const unknownName = `Zoriva ZQ ${randomUUID()} GmbH`
      const tomorrow = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Vienna',
        year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(Date.now() + 86_400_000))
      const statement = case5a ? `Mein Steuerberater heißt Herr ZQ${randomUUID().replaceAll('-', '')} und sitzt in Graz.`
        : `${kind === 'company' ? companyName : kind === 'unknown company' ? unknownName : 'Ich'} habe am ${tomorrow} um 10:00 einen Termin.`
      const content = `Merk dir: ${statement}`
      // Only this isolated test's actor and subject refs are seeded; the write/read paths stay real.
      await sql`INSERT INTO public.user_roles(tenant_id,user_id,role)
        VALUES(${fixture.tenantId}::uuid,${fixture.userId}::uuid,'admin')`.execute(admin)
      if (kind !== 'user') await sql`INSERT INTO public.object_ref(id,tenant_id,object_type,object_id,source_kind,
        source_hash,source_version,visibility_scope,no_ai_usage,owner_user_id)
        VALUES(${userRefId}::uuid,${fixture.tenantId}::uuid,'user',${fixture.userId},'user_created',
          ${'a'.repeat(64)},1,'tenant',false,${fixture.userId}::uuid)`.execute(admin)
      else expect(await admin.selectFrom('object_ref').select('id')
        .where('tenant_id', '=', fixture.tenantId).where('object_type', '=', 'user')
        .where('object_id', '=', fixture.userId).execute()).toEqual([])
      if (kind === 'company') {
        await sql`INSERT INTO public.company(id,tenant_id,name)
          VALUES(${companyId}::uuid,${fixture.tenantId}::uuid,${companyName})`.execute(admin)
        await sql`INSERT INTO public.object_ref(id,tenant_id,object_type,object_id,source_kind,
          source_hash,source_version,visibility_scope,no_ai_usage)
          VALUES(${companyRefId}::uuid,${fixture.tenantId}::uuid,'company',${companyId},'user_created',
            ${'b'.repeat(64)},1,'tenant',false)`.execute(admin)
      }
      for (const profile of ['current', 'timeline'] as const) {
        await sql`INSERT INTO public.tool_broker_capability_rollout_decision
          (tenant_id,capability_id,capability_version,idempotency_key,to_stage,decision,reason,evidence_json,decision_hash)
          SELECT tenant_id,${getAtomicContextProfileContract(profile).rolloutCapabilityId},'1.0.0',${randomUUID()},
            'default','applied','W1 isolated canonical read fixture',evidence_json,${'c'.repeat(64)}
          FROM public.tool_broker_capability_rollout_decision
          WHERE tenant_id=${fixture.tenantId}::uuid AND capability_id=${CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID}
          LIMIT 1`.execute(admin)
      }
      await makeTurnRunning(content, new Date())
      const writtenIn = fixture.threadId
      const input = { tenantId: fixture.tenantId, requestedByUserId: fixture.userId,
        threadId: fixture.threadId, turnId: fixture.turnId, runId: fixture.runId,
        userMessageId: fixture.userMessageId,
        proposal: { assertionId: 'a1', category: 'source_fact', labelKey: 'chat.source_fact',
          summary: statement, sourceQuote: content, sourceStart: 0, sourceEnd: content.length,
          ...(case5a ? {} : { occurredAt: tomorrow }),
          ...(kind === 'user' ? {} : { about: { kind: 'company' as const,
            name: kind === 'company' ? companyName : unknownName } }) },
        classifier: { provider: 'deterministic-fixture', model: 'fixture',
          promptVersion: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROMPT_VERSION } }
      const suppressCoveredExtraction = async () => {
        const sourceRef = await admin.selectFrom('object_ref').selectAll()
          .where('tenant_id', '=', fixture.tenantId).where('object_type', '=', 'chat_message')
          .where('object_id', '=', fixture.userMessageId).executeTakeFirstOrThrow()
        const quotes = case5a ? [statement, statement.split(' und ')[0]!, 'sitzt in Graz.']
          : [statement, 'um 10:00 einen Termin.']
        const partials = preparedAtomicUnitChatMaterializationInternals.compileModelProposals(
          quotes.map((quote, index) => ({ category: 'source_fact', label_key: 'chat.source_fact',
            summary: quote, assertion_id: `post-${index}`, source_act: 'assertion' as const,
            source_quote: quote, source_start: content.indexOf(quote), source_end: content.indexOf(quote) + quote.length,
            ...(input.proposal.about ? { about: input.proposal.about } : {}) })),
          { sourceMessageId: fixture.userMessageId, provider: 'deterministic-fixture', model: 'fixture', hasGeneric: true })
        expect(partials).toHaveLength(quotes.length)
        for (const partial of partials) {
          const result = await inTenant(() => new GovernedChatAtomicUnitMaterializer(db).materialize({
            claim: { sourceHash: String(sourceRef.source_hash), sourceVersion: Number(sourceRef.source_version) } as never,
            extraction: { provider: 'deterministic-fixture', model: 'fixture',
              promptVersion: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROMPT_VERSION,
              sourceQuote: content, sourceAttribution: 'user_explicit', proposals: partials },
            proposal: partial,
            source: { tenantId: fixture.tenantId, requestedByUserId: fixture.userId,
              threadId: fixture.threadId, turnId: fixture.turnId, runId: fixture.runId,
              userMessageId: fixture.userMessageId, finalMessageId: fixture.finalMessageId,
              completedAt: new Date(), userMessageStatedAt: new Date(), userMessage: content, context: [] },
          }))
          expect(result).toMatchObject({ status: 'confirmed', unitId: outcome.unitId, statement })
        }
      }
      const outcome = await inTenant(() => new GovernedChatAtomicUnitMaterializer(db)
        .materializeExplicitStatement(input))
      expect(outcome).toMatchObject({ status: 'activated', unitId: expect.any(String) })
      if (!outcome.unitId) throw new Error(`W1 write did not yield a unit: ${JSON.stringify(outcome)}`)
      if (kind === 'user') userRefId = (await admin.selectFrom('object_ref').select('id')
        .where('tenant_id', '=', fixture.tenantId).where('object_type', '=', 'user')
        .where('object_id', '=', fixture.userId).executeTakeFirstOrThrow()).id
      const subjectRefId = kind === 'company' ? companyRefId : userRefId
      const stored = await admin.selectFrom('atomic_unit').selectAll()
        .where('tenant_id', '=', fixture.tenantId).where('id', '=', outcome.unitId).executeTakeFirstOrThrow()
      expect(stored).toMatchObject({ label_key: 'chat.source_fact', label_schema_version: 3,
        subject_object_ref_id: subjectRefId, primary_scope_object_ref_id: subjectRefId,
        retention_class: kind === 'company' ? 'object_project' : 'tenant_memory',
        value_json: { type: 'string', value: statement } })
      if (kind === 'unknown company') expect(stored.qualifiers_json).toMatchObject({
        schema_id: 'statement.v1', fields: { subject_unresolved: { kind: 'company', name: unknownName, candidate_count: 0 } } })
      // The resolved object carries its own role; the thread stays the source.
      const subjectLinks = await admin.selectFrom('atomic_unit_object_link').select(['object_ref_id', 'role'])
        .where('tenant_id', '=', fixture.tenantId).where('unit_id', '=', outcome.unitId).execute()
      expect(subjectLinks).toEqual(kind === 'company' ? [{ object_ref_id: companyRefId, role: 'company' }]
        : kind === 'user' ? [{ object_ref_id: userRefId, role: 'about' }] : [])
      const head = await admin.selectFrom('atomic_unit_head').select(['current_unit_id', 'exposure_state'])
        .where('tenant_id', '=', fixture.tenantId).where('current_unit_id', '=', outcome.unitId).execute()
      expect(head).toEqual([{ current_unit_id: outcome.unitId, exposure_state: 'active' }])
      await suppressCoveredExtraction()
      const evidence = await admin.selectFrom('atomic_unit_evidence').select(['locator_type'])
        .where('tenant_id', '=', fixture.tenantId).where('unit_id', '=', outcome.unitId).execute()
      expect(evidence).toEqual([{ locator_type: 'text_span' }])

      fixture = await admin.transaction().execute(trx => seedTurn(trx, fixture))
      await registerAndEnsureCurrentSource(new Date(Date.now() + 5_000))
      expect(fixture.threadId).not.toBe(writtenIn)
      const reader = getAtomicUnitProductionRuntime(db).contextRead
      const { context } = await inTenant(() => reader.execute({ tenant_id: fixture.tenantId,
        user_id: fixture.userId, object_ref_id: subjectRefId, profile: 'current', limit: 100,
        label_keys: ['chat.source_fact'] }))
      expect(context?.schema).toBe('sara.atomic-context-result.v2')
      if (!context || context.schema !== 'sara.atomic-context-result.v2') throw new Error('Canonical v2 read unavailable')
      expect(context.current.units).toEqual(expect.arrayContaining([expect.objectContaining({
        assertion: expect.objectContaining({ unit_id: outcome.unitId,
          value: { type: 'string', value: statement } }),
        head: expect.objectContaining({ exposure_state: 'active' }),
      })]))
      const readUnit = context.current.units.find(entry => entry.assertion.unit_id === outcome.unitId)!
      expect(readUnit.assertion.lineage.evidence_refs[0]?.provenance).toEqual({
        source: 'owner', form: 'summarized', origin: 'chat',
      })
      const followup: ChatAtomicUnitMaterializationSource = { tenantId: fixture.tenantId,
        requestedByUserId: fixture.userId, threadId: fixture.threadId, turnId: fixture.turnId,
        runId: fixture.runId, userMessageId: fixture.userMessageId, finalMessageId: fixture.finalMessageId,
        completedAt: COMPLETED_AT, userMessageStatedAt: new Date(COMPLETED_AT.getTime() - 1_000),
        userMessage: 'I will ship the feature.', context: [] }
      const remembered = await inTenant(() => preparedAtomicUnitChatMaterializationInternals
        .readAlreadySavedSubjectAssertions(reader, followup, { subjectRefId, labels: ['chat.source_fact'] }))
      expect(remembered).toEqual(expect.arrayContaining([expect.objectContaining({
        unitId: outcome.unitId, renderedSentence: statement,
      })]))

      // A second thread adds support to the same subject fact; replaying that source adds nothing.
      await makeTurnRunning(content, new Date())
      const repeatedInput = { ...input, threadId: fixture.threadId, turnId: fixture.turnId,
        runId: fixture.runId, userMessageId: fixture.userMessageId }
      const repeated = await inTenant(() => new GovernedChatAtomicUnitMaterializer(db)
        .materializeExplicitStatement(repeatedInput))
      expect(repeated).toMatchObject({ status: 'confirmed', unitId: outcome.unitId, statement })
      await suppressCoveredExtraction()
      const evidenceAfterConfirmation = await admin.selectFrom('atomic_unit_evidence')
        .select('id').where('tenant_id', '=', fixture.tenantId).where('unit_id', '=', outcome.unitId).execute()
      expect(evidenceAfterConfirmation).toHaveLength(2)
      const replayed = await inTenant(() => new GovernedChatAtomicUnitMaterializer(db)
        .materializeExplicitStatement(repeatedInput))
      expect(replayed).toMatchObject({ status: 'confirmed', unitId: outcome.unitId, statement })
      expect(await admin.selectFrom('atomic_unit_evidence').select('id')
        .where('tenant_id', '=', fixture.tenantId).where('unit_id', '=', outcome.unitId).execute())
        .toEqual(evidenceAfterConfirmation)
      expect(await admin.selectFrom('atomic_unit').select('id').where('tenant_id', '=', fixture.tenantId)
        .where('label_key', '=', 'chat.source_fact').where('label_schema_version', '=', 3).execute())
        .toEqual([{ id: outcome.unitId }])
      if (case5a) {
        // Export actual isolated write/read rows for the existing acceptance reader's fixture mode.
        const benchEvidence = await admin.selectFrom('atomic_unit_evidence as e')
          .innerJoin('object_ref as r', join => join.onRef('r.tenant_id', '=', 'e.tenant_id')
            .onRef('r.id', '=', 'e.evidence_object_ref_id'))
          .innerJoin('chat_messages as m', 'm.id', 'r.object_id')
          .select(['e.unit_id', 'r.object_type', 'r.object_id', 'm.thread_id as msg_thread',
            'e.canonical_address_hash'])
          .where('e.tenant_id', '=', fixture.tenantId).where('e.unit_id', '=', outcome.unitId).execute()
        console.info('W1_CASE5A_SNAPSHOT ' + JSON.stringify({ threads: [writtenIn, fixture.threadId],
          cand: [{ id: stored.id, label_key: stored.label_key, lv: stored.label_schema_version }],
          evidence: benchEvidence.map(({ canonical_address_hash, ...ref }) =>
            ({ ...ref, addr: canonical_address_hash.toString('hex') })), acts: [], steps: 0 }))
      }
    }
  )

  it.each([
    { category: 'constraint', labelKey: 'chat.stable_constraint', statement: 'Wir arbeiten nie sonntags.',
      unitType: 'constraint', labelVersion: 1, subjectType: 'user' },
    { category: 'decision', labelKey: 'chat.confirmed_decision', statement: 'Das Testprojekt heißt PROJEKT741.',
      unitType: 'decision', labelVersion: 1, subjectType: 'chat_thread' },
  ] as const)('stores an explicit $category as $labelKey through the governed knowledge write', async ({
    category, labelKey, statement, unitType, labelVersion, subjectType,
  }) => {
    await sql`INSERT INTO public.user_roles(tenant_id,user_id,role)
      VALUES(${fixture.tenantId}::uuid,${fixture.userId}::uuid,'admin')`.execute(admin)
    const content = `Merk dir: ${statement}`
    const start = content.indexOf(statement)
    await makeTurnRunning(content, new Date())
    const result = await inTenant(() => new KnowledgeRememberService(db).remember({
      tenantId: fixture.tenantId, userId: fixture.userId, threadId: fixture.threadId,
      turnId: fixture.turnId, runId: fixture.runId, sourceMessageId: fixture.userMessageId,
      proposal: { assertionId: 'statement', category, labelKey, summary: statement,
        sourceQuote: statement, sourceStart: start, sourceEnd: start + statement.length },
      ...(labelKey === 'chat.stable_constraint' ? { memoryScope: 'user' as const } : {}),
      classifierRuntime: { provider: 'deterministic-fixture', model: 'fixture',
        promptVersion: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROMPT_VERSION },
    }))
    expect(result, JSON.stringify(result)).toMatchObject({
      status: unitType === 'constraint' ? 'activated' : 'stored', unitId: expect.any(String),
    })
    const unitId = result.unitId!
    const subjectTypeId = subjectType === 'user' ? 'user' : 'chat_thread'
    const subjectObjectId = subjectType === 'user' ? fixture.userId : fixture.threadId
    const subjectRef = await admin.selectFrom('object_ref').select('id')
      .where('tenant_id', '=', fixture.tenantId).where('object_type', '=', subjectTypeId)
      .where('object_id', '=', subjectObjectId).executeTakeFirstOrThrow()
    const stored = await admin.selectFrom('atomic_unit').selectAll()
      .where('tenant_id', '=', fixture.tenantId).where('id', '=', unitId).executeTakeFirstOrThrow()
    expect(stored).toMatchObject({ label_key: labelKey, label_schema_version: labelVersion,
      unit_type: unitType, subject_object_ref_id: subjectRef.id, primary_scope_object_ref_id: subjectRef.id,
      value_json: labelKey === 'chat.confirmed_decision'
        ? { type: 'structured', schema_id: 'decision.v1', fields: { summary: statement } }
        : { type: 'string', value: statement } })
    const evidence = await admin.selectFrom('atomic_unit_evidence').selectAll()
      .where('tenant_id', '=', fixture.tenantId).where('unit_id', '=', unitId).executeTakeFirstOrThrow()
    expect(evidence).toMatchObject({ locator_type: 'text_span', evidence_role: 'supporting' })
    expect(evidence.policy_snapshot_json).toMatchObject({ provenance: { source: 'owner', origin: 'chat' } })
    const head = await admin.selectFrom('atomic_unit_head').select(['current_unit_id', 'exposure_state'])
      .where('tenant_id', '=', fixture.tenantId).where('current_unit_id', '=', unitId).execute()
    // A standing rule activates its current head; v1 confirmed_decision is the existing historical-event taxonomy.
    expect(head).toEqual(unitType === 'constraint' ? [{ current_unit_id: unitId, exposure_state: 'active' }] : [])
  })

  it.each([
    { category: 'constraint', labelKey: 'chat.stable_constraint', statement: 'Wir arbeiten nie sonntags.',
      unitType: 'constraint', labelVersion: 1, subjectType: 'user', status: 'activated',
      about: { kind: 'company', name: 'Niemals Sonntags GmbH' } },
    { category: 'decision', labelKey: 'chat.confirmed_decision', statement: 'Das Testprojekt heißt PROJEKT741.',
      unitType: 'decision', labelVersion: 1, subjectType: 'chat_thread', status: 'stored',
      about: { kind: 'initiative', name: 'PROJEKT741' } },
    { category: 'source_fact', labelKey: 'chat.source_fact', statement: 'Die Testfarbe BERNSTEIN-441 ist gelb.',
      unitType: 'observation', labelVersion: 3, subjectType: 'chat_thread', status: 'activated',
      about: { kind: 'company', name: 'Unbekannte Firma' } },
  ] as const)('keeps the explicit $category classification when the named subject is unresolved', async ({
    category, labelKey, statement, unitType, labelVersion, subjectType, status, about,
  }) => {
    await sql`INSERT INTO public.user_roles(tenant_id,user_id,role)
      VALUES(${fixture.tenantId}::uuid,${fixture.userId}::uuid,'admin')`.execute(admin)
    const content = `Merk dir: ${statement}`
    const start = content.indexOf(statement)
    await makeTurnRunning(content, new Date())
    const result = await inTenant(() => new KnowledgeRememberService(db).remember({
      tenantId: fixture.tenantId, userId: fixture.userId, threadId: fixture.threadId,
      turnId: fixture.turnId, runId: fixture.runId, sourceMessageId: fixture.userMessageId,
      proposal: { assertionId: 'statement', category, labelKey, summary: statement,
        sourceQuote: statement, sourceStart: start, sourceEnd: start + statement.length, about },
      ...(labelKey === 'chat.stable_constraint' ? { memoryScope: 'user' as const } : {}),
      classifierRuntime: { provider: 'deterministic-fixture', model: 'fixture',
        promptVersion: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROMPT_VERSION },
    }))
    expect(result, JSON.stringify(result)).toMatchObject({ status, unitId: expect.any(String) })
    const unitId = result.unitId!
    const subjectObjectId = subjectType === 'user' ? fixture.userId : fixture.threadId
    const subjectRef = await admin.selectFrom('object_ref').select('id')
      .where('tenant_id', '=', fixture.tenantId).where('object_type', '=', subjectType)
      .where('object_id', '=', subjectObjectId).executeTakeFirstOrThrow()
    const stored = await admin.selectFrom('atomic_unit').selectAll()
      .where('tenant_id', '=', fixture.tenantId).where('id', '=', unitId).executeTakeFirstOrThrow()
    expect(stored).toMatchObject({ label_key: labelKey, label_schema_version: labelVersion,
      unit_type: unitType, subject_object_ref_id: subjectRef.id, primary_scope_object_ref_id: subjectRef.id,
      value_json: labelKey === 'chat.confirmed_decision'
        ? { type: 'structured', schema_id: 'decision.v1', fields: { summary: statement } }
        : { type: 'string', value: statement } })
    // Only the unresolved source fact carries its subject_unresolved diagnostic in statement qualifiers;
    // the rule and decision keep their own label contract and never claim the unresolved named object.
    expect(stored.qualifiers_json).toEqual(labelKey === 'chat.source_fact'
      ? { schema_id: 'statement.v1', schema_version: 1,
          fields: { subject_unresolved: { ...about, candidate_count: 0 } } }
      : { schema_id: 'empty.v1', schema_version: 1, fields: {} })
    const evidence = await admin.selectFrom('atomic_unit_evidence').selectAll()
      .where('tenant_id', '=', fixture.tenantId).where('unit_id', '=', unitId).executeTakeFirstOrThrow()
    expect(evidence).toMatchObject({ locator_type: 'text_span', evidence_role: 'supporting' })
    expect(evidence.policy_snapshot_json).toMatchObject({ provenance: { source: 'owner', origin: 'chat' } })
    const head = await admin.selectFrom('atomic_unit_head').select(['current_unit_id', 'exposure_state'])
      .where('tenant_id', '=', fixture.tenantId).where('current_unit_id', '=', unitId).execute()
    expect(head).toEqual(labelKey === 'chat.confirmed_decision'
      ? [] : [{ current_unit_id: unitId, exposure_state: 'active' }])
    expect(await admin.selectFrom('atomic_unit').select('label_key')
      .where('tenant_id', '=', fixture.tenantId).execute()).toEqual([{ label_key: labelKey }])
  })

  it.each([
    { category: 'constraint', labelKey: 'chat.stable_constraint', statement: 'Wir arbeiten nie sonntags.' },
    { category: 'decision', labelKey: 'chat.confirmed_decision', statement: 'Das Testprojekt heißt PROJEKT741.' },
  ] as const)('refuses an explicit $category from a non-owner message without a fallback', async ({
    category, labelKey, statement,
  }) => {
    await sql`INSERT INTO public.user_roles(tenant_id,user_id,role)
      VALUES(${fixture.tenantId}::uuid,${fixture.userId}::uuid,'admin')`.execute(admin)
    const content = `Merk dir: ${statement}`
    const start = content.indexOf(statement)
    await makeTurnRunning(content, new Date())
    await admin.updateTable('chat_messages').set({ message_params: { sender: { class: 'agent' } } as never })
      .where('id', '=', fixture.userMessageId).execute()
    const result = await inTenant(() => new KnowledgeRememberService(db).remember({
      tenantId: fixture.tenantId, userId: fixture.userId, threadId: fixture.threadId,
      turnId: fixture.turnId, runId: fixture.runId, sourceMessageId: fixture.userMessageId,
      proposal: { assertionId: 'statement', category, labelKey, summary: statement,
        sourceQuote: statement, sourceStart: start, sourceEnd: start + statement.length,
        about: { kind: 'initiative', name: 'PROJEKT741' } },
      ...(labelKey === 'chat.stable_constraint' ? { memoryScope: 'user' as const } : {}),
      classifierRuntime: { provider: 'deterministic-fixture', model: 'fixture',
        promptVersion: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROMPT_VERSION },
    }))
    expect(result).toMatchObject({ status: 'rejected', reason: 'CHAT_EXPLICIT_STATEMENT_SOURCE_NOT_OWNER' })
    expect(await admin.selectFrom('atomic_unit').select('id')
      .where('tenant_id', '=', fixture.tenantId).execute()).toEqual([])
  })

  it('rejects an absent quote and a foreign actor before explicit preference intake', async () => {
    await makeTurnRunning('Bitte antworte knapp.')
    const materializer = new GovernedChatAtomicUnitMaterializer(db)
    await expect(
      inTenant(() =>
        materializer.materializeExplicitPreference(
          explicitPreferenceInput('Nicht im Nachrichtentext.', 'communication')
        )
      )
    ).resolves.toMatchObject({ status: 'abstained' })
    await expect(
      inTenant(() =>
        materializer.materializeExplicitPreference(
          explicitPreferenceInput('Bitte antworte knapp.', 'communication', false, randomUUID())
        )
      )
    ).resolves.toMatchObject({ status: 'abstained' })
    expect(await count(admin, 'atomic_unit_candidate')).toBe(0)
    expect(await count(admin, 'atomic_unit')).toBe(0)
  })

  it('attaches a rephrased preference to its exact active owner target', async () => {
    const concise = 'Keep your replies brief.'
    const rephrased = 'Please answer in just a few words.'
    const headings = 'Use German headings.'
    const foreignUserId = randomUUID()
    await sql`INSERT INTO auth.users(id,email) VALUES (${foreignUserId}::uuid,${`${foreignUserId}@example.test`})`.execute(admin)
    await sql`INSERT INTO user_roles(tenant_id,user_id,role)
      VALUES (${fixture.tenantId}::uuid,${fixture.userId}::uuid,'admin'),
        (${fixture.tenantId}::uuid,${foreignUserId}::uuid,'user')`.execute(admin)
    await sql`INSERT INTO tool_broker_capability_rollout_decision
      (tenant_id,capability_id,capability_version,idempotency_key,to_stage,decision,reason,evidence_json,decision_hash)
      SELECT tenant_id,${getAtomicContextProfileContract('current').rolloutCapabilityId},'1.0.0',${randomUUID()},
        'default','applied','Explicit preference target fixture',evidence_json,${'c'.repeat(64)}
      FROM tool_broker_capability_rollout_decision WHERE tenant_id=${fixture.tenantId}::uuid
        AND capability_id=${CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID} LIMIT 1`.execute(admin)

    await makeTurnRunning(concise)
    const originalMessageId = fixture.userMessageId
    const materializer = new GovernedChatAtomicUnitMaterializer(db)
    const first = await inTenant(() => materializer.materializeExplicitPreference(
      explicitPreferenceInput(concise, 'communication')
    ))
    expect(first).toMatchObject({ status: 'activated', unitId: expect.any(String) })
    const unitId = first.unitId!
    const readMeaning = () => admin.selectFrom('atomic_unit')
      .select(['value_json', 'qualifiers_json', 'observed_at', 'semantic_fingerprint', 'canonical_meaning_hash'])
      .where('tenant_id', '=', fixture.tenantId).where('id', '=', unitId).executeTakeFirstOrThrow()
    const originalMeaning = await readMeaning()
    expect(originalMeaning.value_json).toMatchObject({ fields: { preference: concise } })

    fixture = await admin.transaction().execute(trx => seedTurn(trx, fixture))
    await makeTurnRunning(`${rephrased} ${headings}`, new Date('2026-10-21T08:00:00Z'))
    const repeatFixture = fixture
    const repeatInput = { ...explicitPreferenceInput(rephrased, 'communication'), memoryTargetUnitId: unitId }
    await expect(inTenant(() => materializer.materializeExplicitPreference(repeatInput)))
      .resolves.toMatchObject({ status: 'confirmed', unitId, operationId: expect.any(String) })
    expect(await readMeaning()).toEqual(originalMeaning)
    const heads = () => admin.selectFrom('atomic_unit_head').select(['current_unit_id', 'exposure_state'])
      .where('tenant_id', '=', fixture.tenantId).where('label_key', '=', 'user.communication_preference').execute()
    expect(await heads()).toEqual([{ current_unit_id: unitId, exposure_state: 'active' }])
    const evidence = await admin.selectFrom('atomic_unit_evidence as e')
      .innerJoin('object_ref as ref', join => join.onRef('ref.tenant_id', '=', 'e.tenant_id')
        .onRef('ref.id', '=', 'e.evidence_object_ref_id'))
      .select(['ref.object_id', 'e.quote_text', 'e.locator_type'])
      .where('e.tenant_id', '=', fixture.tenantId).where('e.unit_id', '=', unitId).execute()
    expect(evidence).toHaveLength(2)
    expect(evidence).toEqual(expect.arrayContaining([
      { object_id: originalMessageId, quote_text: concise, locator_type: 'text_span' },
      { object_id: repeatFixture.userMessageId, quote_text: rephrased, locator_type: 'text_span' },
    ]))

    const distinct = await inTenant(() => materializer.materializeExplicitPreference(
      explicitPreferenceInput(headings, 'communication')
    ))
    expect(distinct).toMatchObject({ status: 'activated', unitId: expect.any(String) })
    expect(distinct.unitId).not.toBe(unitId)
    expect(await heads()).toHaveLength(2)

    fixture = await admin.transaction().execute(trx => seedTurn(trx, { ...fixture, userId: foreignUserId }))
    await makeTurnRunning(rephrased)
    await expect(inTenant(() => materializer.materializeExplicitPreference({
      ...explicitPreferenceInput(rephrased, 'communication'), memoryTargetUnitId: unitId,
    }))).resolves.toEqual({ status: 'rejected', reason: 'MEMORY_TARGET_STALE' })
    expect(await heads()).toHaveLength(2)

    // Reproduce the missing active head left by withdrawal inside the isolated fixture.
    await admin.deleteFrom('atomic_unit_head')
      .where('tenant_id', '=', fixture.tenantId).where('current_unit_id', '=', unitId).execute()
    fixture = repeatFixture
    await expect(inTenant(() => materializer.materializeExplicitPreference(repeatInput)))
      .resolves.toEqual({ status: 'rejected', reason: 'MEMORY_TARGET_STALE' })
    expect(await heads()).toEqual([{ current_unit_id: distinct.unitId, exposure_state: 'active' }])
    expect(await count(admin, 'atomic_unit')).toBe(2)
  })

  it('keeps distinct preferences, supersedes weekly priority, and preserves the source hash at completion', async () => {
    const concise = 'Bitte antworte knapp.'
    const headings = 'Verwende deutsche Überschriften.'
    const weeklyFirst = 'Diese Woche hat der Kundenbericht Priorität.'
    const weeklySecond = 'Diese Woche hat der Vertragsentwurf Priorität.'
    await makeTurnRunning([concise, headings, weeklyFirst, weeklySecond].join(' '))
    const materializer = new GovernedChatAtomicUnitMaterializer(db)
    for (const input of [
      explicitPreferenceInput(concise, 'communication'),
      explicitPreferenceInput(headings, 'communication'),
      explicitPreferenceInput(weeklyFirst, 'scheduling', true),
      explicitPreferenceInput(weeklySecond, 'scheduling', true),
    ]) {
      await expect(
        inTenant(() => materializer.materializeExplicitPreference(input))
      ).resolves.toMatchObject({ status: 'activated' })
    }

    const communicationHeads = await admin
      .selectFrom('atomic_unit_head')
      .select(['current_unit_id', 'exposure_state'])
      .where('tenant_id', '=', fixture.tenantId)
      .where('label_key', '=', 'user.communication_preference')
      .execute()
    expect(communicationHeads).toHaveLength(2)
    expect(communicationHeads.every((head) => head.exposure_state === 'active')).toBe(true)

    const weeklyHeads = await admin
      .selectFrom('atomic_unit_head')
      .select(['current_unit_id', 'head_version', 'cardinality_key'])
      .where('tenant_id', '=', fixture.tenantId)
      .where('label_key', '=', 'user.weekly_priority')
      .execute()
    expect(weeklyHeads).toHaveLength(1)
    expect(weeklyHeads[0].cardinality_key).toBe('weekly-priority')
    expect(Number(weeklyHeads[0].head_version)).toBeGreaterThanOrEqual(2)
    const currentWeekly = await admin
      .selectFrom('atomic_unit')
      .select(['value_json', 'valid_from', 'valid_until'])
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', weeklyHeads[0].current_unit_id!)
      .executeTakeFirstOrThrow()
    expect(currentWeekly.value_json).toMatchObject({
      fields: { preference: weeklySecond },
    })
    expect(currentWeekly.valid_from?.toISOString()).toBe('2026-10-18T22:00:00.000Z')
    expect(currentWeekly.valid_until?.toISOString()).toBe('2026-10-25T22:59:59.999Z')

    const runningSource = await admin
      .selectFrom('object_ref')
      .select('source_hash')
      .where('tenant_id', '=', fixture.tenantId)
      .where('object_type', '=', 'chat_message')
      .where('object_id', '=', fixture.userMessageId)
      .executeTakeFirstOrThrow()
    await admin
      .updateTable('agent_session_run')
      .set({ finished_at: COMPLETED_AT })
      .where('id', '=', fixture.runId)
      .execute()
    await admin
      .updateTable('chat_turn')
      .set({
        status: 'completed',
        terminal_reason: 'assistant_reply_persisted',
        completed_at: COMPLETED_AT,
        final_message_id: fixture.finalMessageId,
      })
      .where('id', '=', fixture.turnId)
      .execute()
    await expect(
      createChatAtomicUnitSourceRegistrationService(admin).registerExplicitTurn({
        tenantId: fixture.tenantId,
        threadId: fixture.threadId,
        turnId: fixture.turnId,
        runId: fixture.runId,
        finalMessageId: fixture.finalMessageId,
        userMessageId: fixture.userMessageId,
      })
    ).resolves.toMatchObject({ ok: true })
    const completedSource = await admin
      .selectFrom('object_ref')
      .select('source_hash')
      .where('tenant_id', '=', fixture.tenantId)
      .where('object_type', '=', 'chat_message')
      .where('object_id', '=', fixture.userMessageId)
      .executeTakeFirstOrThrow()
    expect(completedSource.source_hash).toBe(runningSource.source_hash)
  })
})
