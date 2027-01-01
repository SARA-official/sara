import { DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS } from '@sara/contracts'
import { randomBytes, randomUUID } from 'node:crypto'
import { enforceCanonicalAgentStepResultPersistenceBudget, enforceCanonicalAgentToolResultBudget } from '../../ai-employees/canonical/runtime/toolResultBudget'
import { executeCanonicalAgentKnowledgeRetractionTool } from '../../ai-employees/canonical/tools/executor/knowledgeRetractionTools'
import type { CanonicalAgentExecutorContext } from '../../ai-employees/canonical/tools/executor/shared'
import { sql, type Kysely } from 'kysely'

vi.hoisted(() => { process.env.SARA_RUNTIME_ENVIRONMENT ??= 'dev' })
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  chatMemoryItems,
  loadChatMemoryRuleContext,
  projectChatMemorySources,
} from '../../ai-employees/canonical/sources/chat/ChatMemoryRuleContext'
import type { Database } from '../../config/database'
import { createIntegrationAccount, createTenantContextTestDb, createTestDb, ensureTenant } from '../../tests/heartbeat/test-fixtures'
import * as proactiveMailEvidence from '../chat/ProactiveMailEvidence'
import { CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID, CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION } from '../chat/ChatAtomicUnitMaterializationContract'
import { resolveChatIngressSender } from '../chat/ChatMessageSender'
import { readRunningToolArtifact } from '../chat/ChatAtomicUnitSourceRegistrationService'
import { findQuoteSpan, listDocumentQuoteCandidates } from '../chat/RunDocumentQuoteEvidence'
import { authorizeShortenedHistoricalMailArtifacts } from '../chat/memory-pass/ChatMemoryPassExternalSource'
import { EmailRetrievalGatewayService } from '../retrieval/EmailRetrievalGatewayService'
import { KyselyEmailMessageSemanticSourceRepository } from '../semantic-memory/sources/KyselyEmailMessageSemanticSourceRepository'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { getAtomicContextProfileContract } from './AtomicContextProfileContract'
import { AtomicUnitStore, KyselyAtomicUnitPersistenceAdapter, TENANT_WORKSPACE_KEY } from './AtomicUnitStore'
import { KnowledgeRetractionService } from './KnowledgeRetractionService'
import { KnowledgeRunAuthorityError, type KnowledgeRunScope } from './KnowledgeRunAuthority'
import { prepareSaraConclusionQuote, prepareSaraConclusionQuotes, writeSaraConclusion } from './SaraConclusionWriter'

type FixtureOrigin = 'owner' | 'mail' | 'wake' | 'owner_delegate'
type Fixture = KnowledgeRunScope & { agentId: string; threadId: string; turnId: string; sourceMessageId: string }

it('matches only whitespace and keeps the original UTF-16 span', () => {
  const original = 'Parcel:\r\n\t ready.'
  const prefix = '📦  '
  const text = prefix + original
  expect(findQuoteSpan(text, 'Parcel: ready.')).toEqual({ quote: original, startOffset: prefix.length })
  expect(findQuoteSpan(text, 'parcel: ready.')).toBeUndefined()
  expect(findQuoteSpan(text, 'Parcel ready.')).toBeUndefined()
  expect(findQuoteSpan(text, 'Parcel: nearly ready.')).toBeUndefined()
})

it('retains whole workspace notes and reports their count if the byte budget cannot hold them', () => {
  const notes = { limitations: ['First\n  limitation'], warnings: ['One\twarning'], gaps: [{ message: 'A\r\ngap' }] }
  const result = JSON.stringify({ result: { records: [{ ref: 'asset:test', text: 'x'.repeat(8_000) }], ...notes } })
  const bounded = enforceCanonicalAgentStepResultPersistenceBudget({
    toolName: 'workspace_read', maxBytes: 2_048, resultJson: { tool_result: result },
  })
  expect(JSON.parse(String(bounded.tool_result))).toMatchObject({ ...notes, provenance: { source_refs: ['asset:test'] } })
  const oversized = JSON.stringify({ result: { limitations: ['x'.repeat(8_000)], warnings: ['Another note'] } })
  const modelResult = enforceCanonicalAgentToolResultBudget({ toolName: 'workspace_read', maxResultBytes: 2_048, result: oversized })
  const persisted = enforceCanonicalAgentStepResultPersistenceBudget({
    toolName: 'workspace_read', maxBytes: 2_048, resultJson: { tool_result: oversized },
  })
  for (const shortened of [modelResult, String(persisted.tool_result)]) {
    expect(JSON.parse(shortened)).toMatchObject({
      partial: true, notes_omitted: 2, omitted_truth_fields: expect.arrayContaining(['limitations', 'warnings']),
    })
  }
  expect(persisted).toHaveProperty('persistence.reason', 'step_result_budget_exceeded')
  expect(enforceCanonicalAgentStepResultPersistenceBudget({
    toolName: 'workspace_read', resultJson: { tool_result: modelResult },
  })).toMatchObject({ tool_result: modelResult, persistence: { status: 'partial' } })
})

describe('SARA conclusion in a live knowledge writer step', () => {
  let admin: Kysely<Database>
  let db: Kysely<Database>
  let tenantId: string
  let userId: string
  let agentId: string
  const statement = 'Der Versandtermin hängt von der Freigabe ab.'
  const legacyValue = `SARA concluded: ${statement}`

  beforeEach(async () => {
    vi.stubEnv('ATOMIC_UNIT_FINGERPRINT_KEK_V1', randomBytes(32).toString('base64url'))
    admin = createTestDb()
    db = createTenantContextTestDb()
    tenantId = randomUUID()
    agentId = randomUUID()
    const user = (await sql<{ id: string }>`SELECT id FROM auth.users ORDER BY id LIMIT 1`.execute(admin)).rows[0]
    if (!user) throw new Error('The isolated database requires a baseline auth user.')
    userId = user.id
    await ensureTenant(admin, tenantId)
    await sql`INSERT INTO public.user_roles (tenant_id, user_id, role) VALUES (${tenantId}::uuid, ${userId}::uuid, 'admin')`
      .execute(admin)
    await sql`INSERT INTO public.agent (id, tenant_id, name, role, agent_key, display_name, status)
      VALUES (${agentId}::uuid, ${tenantId}::uuid, 'conclusion-fixture', 'communicator',
        ${`conclusion-fixture-${agentId}`}, 'Conclusion fixture', 'active')`.execute(admin)

    // A receipt read of chat.source_fact goes through the timeline profile: the label had an event version.
    const rolloutEvidence = { schema: 'sara.toolbroker.rollout-decision-evidence.v1', transition: {
      operator_activation_opt_in: true, operator_activation_allowed: true, operator_activation_scorecard_required: false,
      target_scorecard_required: false, legal_transition: true, operator_activation_target_stage: 'default',
    } }
    for (const name of ['current', 'timeline'] as const) {
      const profile = getAtomicContextProfileContract(name)
      await sql`INSERT INTO public.tool_broker_capability_rollout_decision
        (tenant_id, capability_id, capability_version, idempotency_key, to_stage, decision, reason, evidence_json, decision_hash)
        VALUES (${tenantId}::uuid, ${profile.rolloutCapabilityId}, ${profile.rolloutCapabilityVersion}, ${randomUUID()},
          'default', 'applied', 'TEST conclusion fact read', ${JSON.stringify(rolloutEvidence)}::jsonb, ${'c'.repeat(64)})`
        .execute(admin)
    }
  })

  afterEach(async () => {
    // The isolated database runner disposes of the append-only fixture history.
    await db?.destroy()
    await admin?.destroy()
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  /** Fixture rows whose source triggers require the tenant of the row. */
  function asTenant<T>(work: (trx: Kysely<Database>) => Promise<T>) {
    return admin.transaction().execute(async trx => {
      await sql`SELECT set_config('app.tenant_id', ${tenantId}, true)`.execute(trx)
      return work(trx)
    })
  }

  function runAs<T>(fixture: Fixture, work: () => T) {
    return runWithDatabaseTenantContext({ tenantId, userId, tenantRole: 'owner',
      canonicalAgentOperation: fixture }, work)
  }

  async function seedRun(origin: FixtureOrigin = 'owner', correction = false): Promise<Fixture> {
    const threadId = randomUUID(), sessionId = randomUUID(), runId = randomUUID(), turnId = randomUUID()
    const sourceMessageId = randomUUID(), stepId = randomUUID()
    const leaseOwner = 'conclusion-fixture', leaseGeneration = 1
    const startedAt = new Date(Date.now() - 15_000)
    const writerAt = new Date(startedAt.getTime() + (correction ? 2_000 : 1_000))
    const wake = origin === 'wake'
    await admin.transaction().execute(async trx => {
      await trx.insertInto('chat_threads').values({
        id: threadId, tenant_id: tenantId, owner_user_id: userId, title: 'TEST 1.101 S4',
        visibility: 'private', assigned_agent_id: agentId,
      } as never).execute()
      await trx.insertInto('agent_session').values({
        id: sessionId, tenant_id: tenantId, session_type: 'chat', source_entity_type: 'chat_thread',
        source_entity_id: threadId, agent_id: agentId,
      } as never).execute()
      await trx.insertInto('chat_messages').values({
        id: sourceMessageId, thread_id: threadId, agent_session_id: sessionId, role: wake ? 'system' : 'user', content: 'TEST 1.101 S4.',
        message_params: { sender: { class: wake ? 'machine' : origin === 'owner_delegate' ? origin : 'owner' } },
      } as never).execute()
      await trx.insertInto('chat_turn').values({
        id: turnId, tenant_id: tenantId, thread_id: threadId, agent_session_id: sessionId, agent_id: agentId,
        user_message_id: sourceMessageId, requested_by_user_id: userId, status: 'running',
      } as never).execute()
      const snapshot = { schema: 'sara.proactive.run.v1', user_id: userId, source_turn_id: turnId,
        config_revision: 1, system_prompt: 'TEST 1.101 S4 wake', model: null, tool_denylist: [], hash: 'conclusion-fixture' }
      await trx.insertInto('agent_session_run').values({
        id: runId, tenant_id: tenantId, session_id: sessionId, run_type: 'chat', chat_turn_id: turnId, started_at: startedAt,
        lease_owner: leaseOwner, lease_generation: leaseGeneration, lease_expires_at: new Date(Date.now() + 60_000),
        ...(wake ? { tool_scope_snapshot_json: { proactive: snapshot } } : {}),
      } as never).execute()
      await trx.updateTable('chat_turn').set({ active_run_id: runId }).where('id', '=', turnId).execute()
      await trx.updateTable('agent_session').set({ active_run_id: runId }).where('id', '=', sessionId).execute()
      if (wake) {
        const wakeId = randomUUID()
        await trx.insertInto('user_settings').values({
          id: randomUUID(), tenant_id: tenantId, user_id: userId, key: 'sara.proactive',
          value: { agent_id: agentId, thread_id: threadId, session_id: sessionId, config_revision: 1 },
        }).execute()
        await trx.insertInto('agent_session_pending_event').values([
          { id: randomUUID(), tenant_id: tenantId, session_id: sessionId, event_type: 'proactive.run.snapshot',
            dedupe_key: `proactive:snapshot:${turnId}`, event_payload: snapshot },
          { id: wakeId, tenant_id: tenantId, session_id: sessionId, event_type: 'proactive.wakeup',
            dedupe_key: `s4:wake:${wakeId}`, event_payload: { message_id: sourceMessageId, chat_turn_id: turnId,
              execution_principal: userId, session_wake_cause: { schema: 'sara.session-wake-cause.v1',
                cause_id: wakeId, session_id: sessionId } } },
        ] as never).execute()
      }
      if (origin === 'mail' || wake) {
        const readId = randomUUID()
        await trx.insertInto('agent_session_step').values({
          id: readId, tenant_id: tenantId, session_id: sessionId, run_id: runId, step_index: 1,
          tool_call_id: readId, tool_key: 'email_message_lookup_one', handler_kind: 'read',
          input_json: { domain: 'email' }, result_json: { tool_result: 'TEST mail evidence.' }, result_status: 'success',
        } as never).execute()
      }
      await trx.insertInto('agent_session_step').values({
        id: stepId, tenant_id: tenantId, session_id: sessionId, run_id: runId, step_index: 2,
        tool_call_id: stepId, tool_key: correction ? 'knowledge_correct' : 'knowledge_remember', handler_kind: 'read', input_json: {},
        result_json: { tool_result: null }, result_status: 'success', created_at: writerAt,
      } as never).execute()
    })
    return { tenantId, userId, agentId, threadId, sessionId, runId, turnId, sourceMessageId, stepId,
      leaseOwner, leaseGeneration }
  }

  async function readFactLines(fixture: Fixture) {
    return runAs(fixture, async () => {
      const memory = await loadChatMemoryRuleContext(db, fixture, { includeWorkingState: false })
      const sources = await projectChatMemorySources(db, fixture, memory.facts.map(fact => fact.assertion), undefined, undefined)
      return chatMemoryItems({ rule_representations: memory, ...sources }).filter(item => item.part === 'facts')
    })
  }

  async function storedConclusionIds() {
    return (await admin.selectFrom('atomic_unit').select('id').where('tenant_id', '=', tenantId)
      .where('label_key', '=', 'chat.source_fact').execute()).map(row => row.id)
  }

  it.each<FixtureOrigin>(['owner', 'mail', 'wake', 'owner_delegate'])(
    'activates the conclusion with SARA as speaker for a %s run',
    async origin => {
      const fixture = await seedRun(origin)
      const result = await runAs(fixture, () => writeSaraConclusion(db, { scope: fixture, statement }))
      expect(result).toMatchObject({ status: 'activated', statement })
      const unit = await admin.selectFrom('atomic_unit').select(['value_json', 'qualifiers_json'])
        .where('tenant_id', '=', tenantId).where('id', '=', result.unitId!).executeTakeFirstOrThrow()
      expect(unit).toMatchObject({
        value_json: { type: 'string', value: statement },
        qualifiers_json: { fields: { speaker: 'sara' } },
      })
      await admin.updateTable('agent_session_step').set({ result_json: { tool_result: result } })
        .where('id', '=', fixture.stepId).execute()
      const unitId = result.unitId!
      const scopeIsThread = origin === 'owner_delegate'
      const persisted = await admin.selectFrom('atomic_unit_head as head')
        .innerJoin('atomic_unit_assessment as assessment', 'assessment.id', 'head.current_assessment_id')
        .innerJoin('object_ref as subject', 'subject.id', 'head.subject_object_ref_id')
        .select(['head.exposure_state', 'head.label_semantic_major_version as label_major_version', 'head.primary_scope_object_ref_id',
          'assessment.resolved_authority_class', 'assessment.confirmation_state',
          'subject.id as subject_ref_id', 'subject.object_type', 'subject.object_id'])
        .where('head.tenant_id', '=', tenantId).where('head.current_unit_id', '=', unitId).executeTakeFirstOrThrow()
      expect(persisted).toMatchObject({
        exposure_state: 'active', label_major_version: 3,
        resolved_authority_class: 'source_explicit', confirmation_state: 'unreviewed',
        object_type: scopeIsThread ? 'chat_thread' : 'user', object_id: scopeIsThread ? fixture.threadId : userId,
        primary_scope_object_ref_id: persisted.subject_ref_id,
      })

      const evidence = await admin.selectFrom('atomic_unit_evidence as evidence')
        .innerJoin('object_ref as source', 'source.id', 'evidence.evidence_object_ref_id')
        .select(['source.object_type', 'source.object_id', 'evidence.observed_at',
          'evidence.locator_json', 'evidence.policy_snapshot_json'])
        .where('evidence.tenant_id', '=', tenantId).where('evidence.unit_id', '=', unitId).executeTakeFirstOrThrow()
      const step = await admin.selectFrom('agent_session_step').select('created_at')
        .where('tenant_id', '=', tenantId).where('id', '=', fixture.stepId).executeTakeFirstOrThrow()
      expect(evidence).toMatchObject({
        object_type: 'chat_run', object_id: fixture.runId, observed_at: step.created_at,
        locator_json: { type: 'tool_artifact', result_path: ['steps', `step-${fixture.stepId}`, 'tool_result'] },
        policy_snapshot_json: { provenance: { source: 'sara', form: 'inferred',
          origin: origin === 'wake' ? 'proactive_wake' : 'chat' } },
      })
      const candidate = await admin.selectFrom('atomic_unit_candidate').select('inherited_policy_json')
        .where('tenant_id', '=', tenantId).where('origin_run_id', '=', fixture.runId).executeTakeFirstOrThrow()
      expect(candidate.inherited_policy_json).toMatchObject({ schema: 'sara.conclusion.v1',
        writer_run_id: fixture.runId, writer_step_id: fixture.stepId, agent_id: agentId })
      expect(await readFactLines(fixture)).toContainEqual(expect.objectContaining({
        ref: unitId, scope: scopeIsThread ? 'thread' : 'user',
        line: expect.stringMatching(new RegExp(`^fact \\| ${scopeIsThread ? 'thread' : 'user'} \\| SARA \\|`)),
      }))
    }
  )

  it.each([
    {
      format: '209 characters',
      quote: 'The signed delivery checklist confirms that the parcel can be released at the front desk after a receiving team ' +
        'records the arrival, compares each seal with the reference, and signs the register for a courier.',
    },
    { format: 'a tab', quote: 'Delivery status:\tThe parcel is ready once the seal is checked.' },
  ])('stores a thought finding with $format and preserves its current message span', async ({ quote }) => {
    const fixture = await seedRun()
    const prefix = 'TEST 2.69 S21. Recorded evidence: '
    await admin.updateTable('chat_messages')
      .set({ content: `${prefix}${quote}\nEnd of evidence.` })
      .where('id', '=', fixture.sourceMessageId).execute()
    await admin.updateTable('agent_session_step').set({ tool_key: 'my_topics', handler_kind: 'write' })
      .where('tenant_id', '=', tenantId).where('id', '=', fixture.stepId).execute()

    const result = await runAs(fixture, () => writeSaraConclusion(db, {
      scope: fixture,
      statement: 'The parcel release depends on verifying its seal.',
      thought: { number: 1, title: 'Parcel release', sources: [], quote },
    }))
    expect(result).toMatchObject({ status: 'activated' })

    const evidence = await admin.selectFrom('atomic_unit_evidence as evidence')
      .innerJoin('object_ref as source', 'source.id', 'evidence.evidence_object_ref_id')
      .select(['source.object_type', 'source.object_id', 'evidence.quote_text', 'evidence.locator_json'])
      .where('evidence.tenant_id', '=', tenantId).where('evidence.unit_id', '=', result.unitId!)
      .where('evidence.evidence_role', '=', 'supporting').executeTakeFirstOrThrow()
    expect(evidence).toMatchObject({
      object_type: 'chat_message',
      object_id: fixture.sourceMessageId,
      quote_text: quote,
      locator_json: {
        type: 'text_span',
        start_offset: prefix.length,
        end_offset: prefix.length + quote.length,
      },
    })
  })

  it.each([
    { state: 'readable', receipt: 'complete', cut: false, noAiUsage: false },
    { state: 'readable', receipt: 'budget-cut', cut: true, noAiUsage: false },
    { state: 'NoAI', receipt: 'complete', cut: false, noAiUsage: true },
    { state: 'NoAI', receipt: 'budget-cut', cut: true, noAiUsage: true },
    { state: 'readable, then NoAI', receipt: 'budget-cut', cut: true, noAiUsage: false, after: 'no_ai' },
    { state: 'readable, then deleted', receipt: 'complete', cut: false, noAiUsage: false, after: 'deleted' },
  ])('reopens a $state document from a $receipt batch child completed before my_topics', async ({ cut, noAiUsage, after }) => {
    const fixture = await seedRun()
    const assetId = randomUUID()
    const versionId = randomUUID()
    const readId = randomUUID()
    const assetRef = `asset:${assetId}`
    const missingRef = `asset:${randomUUID()}`
    const quote = 'Delivery status: The parcel seal still needs to be checked.'
    const sourceQuote = 'Delivery status:\r\n\t The parcel seal still needs to be checked.'
    const text = `${'x'.repeat(7996)}${sourceQuote}`
    const writer = await admin.selectFrom('agent_session_step').select('created_at')
      .where('id', '=', fixture.stepId).executeTakeFirstOrThrow()
    const readAt = new Date(writer.created_at.getTime() - 500)
    const toolResult = JSON.stringify({ result: {
      provenance: { source_refs: [missingRef] },
      records: [{ ref: assetRef, extracted_text: text }],
    } })
    const resultJson = cut
      ? enforceCanonicalAgentStepResultPersistenceBudget({
        toolName: 'workspace_read',
        maxBytes: 2_048,
        resultJson: { tool_result: toolResult, runtime_references: { oversized: 'x'.repeat(4_000) } },
      })
      : { tool_result: toolResult }
    if (cut) {
      expect(resultJson).toHaveProperty('persistence.reason', 'step_result_budget_exceeded')
      expect(JSON.parse(String(resultJson.tool_result))).toMatchObject({
        provenance: { source_refs: [missingRef, assetRef] },
      })
      expect(String(resultJson.tool_result)).not.toContain('The parcel seal still needs')
    }

    await sql`
      INSERT INTO assets (id, tenant_id, owner_id, title, original_filename, mime, size_bytes, current_version, status)
      VALUES (${assetId}, ${tenantId}, ${userId}, 'TEST 1.108', 'test.txt', 'text/plain', 8192, 1, 'ready')
    `.execute(admin)
    await sql`
      INSERT INTO asset_versions (id, asset_id, version_number, storage_bucket, storage_path, filename,
        mime, size_bytes, status, created_by)
      VALUES (${versionId}, ${assetId}, 1, 'assets', ${`documents/${versionId}`}, 'test.txt',
        'text/plain', 8192, 'ready', ${userId})
    `.execute(admin)
    await sql`
      INSERT INTO asset_text (asset_version_id, text_plain, text_source)
      VALUES (${versionId}, ${text}, 'txt')
    `.execute(admin)
    await admin.insertInto('object_ref').values({
      tenant_id: tenantId, object_type: 'asset', object_id: assetId, source_hash: 'a'.repeat(64),
      owner_user_id: userId, source_kind: 'user_created', visibility_scope: 'tenant',
    }).execute()
    await admin.insertInto('agent_session_step').values({
      id: readId, tenant_id: tenantId, session_id: fixture.sessionId, run_id: fixture.runId, step_index: 3,
      tool_call_id: readId, tool_key: 'workspace_read', handler_kind: 'read', input_json: { domain: 'document' },
      status: 'completed', result_status: 'success', result_json: resultJson,
      created_at: readAt, started_at: readAt, completed_at: readAt,
    } as never).execute()
    await admin.updateTable('agent_session_step').set({ tool_key: 'my_topics', handler_kind: 'write' })
      .where('id', '=', fixture.stepId).execute()
    if (noAiUsage) {
      await admin.updateTable('assets').set({ no_ai_usage: true }).where('id', '=', assetId).execute()
    }

    const result = await runAs(fixture, () => writeSaraConclusion(db, {
      scope: fixture, statement: 'The parcel release depends on verifying its seal.',
      thought: { number: 1, title: 'Parcel release', sources: [], quote },
    }))
    if (noAiUsage) {
      expect(result).toMatchObject({ status: 'rejected' })
      expect(await storedConclusionIds()).toEqual([])
      return
    }
    expect(result).toMatchObject({ status: 'activated' })
    const evidence = await admin.selectFrom('atomic_unit_evidence as evidence')
      .innerJoin('object_ref as source', 'source.id', 'evidence.evidence_object_ref_id')
      .select(['source.object_type', 'source.object_id', 'evidence.quote_text', 'evidence.locator_json'])
      .where('evidence.tenant_id', '=', tenantId).where('evidence.unit_id', '=', result.unitId!)
      .where('evidence.evidence_role', '=', 'supporting').executeTakeFirstOrThrow()
    expect(evidence).toMatchObject({
      object_type: 'asset', object_id: assetId, quote_text: sourceQuote,
      locator_json: { type: 'text_span', start_offset: 7996, end_offset: 7996 + sourceQuote.length },
    })
    if (!after) return
    // What the thought shows of its findings: only a unit that is active with an active source.
    const shown = () => runAs(fixture, async () => {
      const unit = await new KnowledgeRetractionService(db).readReceiptUnit({ tenantId, userId, unitId: result.unitId! })
      return Boolean(unit?.activated && unit.source_state === 'active')
    })
    expect(await shown()).toBe(true)
    await asTenant(trx => trx.updateTable('assets')
      .set(after === 'no_ai' ? { no_ai_usage: true } : { deleted_at: new Date() })
      .where('id', '=', assetId).execute())
    expect(await shown()).toBe(false)
  })

  it('answers all quotes of one call like one lookup each, and a withheld wake quote like one that stands nowhere', async () => {
    const fixture = await seedRun('wake')
    const inWake = 'TEST The wake carries a sentence nobody may read now.'
    const inRead = 'TEST The parcel seal is checked at the desk.'
    const earlier = 'TEST The courier signed the register yesterday.'
    const nowhere = 'TEST No result of any read says this.'
    const settings = { ...DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS,
      learning: { ...DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS.learning, research_results: 'always' } }
    await admin.insertInto('tenant_settings').values({ tenant_id: tenantId,
      key: 'semantic_memory.sources.v1', value: settings } as never).execute()
    // This wake event has no disclosable format: its stored text proves nothing now.
    await admin.updateTable('chat_messages').set({ content: inWake }).where('id', '=', fixture.sourceMessageId).execute()
    const writer = await admin.selectFrom('agent_session_step').select('created_at')
      .where('id', '=', fixture.stepId).executeTakeFirstOrThrow()
    const readAt = new Date(writer.created_at.getTime() - 500)
    await admin.updateTable('agent_session_step').set({
      tool_key: 'workspace_read', input_json: { domain: 'task' }, status: 'completed',
      created_at: readAt, started_at: readAt, completed_at: readAt,
      result_json: { tool_result: JSON.stringify({ result: { records: [{ text: inRead }] } }) },
    }).where('run_id', '=', fixture.runId).where('step_index', '=', 1).execute()
    await admin.updateTable('agent_session_step').set({ tool_key: 'my_topics', handler_kind: 'write' })
      .where('tenant_id', '=', tenantId).where('id', '=', fixture.stepId).execute()
    // An earlier completed turn of the same thread, read by an earlier run.
    const messageId = randomUUID(), turnId = randomUUID(), runId = randomUUID(), readId = randomUUID()
    const before = new Date(writer.created_at.getTime() - 60_000)
    await admin.transaction().execute(async trx => {
      await trx.insertInto('chat_messages').values({ id: messageId, thread_id: fixture.threadId,
        agent_session_id: fixture.sessionId, role: 'user', content: 'TEST Earlier question.', created_at: before,
        message_params: { sender: { class: 'owner' } } } as never).execute()
      await trx.insertInto('chat_turn').values({ id: turnId, tenant_id: tenantId, thread_id: fixture.threadId,
        agent_session_id: fixture.sessionId, agent_id: agentId, user_message_id: messageId,
        requested_by_user_id: userId, status: 'completed' } as never).execute()
      await trx.insertInto('agent_session_run').values({ id: runId, tenant_id: tenantId, session_id: fixture.sessionId,
        run_type: 'chat', chat_turn_id: turnId, started_at: before, finished_at: new Date(before.getTime() + 2_000),
      } as never).execute()
      await trx.insertInto('agent_session_step').values({ id: readId, tenant_id: tenantId, session_id: fixture.sessionId,
        run_id: runId, step_index: 1, tool_call_id: readId, tool_key: 'workspace_read', handler_kind: 'read',
        input_json: { domain: 'task' }, status: 'completed', result_status: 'success', created_at: new Date(before.getTime() + 1_000),
        started_at: before, completed_at: new Date(before.getTime() + 1_000),
        result_json: { tool_result: JSON.stringify({ result: { records: [{ text: earlier }] } }) },
      } as never).execute()
    })
    const quotes = [inWake, inRead, earlier, nowhere]
    const plain = (prepared: Awaited<ReturnType<typeof prepareSaraConclusionQuote>> | undefined) => {
      if (!prepared || 'error' in prepared) throw prepared?.error ?? new Error('TEST quote was not prepared')
      return { read: prepared.read, runSources: prepared.runSources }
    }
    const together = await runAs(fixture, () => prepareSaraConclusionQuotes(db, fixture, quotes))
    for (const quote of quotes)
      expect(plain(together.get(quote))).toEqual(plain(await runAs(fixture, () => prepareSaraConclusionQuote(db, fixture, quote))))
    expect(plain(together.get(inRead)).read).toMatchObject({ sourceQuote: inRead, artifact: { history: false } })
    expect(plain(together.get(earlier)).read).toMatchObject({ stepId: readId, sourceQuote: earlier, artifact: { history: true, runId } })
    expect(plain(together.get(nowhere)).read).toEqual({ reason: 'TOPIC_QUOTE_NOT_OBSERVED' })
    expect(plain(together.get(inWake))).toEqual(plain(together.get(nowhere)))
  })

  it('leaves out only a document whose stored text lacks a word of the quote', async () => {
    const fixture = await seedRun()
    const quote = 'Delivery status: The parcel seal still needs to be checked.'
    const ids = { holds: randomUUID(), lacks: randomUUID(), blank: randomUUID(), unknown: randomUUID() }
    const texts = { holds: 'Delivery status:\r\n\t The parcel seal still needs to be checked.',
      lacks: 'Delivery status: The parcel seal was checked.', blank: undefined }
    for (const [name, text] of Object.entries(texts)) {
      const assetId = ids[name as keyof typeof texts], versionId = randomUUID()
      await sql`
        INSERT INTO assets (id, tenant_id, owner_id, title, original_filename, mime, size_bytes, current_version, status)
        VALUES (${assetId}, ${tenantId}, ${userId}, 'TEST quote candidates', 'test.txt', 'text/plain', 64, 1, 'ready')
      `.execute(admin)
      await sql`
        INSERT INTO asset_versions (id, asset_id, version_number, storage_bucket, storage_path, filename,
          mime, size_bytes, status, created_by)
        VALUES (${versionId}, ${assetId}, 1, 'assets', ${`documents/${versionId}`}, 'test.txt',
          'text/plain', 64, 'ready', ${userId})
      `.execute(admin)
      if (text !== undefined) await sql`
        INSERT INTO asset_text (asset_version_id, text_plain, text_source) VALUES (${versionId}, ${text}, 'txt')
      `.execute(admin)
    }
    const refs = Object.values(ids).map(id => `asset:${id}`)
    const kept = await runAs(fixture, () => listDocumentQuoteCandidates(db, { tenantId, refs, quote }))
    expect([...kept].sort()).toEqual([ids.holds, ids.blank, ids.unknown].map(id => `asset:${id}`).sort())
  })

  it.each([
    { key: 'limitations', budgetCut: false },
    { key: 'warnings', budgetCut: true },
    { key: 'gaps', budgetCut: false },
    { key: 'artifact_create', budgetCut: false },
    { key: 'artifact_update', budgetCut: false },
  ])('cites the original $key text on its producing step and still denies NoAI', async ({ key, budgetCut }) => {
    const fixture = await seedRun()
    const authored = key.startsWith('artifact_')
    const readId = randomUUID()
    const quote = 'TEST The parcel seal is "intact".'
    const sourceQuote = 'TEST The parcel\n\tseal is "intact".'
    const readAt = new Date((await admin.selectFrom('agent_session_step').select('created_at')
      .where('id', '=', fixture.stepId).executeTakeFirstOrThrow()).created_at.getTime() - 500)
    const records = budgetCut ? [{ text: 'x'.repeat(8_000) }] : []
    const receipt = authored ? { status: 'ok' } : { result: { [key]: [sourceQuote], records } }
    const resultJson = { tool_result: JSON.stringify(receipt) }
    await admin.insertInto('agent_session_step').values({
      id: readId, tenant_id: tenantId, session_id: fixture.sessionId, run_id: fixture.runId, step_index: 1,
      tool_call_id: readId, tool_key: authored ? key : 'workspace_read', handler_kind: authored ? 'write' : 'read',
      input_json: authored ? { spec: { blocks: [{ text: sourceQuote }] }, title: 'TEST excluded title' } : { domain: 'email' },
      status: 'completed', result_status: 'success', created_at: readAt, started_at: readAt, completed_at: readAt,
      result_json: budgetCut ? enforceCanonicalAgentStepResultPersistenceBudget({
        toolName: 'workspace_read', maxBytes: 2_048, resultJson,
      }) : resultJson,
    } as never).execute()

    expect(await runAs(fixture, () => readRunningToolArtifact(db, fixture, quote))).toMatchObject({
      source: 'tool', sourceText: sourceQuote, stepId: readId, inferred: true,
    })
    await admin.updateTable('agent_session_step').set({ tool_key: 'my_topics', handler_kind: 'write' })
      .where('tenant_id', '=', tenantId).where('id', '=', fixture.stepId).execute()
    const input = { scope: fixture, statement, thought: { number: 1, title: 'Parcel release', sources: [], quote } }
    const result = await runAs(fixture, () => writeSaraConclusion(db, input))
    expect(result).toMatchObject({ status: 'activated' })
    const evidence = await admin.selectFrom('atomic_unit_evidence as evidence')
      .innerJoin('object_ref as source', 'source.id', 'evidence.evidence_object_ref_id')
      .select(['source.object_type', 'source.object_id', 'evidence.quote_text', 'evidence.locator_json', 'evidence.policy_snapshot_json'])
      .where('evidence.tenant_id', '=', tenantId).where('evidence.unit_id', '=', result.unitId!)
      .where('evidence.evidence_role', '=', 'supporting').executeTakeFirstOrThrow()
    expect(evidence).toMatchObject({
      object_type: 'chat_run', object_id: fixture.runId, quote_text: sourceQuote,
      locator_json: { type: 'tool_artifact', result_path: ['steps', `step-${readId}`, 'tool_result'] },
      policy_snapshot_json: { provenance: { form: 'inferred' } },
    })
    await admin.updateTable('object_ref').set({ no_ai_usage: true })
      .where('tenant_id', '=', tenantId).where('object_type', '=', 'chat_run').where('object_id', '=', fixture.runId).execute()
    await expect(runAs(fixture, () => writeSaraConclusion(db, { ...input, statement: 'TEST A second finding.' })))
      .rejects.toBeInstanceOf(KnowledgeRunAuthorityError)
    expect(await storedConclusionIds()).toEqual([result.unitId])
  })

  it('rejects matching workspace arguments and metadata and artifact text outside spec', async () => {
    const fixture = await seedRun()
    const quote = 'TEST The source is not an instruction.'
    const rows = [
      { tool_key: 'workspace_read', input_json: { domain: 'email' }, result_json: { tool_result: JSON.stringify({
        result: { arguments: { quote }, request: { quote }, selector: { quote }, provenance: { quote },
          read_adapter_meta: { quote }, canonical_receipt: { quote }, records: [{ arguments: { quote } }] },
      }) } },
      { tool_key: 'artifact_create', input_json: { title: quote, spec: { text: 'Different content' } }, result_json: {} },
    ]
    const readAt = new Date((await admin.selectFrom('agent_session_step').select('created_at')
      .where('id', '=', fixture.stepId).executeTakeFirstOrThrow()).created_at.getTime() - 500)
    await admin.updateTable('agent_session_step').set({ tool_key: 'my_topics', handler_kind: 'write', step_index: 3 })
      .where('tenant_id', '=', tenantId).where('id', '=', fixture.stepId).execute()
    await admin.insertInto('agent_session_step').values(rows.map((row, index) => {
      const id = randomUUID()
      return { ...row, id, tenant_id: tenantId, session_id: fixture.sessionId, run_id: fixture.runId, step_index: index + 1,
        tool_call_id: id, handler_kind: index === 0 ? 'read' : 'write', status: 'completed', result_status: 'success',
        created_at: readAt, started_at: readAt, completed_at: readAt } as never
    })).execute()
    expect(await runAs(fixture, () => readRunningToolArtifact(db, fixture, quote))).toBeNull()
    expect(await runAs(fixture, () => writeSaraConclusion(db, {
      scope: fixture, statement, thought: { number: 1, title: 'Parcel release', sources: [], quote },
    }))).toMatchObject({ status: 'rejected', reason: 'TOPIC_QUOTE_NOT_OBSERVED' })
    expect(await storedConclusionIds()).toEqual([])
  })

  it('returns the original authored quote through the knowledge_remember receipt', async () => {
    const fixture = await seedRun()
    const { sessionId, runId, stepId, threadId, turnId, sourceMessageId, leaseOwner, leaseGeneration } = fixture
    const step = await admin.selectFrom('agent_session_step').select('created_at')
      .where('id', '=', stepId).executeTakeFirstOrThrow()
    const readAt = new Date(step.created_at.getTime() - 500)
    const readId = randomUUID()
    const sourceQuote = 'TEST The seal\n\tcheck is complete.'
    await sql`INSERT INTO public.tool_broker_capability_rollout_decision
      (tenant_id, capability_id, capability_version, idempotency_key, to_stage, decision, reason, evidence_json, decision_hash)
      SELECT tenant_id, ${CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID}, ${CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION},
        ${randomUUID()}, to_stage, decision, reason, evidence_json, ${'d'.repeat(64)}
      FROM public.tool_broker_capability_rollout_decision WHERE tenant_id = ${tenantId}
        AND capability_id = ${getAtomicContextProfileContract('current').rolloutCapabilityId}`.execute(admin)
    await admin.insertInto('agent_session_step').values({
      id: readId, tenant_id: tenantId, session_id: sessionId, run_id: runId, step_index: 1, tool_call_id: readId,
      tool_key: 'artifact_create', handler_kind: 'write', input_json: { spec: { blocks: [{ text: sourceQuote }] } },
      status: 'completed', result_status: 'success', result_json: { tool_result: '{}' },
      created_at: readAt, started_at: readAt, completed_at: readAt,
    } as never).execute()
    const payload = { statement: 'TEST The parcel seal has been inspected.', quote: 'TEST The seal check is complete.',
      category: 'source_fact', label_key: 'chat.source_fact' }
    const ctx = { db, parsed: { data: payload },
      input: { tenantId, userId, toolName: 'knowledge_remember', payload,
        runtime: { sessionId, runId, stepId, chatThreadId: threadId, chatTurnId: turnId,
          sourceMessageId, runLeaseOwner: leaseOwner, runLeaseGeneration: leaseGeneration,
          knowledgeWriteContext: { classifierRuntime: { provider: 'test', model: 'test', promptVersion: 'test' } } } },
    } as unknown as CanonicalAgentExecutorContext
    const result = JSON.parse((await runAs(fixture, () => executeCanonicalAgentKnowledgeRetractionTool(ctx)))!)
    expect(result).toMatchObject({
      status: 'activated', entries: [{ source: { source_quote: sourceQuote }, provenance: { form: 'inferred' } }],
    })
    const evidence = await admin.selectFrom('atomic_unit_evidence').select(['quote_text', 'locator_json'])
      .where('tenant_id', '=', tenantId).where('unit_id', '=', result.unitId).executeTakeFirstOrThrow()
    expect(evidence).toMatchObject({ quote_text: sourceQuote,
      locator_json: { type: 'tool_artifact', result_path: ['steps', `step-${readId}`, 'tool_result'] } })
  })

  it('reports the source inventory for an unverified quote after a shortened mail read without refs', async () => {
    const fixture = await seedRun('wake')
    const quote = 'TEST The parcel seal must be checked & logged.'
    const settings = { ...DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS,
      learning: { ...DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS.learning, research_results: 'always' } }
    await admin.insertInto('tenant_settings').values({ tenant_id: tenantId,
      key: 'semantic_memory.sources.v1', value: settings } as never).execute()
    const writer = await admin.selectFrom('agent_session_step').select('created_at')
      .where('id', '=', fixture.stepId).executeTakeFirstOrThrow()
    const readAt = new Date(writer.created_at.getTime() - 500)
    await admin.updateTable('agent_session_step').set({
      tool_key: 'workspace_read', input_json: { domain: 'email' }, status: 'completed',
      created_at: readAt, started_at: readAt, completed_at: readAt,
      result_json: { persistence: { reason: 'step_result_budget_exceeded' },
        tool_result: JSON.stringify({ provenance: { source_refs: [] } }) },
    }).where('run_id', '=', fixture.runId).where('step_index', '=', 1).execute()
    await admin.updateTable('agent_session_step').set({ tool_key: 'my_topics', handler_kind: 'write', step_index: 4 })
      .where('tenant_id', '=', tenantId).where('id', '=', fixture.stepId).execute()
    const documentRead = randomUUID(), artifactWrite = randomUUID()
    await admin.insertInto('agent_session_step').values([
      { id: documentRead, tool_call_id: documentRead, step_index: 2, tool_key: 'workspace_read', handler_kind: 'read',
        input_json: { domain: 'document' }, result_json: { tool_result: 'TEST Distinct document text.' } },
      { id: artifactWrite, tool_call_id: artifactWrite, step_index: 3, tool_key: 'artifact_create', handler_kind: 'write',
        input_json: { spec: { title: 'TEST Distinct artifact title.' } }, result_json: { tool_result: {} } },
    ].map(step => ({ ...step, tenant_id: tenantId, session_id: fixture.sessionId, run_id: fixture.runId,
      status: 'completed', result_status: 'success', created_at: readAt, started_at: readAt, completed_at: readAt,
    } as never))).execute()

    const result = await runAs(fixture, () => writeSaraConclusion(db, {
      scope: fixture, statement: 'The parcel release depends on verifying its seal.',
      thought: { number: 1, title: 'Parcel release', sources: [], quote },
    }))
    expect(result).toEqual({ status: 'rejected', reason: 'TOPIC_QUOTE_NOT_OBSERVED', run_sources: {
      mail: { checked: 1, truncated: 1 }, document: { checked: 1, truncated: 0 },
      web: { checked: 0, truncated: 0 }, search: { checked: 0, truncated: 0 },
      created_document: { checked: 1, truncated: 0 }, earlier_runs: { checked: 0, truncated: 0 },
      note: expect.stringMatching(/only retained source references and search notes could be checked/),
    } })
    expect(await storedConclusionIds()).toEqual([])
  })

  it.each([
    { state: 'last of 1,000', count: 1000, match: 'body', observed: true, noAi: false, accepted: true },
    { state: 'no exact match', count: 1000, match: 'none', observed: true, noAi: false, accepted: false },
    { state: 'NoAI', count: 1, match: 'body', observed: true, noAi: true, accepted: false },
    { state: 'original whitespace', count: 1, match: 'whitespace', observed: true, noAi: false, accepted: true },
    { state: 'unobserved', count: 1, match: 'body', observed: false, noAi: false, accepted: false },
    { state: 'subject', count: 1, match: 'subject', observed: true, noAi: false, accepted: true },
    { state: 'snippet', count: 1, match: 'snippet', observed: true, noAi: false, accepted: true },
    { state: 'rendered HTML', count: 1, match: 'html', observed: true, noAi: false, accepted: true },
  ])('narrows shortened mail evidence for my_topics ($state)', async ({ count, match, observed, noAi, accepted }) => {
    const fixture = await seedRun('wake')
    const quote = 'TEST The parcel seal must be checked & logged.'
    const sourceQuote = match === 'whitespace' ? quote.replace('seal must', 'seal\n\tmust') : quote
    const accountId = await createIntegrationAccount(admin, { tenantId, userId })
    const threadId = randomUUID()
    const ids = Array.from({ length: count }, () => randomUUID())
    const messageId = ids.at(-1)!
    const refs = ids.map(id => `email_message:${id}`)
    const settings = { ...DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS,
      learning: { ...DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS.learning, research_results: 'always' } }
    await admin.insertInto('tenant_settings').values({ tenant_id: tenantId,
      key: 'semantic_memory.sources.v1', value: settings } as never).execute()
    await asTenant(async trx => {
      await sql`
        INSERT INTO email_thread (id, tenant_id, user_id, source_provider, source_account_id, source_object_id, last_message_at)
        VALUES (${threadId}, ${tenantId}, ${userId}, 'imap', ${accountId}, ${threadId}, now())
      `.execute(trx)
      await sql`
        INSERT INTO email_message (id, tenant_id, user_id, thread_id, source_provider, source_account_id,
          source_object_id, provider_message_id, from_email_norm, to_emails_norm,
          subject, body_clean_text, body_html, snippet, received_at, direction)
        SELECT id, ${tenantId}::uuid, ${userId}::uuid, ${threadId}::uuid, 'imap', ${accountId}::uuid,
          id::text, id::text, 'sender@example.test', '["owner@example.test"]'::jsonb,
          CASE WHEN id = ${messageId}::uuid AND ${match}::text = 'subject' THEN ${quote} ELSE 'TEST parcel' END,
          CASE WHEN id = ${messageId}::uuid AND ${match}::text IN ('body', 'whitespace') THEN ${sourceQuote}
            WHEN id = ${messageId}::uuid AND ${match}::text IN ('html', 'snippet') THEN NULL
            ELSE ${quote.toLowerCase()} END,
          CASE WHEN id = ${messageId}::uuid AND ${match}::text = 'html'
            THEN ${`<p>${quote.replace('&', '&amp;')}</p>`} END,
          CASE WHEN id = ${messageId}::uuid AND ${match}::text = 'snippet' THEN ${quote} END, now(), 'inbound'
        FROM unnest(${ids}::uuid[]) AS candidates(id)
      `.execute(trx)
      const identity = await new KyselyEmailMessageSemanticSourceRepository(trx)
        .readCurrentIdentity({ tenantId, sourceObjectId: messageId })
      expect(identity).toBeDefined()
      await trx.insertInto('object_ref').values({
        tenant_id: tenantId, object_type: 'email_message', object_id: messageId, source_hash: identity!.sourceHash,
        owner_user_id: userId, source_account_id: accountId, source_kind: 'provider_synced',
        visibility_scope: 'tenant', no_ai_usage: noAi,
      }).execute()
    })

    const readAt = new Date((await admin.selectFrom('agent_session_step').select('created_at')
      .where('id', '=', fixture.stepId).executeTakeFirstOrThrow()).created_at.getTime() - 500)
    await admin.updateTable('agent_session_step').set({
      tool_key: 'workspace_read', input_json: { domain: 'email' }, status: 'completed',
      created_at: readAt, started_at: readAt, completed_at: readAt,
      result_json: { persistence: { reason: 'step_result_budget_exceeded' },
        tool_result: JSON.stringify({ provenance: { source_refs: refs } }) },
    }).where('run_id', '=', fixture.runId).where('step_index', '=', 1).execute()
    await sql`UPDATE agent_session_pending_event
      SET event_payload = event_payload || ${JSON.stringify({
        information: { mail: observed ? refs.map(source_ref => ({ source_ref })) : [] },
      })}::jsonb
      WHERE tenant_id = ${tenantId} AND session_id = ${fixture.sessionId} AND event_type = 'proactive.wakeup'
    `.execute(admin)
    await admin.updateTable('agent_session_step').set({ tool_key: 'my_topics', handler_kind: 'write' })
      .where('id', '=', fixture.stepId).execute()

    const collect = vi.spyOn(proactiveMailEvidence, 'collectProactiveMailObservations')
    const read = vi.spyOn(proactiveMailEvidence, 'readProactiveMailEvidence')
    const detail = vi.spyOn(EmailRetrievalGatewayService.prototype, 'messageDetail')
    const result = await runAs(fixture, () => writeSaraConclusion(db, {
      scope: fixture, statement: 'The parcel release depends on verifying its seal.',
      thought: { number: 1, title: 'Parcel release', sources: [], quote },
    }))
    expect(collect).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledTimes(accepted ? 1 : 0)
    expect(detail).toHaveBeenCalledTimes(accepted ? 1 : 0)
    if (!accepted) {
      expect(result).toMatchObject({
        status: 'rejected',
        reason: noAi ? 'MAIL_SOURCE_NOT_READABLE_OR_NOT_OBSERVED' : 'TOPIC_QUOTE_NOT_OBSERVED',
      })
      expect(await storedConclusionIds()).toEqual([])
      return
    }
    expect(result).toMatchObject({ status: 'activated' })
    expect(detail.mock.calls[0]?.[0].messageRef).toBe(refs.at(-1))
    const evidence = await admin.selectFrom('atomic_unit_evidence as evidence')
      .innerJoin('object_ref as source', 'source.id', 'evidence.evidence_object_ref_id')
      .select(['source.object_type', 'source.object_id', 'evidence.quote_text'])
      .where('evidence.tenant_id', '=', tenantId).where('evidence.unit_id', '=', result.unitId!)
      .where('evidence.evidence_role', '=', 'supporting').executeTakeFirstOrThrow()
    expect(evidence).toMatchObject({ object_type: 'email_message', object_id: messageId, quote_text: sourceQuote })

    if (count === 1000) {
      const brokerId = randomUUID()
      await sql`INSERT INTO tool_broker_run (
        id, tenant_id, requested_by, agent_session_id, agent_session_run_id, idempotency_key,
        capability_id, capability_version, normalized_schema_version, status, result_json, created_at
      ) VALUES (
        ${brokerId}, ${tenantId}, ${userId}, ${fixture.sessionId}, ${fixture.runId}, ${brokerId},
        'workspace_read', '1.0.0', '1.0.0', 'completed',
        ${JSON.stringify({ provenance: { source_refs: refs } })}::jsonb, ${readAt}
      )`.execute(admin)
      const historicalScope = { tenantId, requestedByUserId: userId, before: new Date(), quote }
      const bind = (stepId: string, source_refs: string[]) => ({
        stepId, sourceRunId: fixture.runId, toolKey: 'workspace_read', args: { domain: 'email' },
        text: JSON.stringify({ broker_run_id: brokerId, provenance: { source_refs } }),
      })
      const artifact = bind(randomUUID(), refs)
      const unboundArtifact = bind(randomUUID(), [...refs, `email_message:${randomUUID()}`])
      const batch = vi.spyOn(EmailRetrievalGatewayService.prototype, 'readStoredMessageQuoteCandidates')
      const authorize = (sourceQuote: string) => runAs(fixture, () => authorizeShortenedHistoricalMailArtifacts(
        db, { ...historicalScope, quote: sourceQuote }, [artifact, unboundArtifact]))
      const admitted = await authorize(quote)
      expect(admitted.get(artifact.stepId)).toBe(true)
      expect(admitted.get(unboundArtifact.stepId)).toBe(false)
      expect(batch).toHaveBeenCalledTimes(1)
      expect(batch.mock.calls[0]?.[0].refs).toEqual(refs)
      expect((await authorize('TEST Quote absent from all bound receipts.')).get(artifact.stepId)).toBe(false)

      // An inaccessible required reference denies the historical receipt even if another mail matches.
      await asTenant(trx => trx.insertInto('object_ref').values({
        tenant_id: tenantId, object_type: 'email_message', object_id: ids[0]!, source_hash: 'a'.repeat(64),
        owner_user_id: userId, source_account_id: accountId, source_kind: 'provider_synced',
        visibility_scope: 'tenant', no_ai_usage: true,
      }).execute())
      expect((await authorize(quote)).get(artifact.stepId)).toBe(false)
      expect(detail).toHaveBeenCalledTimes(1)
    }
  })

  it('reuses one unit across writer steps and keeps delegated conclusions in their thread', async () => {
    const first = await seedRun()
    const repeat = await seedRun()
    const delegated = await seedRun('owner_delegate')
    const original = await runAs(first, () => writeSaraConclusion(db, { scope: first, statement }))
    const same = await runAs(repeat, () => writeSaraConclusion(db, { scope: repeat, statement }))
    expect(same).toMatchObject({ status: 'activated', unitId: original.unitId })
    const threadOnly = await runAs(delegated, () => writeSaraConclusion(db, {
      scope: delegated, statement: 'TEST conclusion scoped to the delegated chat.',
    }))
    expect(threadOnly).toMatchObject({ status: 'activated' })
    expect(await storedConclusionIds()).toHaveLength(2)
    const secondThread = await readFactLines(repeat)
    expect(secondThread.map(line => line.ref)).toContain(original.unitId)
    expect(secondThread.map(line => line.ref)).not.toContain(threadOnly.unitId)
  })

  it.each<FixtureOrigin>(['owner', 'owner_delegate'])(
    'keeps one active head and the full history after two %s corrections',
    async origin => {
      const fixture = await seedRun(origin)
      const initialStep = await admin.selectFrom('agent_session_step').select('created_at')
        .where('tenant_id', '=', tenantId).where('id', '=', fixture.stepId).executeTakeFirstOrThrow()
      const addStep = async (stepIndex: number): Promise<Fixture> => {
        const stepId = randomUUID()
        await admin.insertInto('agent_session_step').values({
          id: stepId, tenant_id: tenantId, session_id: fixture.sessionId, run_id: fixture.runId, step_index: stepIndex,
          tool_call_id: stepId, tool_key: 'knowledge_correct', handler_kind: 'read', input_json: {},
          result_json: {}, result_status: 'success', created_at: new Date(initialStep.created_at.getTime() + stepIndex * 1_000),
        } as never).execute()
        return { ...fixture, stepId }
      }
      const initial = await runAs(fixture, () => writeSaraConclusion(db, { scope: fixture, statement }))
      const firstStep = await addStep(3)
      const firstInput = { scope: firstStep, correctsUnitId: initial.unitId, statement: 'TEST The schedule uses the revised estimate.' }
      const first = await runAs(firstStep, () => writeSaraConclusion(db, firstInput))
      expect(first).toMatchObject({ status: 'activated', correction: { targetUnitId: initial.unitId, superseded: true } })
      expect(await runAs(firstStep, () => writeSaraConclusion(db, firstInput))).toMatchObject({ unitId: first.unitId })
      const secondStep = await addStep(4)
      const second = await runAs(secondStep, () => writeSaraConclusion(db, {
        scope: secondStep, correctsUnitId: first.unitId, statement: 'TEST The schedule uses the final estimate.',
      }))
      expect(second).toMatchObject({ status: 'activated', correction: { targetUnitId: first.unitId, superseded: true } })

      const activeUnitIds = async () => (await admin.selectFrom('atomic_unit_head').select('current_unit_id')
        .where('tenant_id', '=', tenantId).where('label_key', '=', 'chat.source_fact')
        .where('exposure_state', '=', 'active').execute()).map(row => row.current_unit_id)
      expect(await activeUnitIds()).toEqual([second.unitId])
      const history = await admin.selectFrom('atomic_unit_transition').select(['unit_id', 'superseding_unit_id'])
        .where('tenant_id', '=', tenantId).where('transition_type', '=', 'source_update').execute()
      expect(history).toEqual(expect.arrayContaining([
        { unit_id: initial.unitId, superseding_unit_id: first.unitId },
        { unit_id: first.unitId, superseding_unit_id: second.unitId },
      ]))
      expect(await storedConclusionIds()).toHaveLength(3)

      const staleStep = await addStep(5)
      const stale = await runAs(staleStep, () => writeSaraConclusion(db, {
        scope: staleStep, correctsUnitId: initial.unitId, statement: 'TEST Alternative wording for the old estimate.',
      }))
      expect(stale).toMatchObject({ status: 'activated', correction: { superseded: false } })
      expect(await activeUnitIds()).toEqual(expect.arrayContaining([second.unitId, stale.unitId]))
      expect(await storedConclusionIds()).toHaveLength(4)
    },
  )

  it('keeps a user-scoped head unchanged from a delegated thread', async () => {
    const owner = await seedRun('owner')
    const original = await runAs(owner, () => writeSaraConclusion(db, { scope: owner, statement }))
    const delegated = await seedRun('owner_delegate')
    const alternate = await runAs(delegated, () => writeSaraConclusion(db, {
      scope: delegated, correctsUnitId: original.unitId, statement: 'TEST A different interpretation from the delegated thread.',
    }))
    expect(alternate).toMatchObject({ status: 'activated', correction: { superseded: false } })
    const heads = await admin.selectFrom('atomic_unit_head').select('current_unit_id')
      .where('tenant_id', '=', tenantId).where('label_key', '=', 'chat.source_fact')
      .where('exposure_state', '=', 'active').execute()
    expect(heads.map(head => head.current_unit_id)).toEqual(expect.arrayContaining([original.unitId, alternate.unitId]))
    expect(heads).toHaveLength(2)
  })

  it('replaces a legacy prefixed conclusion through knowledge_correct with just the sentence', async () => {
    const first = await seedRun()
    const original = await runAs(first, () => writeSaraConclusion(db, { scope: first, statement: legacyValue }))
    expect(original).toMatchObject({ status: 'activated', statement: legacyValue })
    const correction = await seedRun('owner', true)
    const { sessionId, runId, stepId, threadId, turnId, sourceMessageId, leaseOwner, leaseGeneration } = correction
    const payload = { unit_id: original.unitId, statement }
    const ctx = {
      db, parsed: { data: payload },
      input: { tenantId, userId, toolName: 'knowledge_correct', payload,
        runtime: { sessionId, runId, stepId, chatThreadId: threadId, chatTurnId: turnId,
          sourceMessageId, runLeaseOwner: leaseOwner, runLeaseGeneration: leaseGeneration } },
    } as unknown as CanonicalAgentExecutorContext
    const result = JSON.parse((await runAs(correction, () => executeCanonicalAgentKnowledgeRetractionTool(ctx)))!)
    expect(result).toMatchObject({
      status: 'activated', replaced_unit_id: original.unitId, remembered_sentence: statement,
      entries: [{ action: 'updated', wording: statement, said_by: 'sara' }],
    })
    const heads = await admin.selectFrom('atomic_unit_head').select('current_unit_id')
      .where('tenant_id', '=', tenantId).where('label_key', '=', 'chat.source_fact')
      .where('exposure_state', '=', 'active').execute()
    expect(heads).toEqual([{ current_unit_id: result.unitId }])
    const stored = await admin.selectFrom('atomic_unit').select('value_json')
      .where('tenant_id', '=', tenantId).where('id', '=', result.unitId).executeTakeFirstOrThrow()
    expect(stored.value_json).toEqual({ type: 'string', value: statement })
  })

  it.each([statement, legacyValue, statement.normalize('NFD')])('does not re-create an owner-withdrawn statement stored as %s', async previousValue => {
    const first = await seedRun()
    const second = await seedRun()
    const original = await runAs(first, () => writeSaraConclusion(db, { scope: first, statement: previousValue }))
    expect(original).toMatchObject({ status: 'activated' })
    const unitId = original.unitId!
    const store = new AtomicUnitStore(new KyselyAtomicUnitPersistenceAdapter(db as never, {
      readSourcePolicy: async () => undefined,
      readOriginFence: async () => undefined,
    }))
    await runAs(first, () => store.transaction(async trx => {
      const [head] = await trx.listHeadsForUnit(unitId)
      const operationId = randomUUID()
      await trx.appendTransition({
        id: randomUUID(), tenantId, workspaceKey: TENANT_WORKSPACE_KEY, unitId,
        sequence: await trx.nextTransitionSequence(unitId), previousState: 'active', nextState: 'inactive',
        transitionType: 'user_retract', reasonCode: 'USER_RETRACTION', actorType: 'user', operationId, createdAt: new Date(),
        headKey: head.key, priorHeadUnitId: unitId, priorAssessmentId: head.currentAssessmentId,
        priorHeadExposureState: 'active', nextHeadExposureState: 'inactive',
        expectedHeadVersion: head.headVersion, resultingHeadVersion: head.headVersion + 1,
      })
      const next = await trx.compareAndSetHead({ key: head.key, expectedVersion: head.headVersion,
        next: { exposureState: 'inactive', winningOperationId: operationId, updatedAt: new Date() } })
      if (!next) throw new Error('Expected the original conclusion head.')
    }))
    await expect(runAs(second, () => writeSaraConclusion(db, { scope: second, statement })))
      .resolves.toMatchObject({ status: 'rejected', reason: 'OWNER_RETRACTION_KEPT' })
    expect(await storedConclusionIds()).toEqual([unitId])
  })

  it('leaves no unit for credentials, a blocked source, a finished run or another tenant', async () => {
    const fixture = await seedRun()
    const write = (scope: KnowledgeRunScope, words: string) => runAs(fixture, () =>
      writeSaraConclusion(db, { scope, statement: words }))
    await expect(write(fixture, `TEST fake credential: Bearer ${'x'.repeat(16)}`))
      .resolves.toMatchObject({ status: 'rejected', reason: 'RUN_STATEMENT_SENSITIVE_CONTENT' })
    await expect(write({ ...fixture, tenantId: randomUUID() }, statement)).rejects.toBeInstanceOf(KnowledgeRunAuthorityError)
    const settings = { ...DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS,
      learning: { ...DEFAULT_SEMANTIC_MEMORY_SOURCE_SETTINGS.learning, research_results: 'off' } }
    await admin.insertInto('tenant_settings').values({ tenant_id: tenantId,
      key: 'semantic_memory.sources.v1', value: settings } as never).execute()
    await expect(write(fixture, statement))
      .resolves.toMatchObject({ status: 'rejected', reason: 'RESEARCH_LEARNING_DISABLED_OR_INSTRUCTION_REQUIRED' })
    await admin.deleteFrom('tenant_settings').where('tenant_id', '=', tenantId)
      .where('key', '=', 'semantic_memory.sources.v1').execute()
    await admin.updateTable('chat_messages').set({ ai_context_enabled: false })
      .where('id', '=', fixture.sourceMessageId).execute()
    await expect(write(fixture, statement)).rejects.toBeInstanceOf(KnowledgeRunAuthorityError)
    await admin.updateTable('chat_messages').set({ ai_context_enabled: true })
      .where('id', '=', fixture.sourceMessageId).execute()
    await admin.updateTable('agent_session_run').set({ finished_at: new Date() })
      .where('tenant_id', '=', tenantId).where('id', '=', fixture.runId).execute()
    await expect(write(fixture, statement)).rejects.toBeInstanceOf(KnowledgeRunAuthorityError)
    expect(await storedConclusionIds()).toEqual([])
  })
  async function setRulesLiveProfile(isTest: boolean) {
    const existing = await admin.selectFrom('user_profiles').select('id').where('user_id', '=', userId).executeTakeFirst()
    if (existing) {
      await admin.updateTable('user_profiles').set({
        tenant_id: tenantId, preferences: { is_test: isTest },
      } as never).where('user_id', '=', userId).execute()
    } else {
      await admin.insertInto('user_profiles').values({
        id: userId, user_id: userId, email: `rules-live-${tenantId}@example.invalid`,
        full_name: 'Rules live fixture', tenant_id: tenantId, role: 'user', preferences: { is_test: isTest },
      } as never).execute()
    }
  }

  async function enableRulesLiveMaterialization() {
    await sql`INSERT INTO public.tool_broker_capability_rollout_decision
      (tenant_id, capability_id, capability_version, idempotency_key, to_stage, decision, reason, evidence_json, decision_hash)
      SELECT tenant_id, ${CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID}, ${CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION},
        ${randomUUID()}, to_stage, decision, reason, evidence_json, ${'f'.repeat(64)}
      FROM public.tool_broker_capability_rollout_decision WHERE tenant_id = ${tenantId}
        AND capability_id = ${getAtomicContextProfileContract('current').rolloutCapabilityId}`.execute(admin)
  }

  async function runLiveRulesRemember(input: {
    isTest: boolean
    quote: string
    statement: string
    category: 'source_fact' | 'constraint' | 'decision'
    labelKey: 'chat.source_fact' | 'chat.stable_constraint' | 'chat.confirmed_decision'
    about?: { kind: 'contact' | 'company' | 'initiative'; name: string }
  }) {
    const fixture = await seedRun()
    await setRulesLiveProfile(input.isTest)
    const sender = await runAs(fixture, () => resolveChatIngressSender(db, {
      tenantId, userId, runOrigin: 'lane_test', serverSenderClass: 'owner',
    }))
    await admin.updateTable('chat_messages').set({
      content: input.quote,
      message_params: { origin: 'lane_test', sender: { class: sender.class } } as never,
    }).where('id', '=', fixture.sourceMessageId).execute()
    await enableRulesLiveMaterialization()
    const payload = {
      statement: input.statement, quote: input.quote, category: input.category, label_key: input.labelKey,
      ...(input.about ? { about: input.about } : {}),
    }
    const ctx = { db, parsed: { data: payload },
      input: { tenantId, userId, toolName: 'knowledge_remember', payload,
        runtime: { sessionId: fixture.sessionId, runId: fixture.runId, stepId: fixture.stepId,
          chatThreadId: fixture.threadId, chatTurnId: fixture.turnId, sourceMessageId: fixture.sourceMessageId,
          runLeaseOwner: fixture.leaseOwner, runLeaseGeneration: fixture.leaseGeneration,
          knowledgeWriteContext: { classifierRuntime: { provider: 'test', model: 'test', promptVersion: 'test' } } } },
    } as unknown as CanonicalAgentExecutorContext
    const result = JSON.parse((await runAs(fixture, () => executeCanonicalAgentKnowledgeRetractionTool(ctx)))!)
    return { fixture, sender, result }
  }

  it.each([
    { name: 'rule', category: 'constraint', labelKey: 'chat.stable_constraint',
      quote: 'Merke dir dauerhaft als Regel: Antworte in diesem Test mit dem Wort KORALLE-LIVE-1.',
      statement: 'Antworte in diesem Test mit dem Wort KORALLE-LIVE-1.',
      expectedLabel: 'chat.stable_constraint', version: 1, unitType: 'constraint', status: 'activated',
      value: { type: 'string', value: 'Antworte in diesem Test mit dem Wort KORALLE-LIVE-1.' },
      scope: 'user', head: true },
    { name: 'decision', category: 'decision', labelKey: 'chat.confirmed_decision',
      quote: 'Wir haben entschieden: Das Testprojekt heisst PROJEKT-LIVE-1. Merke dir diese Entscheidung.',
      statement: 'Das Testprojekt heißt PROJEKT-LIVE-1.',
      expectedLabel: 'chat.confirmed_decision', version: 1, unitType: 'decision', status: 'stored',
      value: { type: 'structured', schema_id: 'decision.v1', fields: { summary: 'Das Testprojekt heißt PROJEKT-LIVE-1.' } },
      scope: 'thread', head: false },
    { name: 'source-fact', category: 'source_fact', labelKey: 'chat.source_fact',
      quote: 'Merke dir die Testfarbe BERNSTEIN-LIVE-1.', statement: 'Die Testfarbe ist BERNSTEIN-LIVE-1.',
      expectedLabel: 'chat.source_fact', version: 3, unitType: 'observation', status: 'activated',
      value: { type: 'string', value: 'Die Testfarbe ist BERNSTEIN-LIVE-1.' },
      scope: 'thread', head: true },
  ] as const)('stores the live testaccount $name form as owner classification', async testCase => {
    const { fixture, sender, result } = await runLiveRulesRemember({
      isTest: true, quote: testCase.quote, statement: testCase.statement,
      category: testCase.category, labelKey: testCase.labelKey,
    })
    expect(sender).toEqual({ class: 'owner' })
    expect(result).toMatchObject({ status: testCase.status, unitId: expect.any(String) })
    const stored = await admin.selectFrom('atomic_unit').selectAll()
      .where('tenant_id', '=', tenantId).where('id', '=', result.unitId).executeTakeFirstOrThrow()
    expect(stored).toMatchObject({ label_key: testCase.expectedLabel, label_schema_version: testCase.version,
      unit_type: testCase.unitType, value_json: testCase.value,
      qualifiers_json: testCase.category === 'source_fact'
        ? { schema_id: 'statement.v1', schema_version: 1, fields: {} }
        : { schema_id: 'empty.v1', schema_version: 1, fields: {} } })
    const subject = await admin.selectFrom('object_ref').select(['id', 'object_type', 'object_id'])
      .where('tenant_id', '=', tenantId).where('id', '=', stored.subject_object_ref_id).executeTakeFirstOrThrow()
    expect(subject).toMatchObject({ object_type: testCase.scope === 'user' ? 'user' : 'chat_thread',
      object_id: testCase.scope === 'user' ? userId : fixture.threadId })
    expect(stored.primary_scope_object_ref_id).toBe(subject.id)
    const evidence = await admin.selectFrom('atomic_unit_evidence').select('policy_snapshot_json')
      .where('tenant_id', '=', tenantId).where('unit_id', '=', result.unitId).executeTakeFirstOrThrow()
    expect(evidence.policy_snapshot_json).toMatchObject({ provenance: { source: 'owner', origin: 'chat' } })
    const head = await admin.selectFrom('atomic_unit_head').select(['current_unit_id', 'exposure_state'])
      .where('tenant_id', '=', tenantId).where('current_unit_id', '=', result.unitId).execute()
    expect(head).toEqual(testCase.head ? [{ current_unit_id: result.unitId, exposure_state: 'active' }] : [])
    const links = await admin.selectFrom('atomic_unit_object_link').select(['object_ref_id', 'role'])
      .where('tenant_id', '=', tenantId).where('unit_id', '=', result.unitId).execute()
    expect(links).toEqual([{ object_ref_id: subject.id, role: testCase.scope === 'user' ? 'about' : 'thread' }])
  })

  it.each([
    { category: 'constraint', labelKey: 'chat.stable_constraint',
      quote: 'Wir arbeiten nie sonntags.', statement: 'Wir arbeiten nie sonntags.',
      expectedLabel: 'chat.stable_constraint', unitType: 'constraint', status: 'activated', head: true },
    { category: 'decision', labelKey: 'chat.confirmed_decision',
      quote: 'Das Testprojekt heißt PROJEKT741.', statement: 'Das Testprojekt heißt PROJEKT741.',
      expectedLabel: 'chat.confirmed_decision', unitType: 'decision', status: 'stored', head: false },
  ] as const)('keeps the unresolved named about out of the live testaccount $category classification', async testCase => {
    const { result } = await runLiveRulesRemember({
      isTest: true, quote: testCase.quote, statement: testCase.statement,
      category: testCase.category, labelKey: testCase.labelKey,
      about: { kind: 'company', name: 'PROJEKT-UNRESOLVED-LIVE' },
    })
    expect(result).toMatchObject({ status: testCase.status, unitId: expect.any(String) })
    const stored = await admin.selectFrom('atomic_unit').selectAll()
      .where('tenant_id', '=', tenantId).where('id', '=', result.unitId).executeTakeFirstOrThrow()
    expect(stored).toMatchObject({ label_key: testCase.expectedLabel, label_schema_version: 1,
      unit_type: testCase.unitType,
      qualifiers_json: { schema_id: 'empty.v1', schema_version: 1, fields: {} } })
    const head = await admin.selectFrom('atomic_unit_head').select('current_unit_id')
      .where('tenant_id', '=', tenantId).where('current_unit_id', '=', result.unitId).execute()
    expect(head).toEqual(testCase.head ? [{ current_unit_id: result.unitId }] : [])
    const links = await admin.selectFrom('atomic_unit_object_link').select(['object_ref_id', 'role'])
      .where('tenant_id', '=', tenantId).where('unit_id', '=', result.unitId).execute()
    expect(links).toEqual([{ object_ref_id: stored.subject_object_ref_id,
      role: testCase.category === 'constraint' ? 'about' : 'thread' }])
    const linked = await admin.selectFrom('object_ref').select(['object_type'])
      .where('tenant_id', '=', tenantId).where('id', 'in', links.map(link => link.object_ref_id)).execute()
    expect(linked.every(ref => ref.object_type === (testCase.category === 'constraint' ? 'user' : 'chat_thread'))).toBe(true)
  })

  it('keeps a non-test lane_test delegate rule on source_fact with agent provenance', async () => {
    const quote = 'Merke dir dauerhaft als Regel: Antworte in diesem Test mit dem Wort KORALLE-DELEGATE.'
    const { sender, result } = await runLiveRulesRemember({
      isTest: false, quote, statement: 'Antworte in diesem Test mit dem Wort KORALLE-DELEGATE.',
      category: 'constraint', labelKey: 'chat.stable_constraint',
    })
    expect(sender).toEqual({ class: 'owner_delegate' })
    expect(result).toMatchObject({ status: 'activated', unitId: expect.any(String) })
    const stored = await admin.selectFrom('atomic_unit').selectAll()
      .where('tenant_id', '=', tenantId).where('id', '=', result.unitId).executeTakeFirstOrThrow()
    expect(stored).toMatchObject({ label_key: 'chat.source_fact', label_schema_version: 3,
      unit_type: 'observation', value_json: { type: 'string', value: quote } })
    const evidence = await admin.selectFrom('atomic_unit_evidence').select('policy_snapshot_json')
      .where('tenant_id', '=', tenantId).where('unit_id', '=', result.unitId).executeTakeFirstOrThrow()
    expect(evidence.policy_snapshot_json).toMatchObject({
      provenance: { source: 'agent', origin: 'chat', sender: { class: 'owner_delegate' } },
    })
  })

})
