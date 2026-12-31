import { readExactMailContextScope } from '../atomic-units/ExactMailContextSource'
import { EmailRetrievalGatewayService } from '../retrieval/EmailRetrievalGatewayService'
import { PreparedMetadataRecipeService } from '../prepared-metadata/PreparedMetadataRecipeService'
import { EmailSemanticMetadataHandoffService } from '../atomic-units/EmailSemanticMetadataHandoffService'
import { createProductionEmailSemanticSourceAdmissionTrigger } from '../atomic-units/EmailSemanticSourceProductionFactory'
import * as runtimeEnvironment from '../../config/runtimeEnvironment'
import { createHash, randomBytes, randomUUID } from 'node:crypto'

import { sql, type Kysely } from 'kysely'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  hashToolBrokerRolloutDecision,
  KyselyToolBrokerRolloutStore,
} from '../../toolbroker/rollout/ToolBrokerRolloutService'
import {
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY,
  EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
} from '../semantic-memory/sources/EmailAtomicUnitMaterializationIdentity'
import { compileEmailAtomicUnitSemanticCandidates } from './EmailAtomicUnitSemanticCompiler'
import { KyselyEmailAtomicUnitProviderArtifactRepository } from './KyselyEmailAtomicUnitProviderArtifactRepository'
import { TOOL_BROKER_SCORECARD_SCHEMA } from '../../toolbroker/rollout/types'
import type { Database } from '../../config/database'
import { contactService } from '../ContactService'
import {
  createTenantContextTestDb,
  createTestDb,
  ensureTenant,
} from '../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import type { ContactMailExtractionCandidate } from '../atomic-units/ContactMailEnrichmentContracts'
import { AtomicUnitCandidateV1Schema } from '../atomic-units/AtomicUnitTypes'
import { PreparedObjectMetadataService } from '../prepared-metadata/PreparedObjectMetadataService'
import {
  normalizeSemanticSourceAdmissionOverrides,
  normalizeSemanticSourceSelector,
} from '../semantic-memory/admission/SemanticSourceAdmissionContracts'
import { SemanticSourceAdmissionService, createSemanticSourceAdmissionService } from '../semantic-memory/admission/SemanticSourceAdmissionService'
import type { SemanticSourceAdmissionDatabase } from '../semantic-memory/admission/SemanticSourceAdmissionRuleContracts'
import { SemanticSourceAdmissionRuleService } from '../semantic-memory/admission/SemanticSourceAdmissionRuleService'
import {
  deriveEmailThreadIndependenceGroupId,
  deriveEmailThreadGeneration,
  EmailExtractionCandidateSchema,
  EmailSubjectResolutionSchema,
  type EmailExtractionCandidate,
  type EmailSemanticSourceFamily,
} from '../semantic-memory/sources/EmailSemanticSourceContracts'
import { EmailAtomicUnitEvidenceMapper } from '../semantic-memory/sources/EmailAtomicUnitEvidenceMapper'
import { EmailSemanticSourceAdmissionTrigger } from '../semantic-memory/sources/EmailSemanticSourceAdmissionTrigger'
import {
  EmailSemanticSourceRegistrationService,
  type EmailSemanticSourceReaderPort,
} from '../semantic-memory/sources/EmailSemanticSourceRegistrationService'
import { KyselyEmailAttachmentSemanticSourceRepository } from '../semantic-memory/sources/KyselyEmailAttachmentSemanticSourceRepository'
import { KyselyEmailMessageSemanticSourceRepository } from '../semantic-memory/sources/KyselyEmailMessageSemanticSourceRepository'
import { KyselyEmailSemanticSourceRegistrationRepository } from '../semantic-memory/sources/KyselyEmailSemanticSourceRegistrationRepository'
import { KyselyEmailThreadSemanticSourceRepository } from '../semantic-memory/sources/KyselyEmailThreadSemanticSourceRepository'
import {
  PREPARED_ASSET_ALGORITHM_VERSIONS,
  PREPARED_ASSET_CONFIG_VERSIONS,
  PreparedAssetReadinessService,
} from './PreparedAssetReadinessService'
import { GovernedEmailAtomicUnitRuntime } from './GovernedEmailAtomicUnitRuntime'
import { KyselyGovernedEmailAtomicUnitContextRepository } from './KyselyGovernedEmailAtomicUnitContextRepository'
import { KyselyPreparedAtomicUnitEmailExecutionRepository } from './KyselyPreparedAtomicUnitEmailExecutionRepository'
import { KyselyPreparedAtomicUnitEmailSourceRepository } from './KyselyPreparedAtomicUnitEmailSourceRepository'
import {
  MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION,
  type EmailAtomicUnitExtractorPort,
  type PreparedAtomicUnitEmailMaterializationLease,
  type PreparedEmailMaterializationSource,
} from './PreparedAtomicUnitEmailMaterializationPipelineService'
import { PreparedObjectRequirementService } from './PreparedObjectRequirementService'
import { PREPARATION_LANE_REGISTRY_HASH } from './PreparationLaneRegistry'
import {
  createPreparedAtomicUnitEmailProductionPipeline,
  createPreparedAtomicUnitEmailProductionPipelineForDeterministicTest,
} from './PreparedAtomicUnitEmailProductionFactory'
import { PreparedWorkLedgerService } from './PreparedWorkLedgerService'

const managedV2 =
  process.env.SARA_INTEGRATION_TESTS === '1' &&
  process.env.SARA_TEST_DATABASE_IDENTITY === 'sara-local-postgres-test-v1'
    ? describe.sequential
    : describe.skip

const ACTOR_ID = 'cccccccc-cccc-4ccc-8ccc-ccccccccccc3'
const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const claimFenceIdentity = Object.freeze({
  laneRegistryHash: PREPARATION_LANE_REGISTRY_HASH,
})

interface EmailFixture {
  readonly tenantId: string
  readonly accountId: string
  readonly containerId: string
  readonly threadId: string
  readonly messageId: string
  readonly now: Date
}

interface AttachmentFixture {
  readonly attachmentId: string
  readonly assetId: string
  readonly assetVersionId: string
  readonly currentPageId: string
  readonly stalePageId: string
  readonly assetVersionSourceHash: string
}

managedV2('prepared Atomic Unit email production composition', () => {
  let db: Kysely<Database>
  let runtimeDb: Kysely<Database>
  let fixture: EmailFixture
  let cleanupTenantId: string | null = null
  let priorFingerprintWrappingKey: string | undefined
  let priorMetadataLiveFrom: string | undefined

  beforeEach(async () => {
    priorMetadataLiveFrom = process.env.SARA_PREPARED_MAIL_METADATA_LIVE_FROM_UTC
    delete process.env.SARA_PREPARED_MAIL_METADATA_LIVE_FROM_UTC
    priorFingerprintWrappingKey = process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1
    process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1 = randomBytes(32).toString('base64url')
    // Fixture seeding/verification uses the existing isolated admin helper. Productive work
    // retains the tenant-context pool and the runner's restricted sara_app role.
    db = createTestDb()
    runtimeDb = createTenantContextTestDb()
    if (process.env.SARA_INTEGRATION_RUNTIME_ROLE === 'sara_app') {
      const role = await sql<{ role: string }>`SELECT current_user AS role`.execute(runtimeDb)
      expect(role.rows[0]?.role).toBe('sara_app')
    }
    cleanupTenantId = randomUUID()
    fixture = await seedEmailFixture(db, cleanupTenantId)
  })

  afterEach(async () => {
    if (priorMetadataLiveFrom === undefined) delete process.env.SARA_PREPARED_MAIL_METADATA_LIVE_FROM_UTC
    else process.env.SARA_PREPARED_MAIL_METADATA_LIVE_FROM_UTC = priorMetadataLiveFrom
    try {
      if (db && cleanupTenantId) await terminalizeFixturePreparedWork(db, cleanupTenantId)
    } finally {
      try {
        if (runtimeDb) await runtimeDb.destroy()
        if (db) await db.destroy()
      } finally {
        if (priorFingerprintWrappingKey === undefined) {
          delete process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1
        } else {
          process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1 = priorFingerprintWrappingKey
        }
      }
    }
  })

  it('exact-mail context reads canonical completed-turn detail authority under sara_app and denies current privacy/admission/owner drift', async () => {
    await persistIncludeRule(db, fixture, 'email_message')
    await persistIncludeRule(db, fixture, 'email_thread')
    await seedSemanticReplaySource(db, runtimeDb, fixture)
    const queued = await scheduleSource(runtimeDb, fixture, 'email_message', fixture.messageId)
    const lease = await claim(db, fixture.tenantId, queued.preparedJobId)
    const processed = await runAsFixtureWorker(fixture, () =>
      createPreparedAtomicUnitEmailProductionPipelineForDeterministicTest(runtimeDb, semanticReplayExtractor(db, fixture)).executeClaimed(lease))
    expect(processed).toMatchObject({ outcome: 'processed_with_units' })
    const [agent, thread, session, run, turn, message, final, step] = Array.from({length:8},()=>randomUUID())
    await sql`INSERT INTO agent(id,tenant_id,name,role,agent_key,display_name)
      VALUES(${agent}::uuid,${fixture.tenantId}::uuid,'isolated context fixture','communicator',${agent},'Isolated')`.execute(db)
    await sql`INSERT INTO chat_threads(id,tenant_id,owner_user_id,visibility)
      VALUES(${thread}::uuid,${fixture.tenantId}::uuid,${ACTOR_ID}::uuid,'private')`.execute(db)
    await sql`INSERT INTO agent_session(id,tenant_id,session_type,source_entity_type,source_entity_id,agent_id)
      VALUES(${session}::uuid,${fixture.tenantId}::uuid,'chat','chat_thread',${thread}::uuid,${agent}::uuid)`.execute(db)
    await sql`INSERT INTO agent_session_run(id,tenant_id,session_id)
      VALUES(${run}::uuid,${fixture.tenantId}::uuid,${session}::uuid)`.execute(db)
    await sql`INSERT INTO chat_messages(id,thread_id,role,content,agent_session_id,agent_session_run_id,created_at)
      VALUES(${message}::uuid,${thread}::uuid,'user','Synthetic exact mail question',${session}::uuid,NULL,now()-interval '1 minute'),
        (${final}::uuid,${thread}::uuid,'assistant','Synthetic final',${session}::uuid,${run}::uuid,now())`.execute(db)
    await sql`INSERT INTO chat_turn(id,tenant_id,thread_id,user_message_id,requested_by_user_id,agent_id,
      agent_session_id,active_run_id,final_message_id,status)
      VALUES(${turn}::uuid,${fixture.tenantId}::uuid,${thread}::uuid,${message}::uuid,${ACTOR_ID}::uuid,
        ${agent}::uuid,${session}::uuid,NULL,${final}::uuid,'completed')`.execute(db)
    await db.updateTable('agent_session_run').set({chat_turn_id:turn}).where('id','=',run).execute()
    await db.updateTable('chat_threads').set({last_agent_run_id:run,last_agent_session_id:session}).where('id','=',thread).execute()
    const gateway = new EmailRetrievalGatewayService(runtimeDb)
    const detail = await runAsFixtureWorker(fixture,()=>gateway.messageDetail({tenantId:fixture.tenantId,userId:ACTOR_ID,messageRef:'email_message:'+fixture.messageId}))
    expect(detail.message?.body_source).toBe('body_clean_text')
    expect(detail.disclosure_receipt).toBeTruthy()
    const result = {result:{records:[detail.message],provenance:{source_refs:[detail.message!.ref]},
      read_adapter_meta:{query_shape:detail.executed_shape,disclosure_receipt:detail.disclosure_receipt}}}
    await db.insertInto('agent_session_step').values({id:step,tenant_id:fixture.tenantId,session_id:session,run_id:run,
      step_index:1,tool_call_id:'exact-detail',tool_key:'workspace_read',handler_kind:'tool',status:'completed',result_status:'success',
      normalized_input_json:{domain:'email',read_mode:'detail',record_ref:detail.message!.ref},input_json:{},
      result_json:{tool_result:JSON.stringify(result)}} as never).execute()
    const read = () => runAsFixtureWorker(fixture,()=>readExactMailContextScope(runtimeDb,{tenantId:fixture.tenantId,userId:ACTOR_ID,threadId:thread,runId:run}))
    const contextRole = await runAsFixtureWorker(fixture,()=>sql<{role:string;platform:boolean}>`SELECT current_user AS role,app_is_platform_admin() AS platform`.execute(runtimeDb))
    expect(contextRole.rows).toEqual([{role:'sara_app',platform:false}]); console.info('canonical exact-mail context role',contextRole.rows[0])
    const scope = await read()
    expect(scope?.sources).toHaveLength(1)
    expect(scope?.subject_ids.length).toBeGreaterThan(0)
    const ref = scope!.sources[0]!
    await db.updateTable('integration_account').set({status:'revoked'}).where('id','=',fixture.accountId).execute()
    expect(await read()).toBeNull()
    await db.updateTable('integration_account').set({status:'active'}).where('id','=',fixture.accountId).execute()
    expect(await read()).not.toBeNull()
    await db.updateTable('object_ref').set({no_ai_usage:true}).where('id','=',ref.object_ref_id).execute()
    expect(await read()).toBeNull()
    await db.updateTable('object_ref').set({no_ai_usage:false}).where('id','=',ref.object_ref_id).execute()
    // Re-read a new receipt after the privacy revision, then prove the canonical policy owner.
    const refreshed = await runAsFixtureWorker(fixture,()=>gateway.messageDetail({tenantId:fixture.tenantId,userId:ACTOR_ID,messageRef:detail.message!.ref}))
    await db.updateTable('agent_session_step').set({result_json:{tool_result:JSON.stringify({result:{records:[refreshed.message],
      provenance:{source_refs:[refreshed.message!.ref]},read_adapter_meta:{query_shape:refreshed.executed_shape,disclosure_receipt:refreshed.disclosure_receipt}}})}}).where('id','=',step).execute()
    expect(await read()).not.toBeNull()
    await persistIncludeRule(db,fixture,'email_message',{expectedRevision:1,enabled:false})
    expect(await read()).toBeNull()
    await db.updateTable('agent_session_step').set({result_status:'error'}).where('id','=',step).execute()
    expect(await read()).toBeNull()
  })

  it('metadata handoff creates both current generations after a canonical hash advance without rehashing', async () => {
    await db.updateTable('email_message').set({ gate_state: 'done' }).where('id', '=', fixture.messageId).execute()
    await db.insertInto('email_qualification').values({ tenant_id: fixture.tenantId, email_id: fixture.messageId,
      config_version: 'handoff-test', config_hash: HASH_A, gate_decision: 'keep_normal' }).execute()
    await persistIncludeRule(db, fixture, 'email_message')
    const dispatch = () => runAsFixtureWorker(fixture, () => createProductionEmailSemanticSourceAdmissionTrigger(runtimeDb)
      .dispatch({ tenantId: fixture.tenantId, sourceFamily: 'email_message', sourceObjectId: fixture.messageId }))
    expect((await dispatch()).status).toBe('queued')
    const first = await registerSource(runtimeDb, 'email_message', fixture.tenantId, fixture.messageId)
    await db.updateTable('email_message').set({ body_hash: HASH_B,
      updated_at: new Date(fixture.now.getTime() + 1000) }).where('id', '=', fixture.messageId).execute()
    expect((await dispatch()).status).toBe('queued')
    const current = await db.selectFrom('object_ref').selectAll().where('id', '=', first.objectRef.id).executeTakeFirstOrThrow()
    expect(current.source_hash).not.toBe(first.objectRef.sourceHash)
    expect(current.source_version).toBe(first.objectRef.sourceVersion + 1)
    const requirements = await db.selectFrom('prepared_object_requirement').selectAll()
      .where('object_ref_id', '=', current.id).where('is_current', '=', true).execute()
    expect(requirements.map(row => row.requirement_key).sort()).toEqual(['atomic_units', 'metadata'])
    expect(requirements.every(row => row.source_hash === current.source_hash)).toBe(true)
    const before = await db.selectFrom('object_enrichment_job').select('id').where('object_ref_id', '=', current.id).execute()
    expect((await dispatch()).status).toBe('queued')
    expect(await db.selectFrom('object_enrichment_job').select('id').where('object_ref_id', '=', current.id).execute()).toEqual(before)
    expect(await db.selectFrom('object_ref').select(['source_hash', 'source_version']).where('id', '=', current.id).executeTakeFirstOrThrow())
      .toEqual({ source_hash: current.source_hash, source_version: current.source_version })
    const jobs = await db.selectFrom('object_enrichment_job as job').innerJoin('object_enrichment_recipe as recipe', 'recipe.id', 'job.recipe_id')
      .select(['recipe.recipe_key', 'recipe.prompt_layer', 'recipe.model_profile_key'])
      .where('job.object_ref_id', '=', current.id).execute()
    expect(jobs.length).toBe(2)
    expect(jobs.every(row => row.recipe_key === 'deterministic.object_ref_v1' && row.prompt_layer === 'deterministic' && row.model_profile_key === null)).toBe(true)
  })

  it('metadata handoff activates through a normal current atomic claim retry after discovery drained', async () => {
    if (process.env.SARA_INTEGRATION_RUNTIME_ROLE === 'sara_app') {
      const identity = await runAsFixtureWorker(fixture, () => sql<{ role: string; platform_admin: boolean;
        select_grant: boolean; update_grant: boolean; update_policy: string; select_visible: number }>`
        SELECT current_user AS role, public.app_is_platform_admin() AS platform_admin,
          has_table_privilege(current_user, 'public.object_enrichment_recipe', 'SELECT') AS select_grant,
          has_table_privilege(current_user, 'public.object_enrichment_recipe', 'UPDATE') AS update_grant,
          (SELECT qual FROM pg_policies WHERE schemaname='public' AND tablename='object_enrichment_recipe'
            AND policyname='sara_app_sensitive_global_update') AS update_policy,
          (SELECT count(*)::int FROM object_enrichment_recipe WHERE recipe_key='deterministic.object_ref_v1' AND is_active) AS select_visible
      `.execute(runtimeDb))
      expect(identity.rows[0]).toMatchObject({ role: 'sara_app', platform_admin: false,
        select_grant: true, update_grant: true, select_visible: 1 })
      expect(identity.rows[0].update_policy).toContain('app_is_platform_admin()')
      console.info('metadata handoff worker authority', identity.rows[0])
    }
    await db.updateTable('email_message').set({ direction: 'outbound' }).where('id', '=', fixture.messageId).execute()
    await persistIncludeRule(db, fixture, 'email_message')
    const queued = await scheduleSource(runtimeDb, fixture, 'email_message', fixture.messageId)
    const lease = await claim(db, fixture.tenantId, queued.preparedJobId)
    expect(await db.selectFrom('object_enrichment_job').select('id').where('tenant_id', '=', fixture.tenantId).execute()).toHaveLength(0)
    const read = () => runAsFixtureWorker(fixture, () => new KyselyPreparedAtomicUnitEmailSourceRepository(runtimeDb).loadClaimed(lease))
    expect(await read()).not.toBeNull()
    expect(await read()).not.toBeNull()
    const jobs = await db.selectFrom('object_enrichment_job').selectAll().where('tenant_id', '=', fixture.tenantId).execute()
    expect(jobs).toHaveLength(1)
    expect(jobs[0].prepared_job_id).toBeTruthy()
    expect(jobs[0].priority).toBe(60)
    const dependency = await db.selectFrom('prepared_job as work')
      .innerJoin('prepared_object_requirement as requirement', 'requirement.id', 'work.requirement_id')
      .select(['work.priority_class', 'requirement.priority_class as requirement_priority'])
      .where('work.id', '=', jobs[0].prepared_job_id!).executeTakeFirstOrThrow()
    expect(dependency).toEqual({ priority_class: 'p2', requirement_priority: 'p2' })
  })

  it.each(['stale_hash', 'stale_version', 'canonical_drift', 'no_ai', 'deleted', 'gate_pending', 'gate_drop', 'gate_quarantine', 'gate_review', 'gate_bulk', 'policy_denied', 'cutoff', 'wrong_lease', 'expired_lease'] as const)(
    'metadata handoff refuses %s without creating derivative work', async (kind) => {
      process.env.SARA_PREPARED_MAIL_METADATA_LIVE_FROM_UTC = new Date(fixture.now.getTime() - 1000).toISOString()
      await db.updateTable('email_message').set({ direction: kind.startsWith('gate_') ? 'inbound' : 'outbound',
        gate_state: kind === 'gate_pending' ? 'pending' : 'done' }).where('id', '=', fixture.messageId).execute()
      if (kind.startsWith('gate_') && kind !== 'gate_pending') {
        await db.insertInto('email_qualification').values({ tenant_id: fixture.tenantId, email_id: fixture.messageId,
          config_version: 'handoff-test', config_hash: HASH_A,
          gate_decision: kind === 'gate_drop' ? 'drop' : kind === 'gate_quarantine' ? 'quarantine' : kind === 'gate_review' ? 'review_fallback' : 'keep_normal',
          mailbox_context_json: sql`${JSON.stringify({ bulk_band: kind === 'gate_bulk' ? 'bulk' : 'personal' })}::jsonb` }).execute()
      }
      await persistIncludeRule(db, fixture, 'email_message')
      const registered = await registerSource(runtimeDb, 'email_message', fixture.tenantId, fixture.messageId)
      const admitted = await createSemanticSourceAdmissionService(db).read({ tenantId: fixture.tenantId, objectRefId: registered.objectRef.id })
      const input = { tenantId: fixture.tenantId, objectRefId: registered.objectRef.id, objectId: fixture.messageId,
        sourceHash: registered.objectRef.sourceHash, sourceVersion: registered.objectRef.sourceVersion,
        policyRevision: admitted!.policyRevision, policyHash: admitted!.policyHash, priorityClass: 'p2' as const,
        lease: undefined as undefined | PreparedAtomicUnitEmailMaterializationLease }
      if (kind === 'canonical_drift') await db.updateTable('email_message').set({ body_hash: HASH_B }).where('id', '=', fixture.messageId).execute()
      if (kind === 'stale_hash') input.sourceHash = HASH_B
      if (kind === 'stale_version') input.sourceVersion++
      if (kind === 'no_ai') await db.updateTable('object_ref').set({ no_ai_usage: true }).where('id', '=', input.objectRefId).execute()
      if (kind === 'deleted') await db.updateTable('email_message').set({ deleted_at: fixture.now }).where('id', '=', fixture.messageId).execute()
      if (kind === 'policy_denied') await persistIncludeRule(db, fixture, 'email_message', { expectedRevision: 1, enabled: false })
      let runtimeSpy: ReturnType<typeof vi.spyOn> | undefined
      const priorCutoff = process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
      if (kind === 'cutoff') {
        runtimeSpy = vi.spyOn(runtimeEnvironment, 'getCapturedRuntimeEnvironmentIfPresent').mockReturnValue('demo')
        process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = new Date(fixture.now.getTime() + 1000).toISOString()
      }
      if (kind === 'wrong_lease' || kind === 'expired_lease') {
        const queued = await scheduleSource(runtimeDb, fixture, 'email_message', fixture.messageId)
        input.lease = await claim(db, fixture.tenantId, queued.preparedJobId)
        if (kind === 'wrong_lease') input.lease = { ...input.lease, leaseGeneration: input.lease.leaseGeneration + 1 }
        else await db.updateTable('prepared_job').set({ lease_until: new Date(0) }).where('id', '=', input.lease.preparedJobId).execute()
      }
      try {
        expect(await runAsFixtureWorker(fixture, () => new EmailSemanticMetadataHandoffService(runtimeDb).ensure(input))).toBe(false)
        expect(await db.selectFrom('object_enrichment_job').select('id').where('tenant_id', '=', fixture.tenantId).execute()).toHaveLength(0)
      } finally {
        runtimeSpy?.mockRestore()
        if (priorCutoff === undefined) delete process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
        else process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC = priorCutoff
      }
    })

  it('metadata handoff refuses a mismatched persisted source-job bridge on retry', async () => {
    await db.updateTable('email_message').set({ direction: 'outbound' }).where('id', '=', fixture.messageId).execute()
    await persistIncludeRule(db, fixture, 'email_message')
    const queued = await scheduleSource(runtimeDb, fixture, 'email_message', fixture.messageId)
    const lease = await claim(db, fixture.tenantId, queued.preparedJobId)
    const read = () => runAsFixtureWorker(fixture, () => new KyselyPreparedAtomicUnitEmailSourceRepository(runtimeDb).loadClaimed(lease))
    expect(await read()).not.toBeNull()
    await db.updateTable('object_enrichment_job').set({ prepared_job_id: queued.preparedJobId })
      .where('tenant_id', '=', fixture.tenantId).execute()
    await expect(read()).rejects.toThrow('EMAIL_METADATA_HANDOFF_GENERATION_DRIFT')
    const jobs = await db.selectFrom('object_enrichment_job').select('id').where('tenant_id', '=', fixture.tenantId).execute()
    expect(jobs).toHaveLength(1)
  })

  it('metadata handoff rolls back derivative writes if policy drifts after enqueue', async () => {
    await db.updateTable('email_message').set({ direction: 'outbound' }).where('id', '=', fixture.messageId).execute()
    await persistIncludeRule(db, fixture, 'email_message')
    const registered = await registerSource(runtimeDb, 'email_message', fixture.tenantId, fixture.messageId)
    const admitted = await createSemanticSourceAdmissionService(db).read({ tenantId: fixture.tenantId, objectRefId: registered.objectRef.id })
    const originalRead = SemanticSourceAdmissionService.prototype.read
    let reads = 0
    const drift = vi.spyOn(SemanticSourceAdmissionService.prototype, 'read').mockImplementation(async function (input) {
      const result = await originalRead.call(this, input)
      return ++reads === 2 && result ? { ...result, admitted: false } : result
    })
    try {
      await expect(runAsFixtureWorker(fixture, () => new EmailSemanticMetadataHandoffService(runtimeDb).ensure({
        tenantId: fixture.tenantId, objectRefId: registered.objectRef.id, objectId: fixture.messageId,
        sourceHash: registered.objectRef.sourceHash, sourceVersion: registered.objectRef.sourceVersion,
        policyRevision: admitted!.policyRevision, policyHash: admitted!.policyHash, priorityClass: 'p2' as const,
      }))).rejects.toThrow('EMAIL_METADATA_HANDOFF_GENERATION_DRIFT')
      for (const table of ['object_enrichment_job', 'prepared_job', 'prepared_object_requirement'] as const) {
        expect(await db.selectFrom(table).select('id').where('tenant_id', '=', fixture.tenantId).execute()).toHaveLength(0)
      }
    } finally { drift.mockRestore() }
  })

  it.each(['cancelled', 'pending'] as const)('metadata handoff leaves old %s and disabled-agentic generations untouched while preparing the current hash', async (oldStatus) => {
    await db.updateTable('email_message').set({ direction: 'outbound' }).where('id', '=', fixture.messageId).execute()
    await persistIncludeRule(db, fixture, 'email_message')
    const trigger = createProductionEmailSemanticSourceAdmissionTrigger(runtimeDb)
    expect((await runAsFixtureWorker(fixture, () => trigger.dispatch({ tenantId: fixture.tenantId,
      sourceFamily: 'email_message', sourceObjectId: fixture.messageId }))).status).toBe('queued')
    const oldRef = await db.selectFrom('object_ref').selectAll().where('tenant_id', '=', fixture.tenantId)
      .where('object_type', '=', 'email_message').where('object_id', '=', fixture.messageId).executeTakeFirstOrThrow()
    const oldJob = await db.selectFrom('object_enrichment_job').selectAll().where('object_ref_id', '=', oldRef.id).executeTakeFirstOrThrow()
    const agentic = await runAsFixtureWorker(fixture, () => new PreparedMetadataRecipeService(runtimeDb).enqueueRecipeJob({
      tenantId: fixture.tenantId, objectRef: oldRef, recipeKey: 'agentic.deep_object_review_v1', priority: 80 }))
    expect(agentic.disabledSkipReason).toBe('PREPARED_OBJECTS_AGENTIC_ENABLED=false')
    await db.updateTable('email_message').set({ body_hash: HASH_B, updated_at: new Date(fixture.now.getTime() + 1000) })
      .where('id', '=', fixture.messageId).execute()
    const current = await scheduleSource(runtimeDb, fixture, 'email_message', fixture.messageId)
    await db.updateTable('prepared_job').set({ status: oldStatus, priority_class: 'p5',
      error_json: oldStatus === 'cancelled' ? { code: 'SEMANTIC_SOURCE_POLICY_GENERATION_INVALIDATED' } : null })
      .where('id', '=', oldJob.prepared_job_id!).execute()
    if (oldStatus === 'pending') {
      const oldWork = await db.selectFrom('prepared_job').select('requirement_id').where('id', '=', oldJob.prepared_job_id!).executeTakeFirstOrThrow()
      await db.updateTable('prepared_object_requirement').set({ is_current: true, state: 'pending', policy_status: 'allowed', priority_class: 'p5' })
        .where('id', '=', oldWork.requirement_id!).execute()
    }
    const lease = await claim(db, fixture.tenantId, current.preparedJobId)
    expect(await runAsFixtureWorker(fixture, () => new KyselyPreparedAtomicUnitEmailSourceRepository(runtimeDb).loadClaimed(lease))).not.toBeNull()
    const ref = await db.selectFrom('object_ref').selectAll().where('id', '=', oldRef.id).executeTakeFirstOrThrow()
    expect(ref.source_hash).not.toBe(oldRef.source_hash)
    const requirements = await db.selectFrom('prepared_object_requirement').selectAll().where('object_ref_id', '=', ref.id)
      .where('is_current', '=', true).execute()
    expect(requirements.map(row => row.requirement_key).sort()).toEqual(['atomic_units', 'metadata'])
    expect(requirements.every(row => row.source_hash === ref.source_hash)).toBe(true)
    expect(await db.selectFrom('prepared_job').select(['status', 'source_hash', 'priority_class', 'error_json']).where('id', '=', oldJob.prepared_job_id!).executeTakeFirstOrThrow())
      .toMatchObject({ status: oldStatus, source_hash: oldRef.source_hash, priority_class: 'p5',
        error_json: oldStatus === 'cancelled' ? { code: 'SEMANTIC_SOURCE_POLICY_GENERATION_INVALIDATED' } : null })
    expect(await db.selectFrom('object_enrichment_job').select(['status', 'skip_reason']).where('id', '=', agentic.jobId!).executeTakeFirstOrThrow())
      .toMatchObject({ status: 'skipped', skip_reason: 'PREPARED_OBJECTS_AGENTIC_ENABLED=false' })
  })

  it.each(['p2', 'p4', 'p5', 'already_urgent'] as const)(
    'metadata handoff transfers admitted priority %s without refreshing arrival, retry timing, attempts or age', async (mode) => {
      await db.updateTable('email_message').set({ direction: 'outbound' }).where('id', '=', fixture.messageId).execute()
      await persistIncludeRule(db, fixture, 'email_message')
      const queued = await scheduleSource(runtimeDb, fixture, 'email_message', fixture.messageId)
      const lease = await claim(db, fixture.tenantId, queued.preparedJobId)
      const read = () => runAsFixtureWorker(fixture, () => new KyselyPreparedAtomicUnitEmailSourceRepository(runtimeDb).loadClaimed(lease))
      expect(await read()).not.toBeNull()
      const metadata = await db.selectFrom('object_enrichment_job').selectAll().where('tenant_id', '=', fixture.tenantId).executeTakeFirstOrThrow()
      const work = await db.selectFrom('prepared_job').selectAll().where('id', '=', metadata.prepared_job_id!).executeTakeFirstOrThrow()
      const inherited = mode === 'already_urgent' ? 'p2' : mode
      const original = mode === 'already_urgent' ? 'p1' : 'p5'
      await db.updateTable('prepared_job').set({ priority_class: inherited }).where('id', '=', queued.preparedJobId).execute()
      await db.updateTable('prepared_job').set({ priority_class: original, status: mode === 'p4' ? 'retry_scheduled' : 'pending',
        created_at: new Date(fixture.now.getTime() - 48 * 3600_000), run_after: new Date(fixture.now.getTime() - 60_000), attempt: 1 })
        .where('id', '=', work.id).execute()
      await db.updateTable('prepared_object_requirement').set({ priority_class: original }).where('id', '=', work.requirement_id!).execute()
      await db.updateTable('object_enrichment_job').set({ priority: mode === 'already_urgent' ? 30 : 120 }).where('id', '=', metadata.id).execute()
      const before = await db.selectFrom('prepared_job').select(['created_at', 'run_after', 'attempt']).where('id', '=', work.id).executeTakeFirstOrThrow()
      expect(await read()).not.toBeNull()
      const expected = mode === 'already_urgent' ? 'p1' : mode
      expect(await db.selectFrom('prepared_job').select(['priority_class', 'created_at', 'run_after', 'attempt']).where('id', '=', work.id).executeTakeFirstOrThrow())
        .toEqual({ priority_class: expected, ...before })
      expect(await db.selectFrom('prepared_object_requirement').select('priority_class').where('id', '=', work.requirement_id!).executeTakeFirstOrThrow())
        .toEqual({ priority_class: expected })
      expect(await db.selectFrom('object_enrichment_job').select('priority').where('id', '=', metadata.id).executeTakeFirstOrThrow())
        .toEqual({ priority: mode === 'already_urgent' ? 30 : mode === 'p2' ? 60 : mode === 'p4' ? 100 : 120 })
    })

  it('metadata handoff does not promote an existing prerequisite using an expired atomic lease', async () => {
    process.env.SARA_PREPARED_MAIL_METADATA_LIVE_FROM_UTC = new Date(fixture.now.getTime() - 1000).toISOString()
    await db.updateTable('email_message').set({ direction: 'outbound' }).where('id', '=', fixture.messageId).execute()
    await persistIncludeRule(db, fixture, 'email_message')
    const queued = await scheduleSource(runtimeDb, fixture, 'email_message', fixture.messageId)
    const lease = await claim(db, fixture.tenantId, queued.preparedJobId)
    const loaded = await runAsFixtureWorker(fixture, () => new KyselyPreparedAtomicUnitEmailSourceRepository(runtimeDb).loadClaimed(lease))
    const job = await db.selectFrom('object_enrichment_job').selectAll().where('tenant_id', '=', fixture.tenantId).executeTakeFirstOrThrow()
    await db.updateTable('prepared_job').set({ priority_class: 'p5' }).where('id', '=', job.prepared_job_id!).execute()
    await db.updateTable('prepared_job').set({ lease_until: new Date(0) }).where('id', '=', queued.preparedJobId).execute()
    const generation = loaded!.sourceGeneration
    expect(await runAsFixtureWorker(fixture, () => new EmailSemanticMetadataHandoffService(runtimeDb).ensure({
      tenantId: fixture.tenantId, objectRefId: generation.objectRefId, objectId: fixture.messageId,
      sourceHash: generation.sourceHash, sourceVersion: Number(generation.sourceVersion),
      policyRevision: generation.admissionPolicyRevision, policyHash: generation.admissionPolicyHash, lease,
    }))).toBe(false)
    expect(await db.selectFrom('prepared_job').select('priority_class').where('id', '=', job.prepared_job_id!).executeTakeFirstOrThrow())
      .toEqual({ priority_class: 'p5' })
  })

  it('metadata handoff refuses to reopen a cancelled current-input bridge', async () => {
    await db.updateTable('email_message').set({ direction: 'outbound' }).where('id', '=', fixture.messageId).execute()
    await persistIncludeRule(db, fixture, 'email_message')
    const queued = await scheduleSource(runtimeDb, fixture, 'email_message', fixture.messageId)
    const lease = await claim(db, fixture.tenantId, queued.preparedJobId)
    const read = () => runAsFixtureWorker(fixture, () => new KyselyPreparedAtomicUnitEmailSourceRepository(runtimeDb).loadClaimed(lease))
    expect(await read()).not.toBeNull()
    const job = await db.selectFrom('object_enrichment_job').selectAll().where('tenant_id', '=', fixture.tenantId).executeTakeFirstOrThrow()
    await db.updateTable('prepared_job').set({ status: 'cancelled', error_json: { code: 'SEMANTIC_SOURCE_POLICY_GENERATION_INVALIDATED' } })
      .where('id', '=', job.prepared_job_id!).execute()
    await expect(read()).rejects.toThrow('EMAIL_METADATA_HANDOFF_GENERATION_DRIFT')
    expect(await db.selectFrom('prepared_job').select('status').where('id', '=', job.prepared_job_id!).executeTakeFirstOrThrow()).toEqual({ status: 'cancelled' })
    expect(await db.selectFrom('object_enrichment_job').select('id').where('tenant_id', '=', fixture.tenantId).execute()).toHaveLength(1)
  })

  it('metadata handoff rejects a forged initial priority outside the producer P2 contract', async () => {
    await db.updateTable('email_message').set({ direction: 'outbound' }).where('id', '=', fixture.messageId).execute()
    await persistIncludeRule(db, fixture, 'email_message')
    const registered = await registerSource(runtimeDb, 'email_message', fixture.tenantId, fixture.messageId)
    const admitted = await createSemanticSourceAdmissionService(db).read({ tenantId: fixture.tenantId, objectRefId: registered.objectRef.id })
    expect(await runAsFixtureWorker(fixture, () => new EmailSemanticMetadataHandoffService(runtimeDb).ensure({
      tenantId: fixture.tenantId, objectRefId: registered.objectRef.id, objectId: fixture.messageId,
      sourceHash: registered.objectRef.sourceHash, sourceVersion: registered.objectRef.sourceVersion,
      policyRevision: admitted!.policyRevision, policyHash: admitted!.policyHash, priorityClass: 'p0' as never,
    }))).toBe(false)
    expect(await db.selectFrom('object_enrichment_job').select('id').where('tenant_id', '=', fixture.tenantId).execute()).toHaveLength(0)
  })

  it('metadata handoff and a concurrent canonical metadata claim finish without a source/work deadlock', async () => {
    await db.updateTable('email_message').set({ direction: 'outbound' }).where('id', '=', fixture.messageId).execute()
    await persistIncludeRule(db, fixture, 'email_message')
    const queued = await scheduleSource(runtimeDb, fixture, 'email_message', fixture.messageId)
    const lease = await claim(db, fixture.tenantId, queued.preparedJobId)
    const read = () => runAsFixtureWorker(fixture, () => new KyselyPreparedAtomicUnitEmailSourceRepository(runtimeDb).loadClaimed(lease))
    expect(await read()).not.toBeNull()
    const metadata = await db.selectFrom('object_enrichment_job').selectAll().where('tenant_id', '=', fixture.tenantId).executeTakeFirstOrThrow()
    const results = await Promise.allSettled([read(), runWithDatabaseTenantContext({ tenantId: null, userId: null,
      tenantRole: 'platform_worker', isPlatformAdmin: true }, () => new PreparedWorkLedgerService(runtimeDb).claim({
        tenantId: fixture.tenantId, preparedJobId: metadata.prepared_job_id!, workerId: 'metadata-race', leaseSeconds: 120 }))])
    expect(results[1].status).toBe('fulfilled')
    if (results[1].status === 'fulfilled') expect(results[1].value.claimed).toBe(true)
    if (results[0].status === 'rejected') {
      expect(results[0].reason.code).toBe('40001') // A serializable conflict is an honest retry, never a deadlock.
      expect(await read()).not.toBeNull()
    } else expect(results[0].value).not.toBeNull()
  })

  it.each(['live_initial', 'live_retry', 'microsecond', 'sent_fallback', 'historical_p2', 'equal_epoch',
    'unknown_arrival', 'missing_epoch', 'invalid_epoch', 'p4', 'p5', 'source_ready',
    'completed_metadata', 'completed_au', 'initial_running', 'no_dependent', 'already_p0', 'partial_segments'] as const)(
    'LIVE metadata priority only boosts an exact blocked dependency: %s', async (mode) => {
      const epoch = new Date(fixture.now.getTime() - 1000)
      process.env.SARA_PREPARED_MAIL_METADATA_LIVE_FROM_UTC = epoch.toISOString()
      if (mode === 'equal_epoch' || mode === 'microsecond') process.env.SARA_PREPARED_MAIL_METADATA_LIVE_FROM_UTC = fixture.now.toISOString()
      if (mode === 'missing_epoch') delete process.env.SARA_PREPARED_MAIL_METADATA_LIVE_FROM_UTC
      if (mode === 'invalid_epoch') process.env.SARA_PREPARED_MAIL_METADATA_LIVE_FROM_UTC = 'invalid'
      await db.updateTable('email_message').set({ direction: 'outbound',
        ...(mode === 'historical_p2' ? { received_at: new Date(fixture.now.getTime() - 2000), sent_at: new Date(fixture.now.getTime() - 2000) } : {}),
        ...(mode === 'sent_fallback' ? { received_at: null } : {}),
        ...(mode === 'unknown_arrival' ? { received_at: null, sent_at: null } : {}),
        ...(mode === 'microsecond' ? { received_at: sql`${fixture.now}::timestamptz + interval '1 microsecond'` } : {}),
      }).where('id', '=', fixture.messageId).execute()
      await persistIncludeRule(db, fixture, 'email_message')
      if (mode === 'source_ready' || mode === 'partial_segments') {
        await persistIncludeRule(db, fixture, 'email_thread')
        await seedSemanticReplaySource(db, runtimeDb, fixture)
      }
      if (mode === 'partial_segments') await db.updateTable('source_text_segment').set({ end_char: 0 })
        .where('tenant_id', '=', fixture.tenantId).where('source_text_table', '=', 'email_message_clean_body').execute()
      if (mode === 'live_initial') {
        const dispatch = () => runAsFixtureWorker(fixture, () => createProductionEmailSemanticSourceAdmissionTrigger(runtimeDb)
          .dispatch({ tenantId: fixture.tenantId, sourceFamily: 'email_message', sourceObjectId: fixture.messageId }))
        expect((await dispatch()).status).toBe('queued')
        expect((await dispatch()).status).toBe('queued')
      } else {
        const queued = await scheduleSource(runtimeDb, fixture, 'email_message', fixture.messageId)
        if (mode === 'p4' || mode === 'p5') await db.updateTable('prepared_job').set({ priority_class: mode }).where('id', '=', queued.preparedJobId).execute()
        const lease = mode === 'no_dependent' || mode === 'completed_au' ? undefined : await claim(db, fixture.tenantId, queued.preparedJobId)
        if (mode === 'completed_au') await db.updateTable('prepared_job').set({ status: 'completed' }).where('id', '=', queued.preparedJobId).execute()
        const registered = await registerSource(runtimeDb, 'email_message', fixture.tenantId, fixture.messageId)
        const admitted = await createSemanticSourceAdmissionService(db).read({ tenantId: fixture.tenantId, objectRefId: registered.objectRef.id })
        const input = { tenantId: fixture.tenantId, objectRefId: registered.objectRef.id, objectId: fixture.messageId,
          sourceHash: registered.objectRef.sourceHash, sourceVersion: registered.objectRef.sourceVersion,
          policyRevision: admitted!.policyRevision, policyHash: admitted!.policyHash, priorityClass: 'p2' as const,
          ...(mode === 'completed_au' || mode === 'initial_running' ? { dependentPreparedJobId: queued.preparedJobId } : { lease }),
        }
        if (mode === 'completed_metadata') {
          await runAsFixtureWorker(fixture, () => new EmailSemanticMetadataHandoffService(runtimeDb).ensure({ ...input, lease: undefined }))
          const existing = await db.selectFrom('object_enrichment_job').selectAll().where('tenant_id', '=', fixture.tenantId).executeTakeFirstOrThrow()
          await db.updateTable('object_enrichment_job').set({ status: 'completed' }).where('id', '=', existing.id).execute()
          await db.updateTable('prepared_job').set({ status: 'completed' }).where('id', '=', existing.prepared_job_id!).execute()
        }
        expect(await runAsFixtureWorker(fixture, () => new EmailSemanticMetadataHandoffService(runtimeDb).ensure(input))).toBe(true)
        const first = await db.selectFrom('object_enrichment_job').selectAll().where('tenant_id', '=', fixture.tenantId).executeTakeFirstOrThrow()
        if (mode === 'already_p0') {
          await db.updateTable('prepared_job').set({ priority_class: 'p0' }).where('id', '=', first.prepared_job_id!).execute()
          await db.updateTable('prepared_object_requirement').set({ priority_class: 'p0' }).where('object_ref_id', '=', registered.objectRef.id).where('requirement_key', '=', 'metadata').execute()
          await db.updateTable('object_enrichment_job').set({ priority: 20 }).where('id', '=', first.id).execute()
        }
        if (mode === 'live_retry') {
          await db.updateTable('prepared_job').set({ priority_class: 'p5', status: 'retry_scheduled', attempt: 1 }).where('id', '=', first.prepared_job_id!).execute()
          await db.updateTable('prepared_object_requirement').set({ priority_class: 'p5' }).where('object_ref_id', '=', registered.objectRef.id).where('requirement_key', '=', 'metadata').execute()
          await db.updateTable('object_enrichment_job').set({ priority: 120 }).where('id', '=', first.id).execute()
        }
        if (mode === 'source_ready') {
          // A later unrelated missing thread is not a missing metadata prerequisite either.
          await db.updateTable('object_ref').set({ deleted_at: fixture.now }).where('tenant_id', '=', fixture.tenantId)
            .where('object_type', '=', 'email_thread').where('object_id', '=', fixture.threadId).execute()
        }
        const before = await db.selectFrom('prepared_job').select(['created_at', 'run_after', 'attempt', 'status', 'lease_until']).where('id', '=', first.prepared_job_id!).executeTakeFirstOrThrow()
        expect(await runAsFixtureWorker(fixture, () => new EmailSemanticMetadataHandoffService(runtimeDb).ensure(input))).toBe(true)
        expect(await db.selectFrom('prepared_job').select(['created_at', 'run_after', 'attempt', 'status', 'lease_until']).where('id', '=', first.prepared_job_id!).executeTakeFirstOrThrow()).toEqual(before)
      }
      const expected = ['live_initial', 'live_retry', 'microsecond', 'sent_fallback', 'partial_segments'].includes(mode) ? 'p1' : mode === 'already_p0' ? 'p0' : mode === 'p4' || mode === 'p5' ? mode : 'p2'
      const jobs = await db.selectFrom('object_enrichment_job').selectAll().where('tenant_id', '=', fixture.tenantId).execute()
      expect(jobs).toHaveLength(1)
      const work = await db.selectFrom('prepared_job as work').innerJoin('prepared_object_requirement as requirement', 'requirement.id', 'work.requirement_id')
        .select(['work.priority_class', 'requirement.priority_class as requirement_priority']).where('work.id', '=', jobs[0].prepared_job_id!).executeTakeFirstOrThrow()
      expect(work).toEqual({ priority_class: expected, requirement_priority: expected })
      expect(jobs[0].priority).toBe(expected === 'p0' ? 20 : expected === 'p1' ? 40 : expected === 'p2' ? 60 : expected === 'p4' ? 100 : 120)
    })

  it('settles the default unavailable capability terminally before source preparation', async () => {
    await persistIncludeRule(db, fixture, 'email_message')
    const queued = await scheduleSource(runtimeDb, fixture, 'email_message', fixture.messageId)
    const lease = await claim(db, fixture.tenantId, queued.preparedJobId)

    await expect(
      db
        .selectFrom('source_text_segment')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .where('tenant_id', '=', fixture.tenantId)
        .executeTakeFirstOrThrow()
    ).resolves.toEqual({ count: '0' })

    const result = await runAsFixtureWorker(fixture, () =>
      createPreparedAtomicUnitEmailProductionPipeline(runtimeDb).executeClaimed(lease)
    )

    expect(result).toMatchObject({
      outcome: 'failed_terminal',
      completed: true,
      processedUnitCount: 0,
    })
    await expect(readSettlement(db, fixture.tenantId, queued.preparedJobId)).resolves.toMatchObject(
      {
        job_status: 'permanent_error',
        job_lease_owner: null,
        requirement_state: 'permanent_error',
        requirement_failure_code: 'EMAIL_EXTRACTION_CAPABILITY_UNAVAILABLE',
        requirement_failure_retryable: false,
        job_error: {
          code: 'EMAIL_EXTRACTION_CAPABILITY_UNAVAILABLE',
          class: 'execution',
          retryable: false,
        },
        job_metrics: {
          processing_outcome: 'failed_terminal',
          processed_unit_count: 0,
        },
      }
    )
  })

  it('loads more than 64 canonical thread messages, evidence spans and participants without clipping', async () => {
    const body = 'Every prepared message remains available.'
    const hash = createHash('sha256').update(body).digest('hex')
    await db
      .updateTable('email_message')
      .set({ body_clean_text: body, body_hash: hash })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.messageId)
      .execute()
    await persistIncludeRule(db, fixture, 'email_message')
    await persistIncludeRule(db, fixture, 'email_thread')
    await registerSource(runtimeDb, 'email_message', fixture.tenantId, fixture.messageId)
    await registerSource(runtimeDb, 'email_thread', fixture.tenantId, fixture.threadId)
    const original = await db
      .selectFrom('email_message')
      .selectAll()
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.messageId)
      .executeTakeFirstOrThrow()
    const originalRef = await db
      .selectFrom('object_ref')
      .selectAll()
      .where('tenant_id', '=', fixture.tenantId)
      .where('object_type', '=', 'email_message')
      .where('object_id', '=', fixture.messageId)
      .executeTakeFirstOrThrow()
    const extra: { id: string; ref: string; address: string }[] = Array.from(
      { length: 64 },
      (_, index) => ({
        id: randomUUID(),
        ref: randomUUID(),
        address: `person${index}@example.test`,
      })
    )
    const clonedMessage = Object.fromEntries(
      Object.entries(original).map(([key, value]) => [
        key,
        value && typeof value === 'object' && !(value instanceof Date) ? jsonb(value) : value,
      ])
    )
    await db
      .insertInto('email_message')
      .values(
        extra.map((entry) => ({
          ...clonedMessage,
          id: entry.id,
          source_object_id: entry.id,
          provider_message_id: entry.id,
          from_email_norm: entry.address,
        })) as never
      )
      .execute()
    for (const entry of extra) {
      await registerSource(runtimeDb, 'email_message', fixture.tenantId, entry.id)
      const ref = await db
        .selectFrom('object_ref')
        .select('id')
        .where('tenant_id', '=', fixture.tenantId)
        .where('object_type', '=', 'email_message')
        .where('object_id', '=', entry.id)
        .executeTakeFirstOrThrow()
      entry.ref = ref.id
    }
    const refs = [{ id: fixture.messageId, ref: originalRef.id }, ...extra]
    await db
      .insertInto('source_text_segment')
      .values(
        refs.map((entry) => ({
          id: randomUUID(),
          tenant_id: fixture.tenantId,
          object_ref_id: entry.ref,
          object_source_id: null,
          source_text_table: 'email_message_clean_body',
          source_text_id: entry.id,
          segment_type: 'paragraph' as const,
          segment_index: 0,
          page_number: null,
          section_label: null,
          start_char: 0,
          end_char: body.length,
          text: body,
          text_hash: hash,
          language: 'en',
          extraction_method: 'email_message_clean_body',
          quality_state: 'usable' as const,
          created_at: fixture.now,
        }))
      )
      .execute()
    const thread = await db
      .selectFrom('object_ref')
      .select(['id', 'source_hash'])
      .where('tenant_id', '=', fixture.tenantId)
      .where('object_type', '=', 'email_thread')
      .where('object_id', '=', fixture.threadId)
      .executeTakeFirstOrThrow()
    const repository = new KyselyPreparedAtomicUnitEmailSourceRepository(runtimeDb)
    const input = {
      tenant_id: fixture.tenantId,
      workspace_id: '00000000-0000-4000-8000-000000000000',
      object_ref_id: thread.id,
      object_type: 'email_thread' as const,
      object_id: fixture.threadId,
      source_hash: thread.source_hash,
      source_kind: 'provider_synced' as const,
    }
    const load = repository as unknown as {
      loadMessageOrThreadSource(input: unknown): Promise<PreparedEmailMaterializationSource | null>
    }
    const result = await runAsFixtureWorker(fixture, () => repository.buildForJob(input))
    expect(result?.state).toBe('ready')
    if (result?.state !== 'ready') throw new Error('INTEGRATION_FULL_THREAD_SOURCE_NOT_READY')
    expect(result.lane).toBeNull()
    const prepared = result.source
    expect(
      prepared.evidenceBases.filter((basis) => basis.evidence.kind === 'text_span')
    ).toHaveLength(65)
    expect(
      prepared?.evidenceBases.filter((basis) => basis.evidence.kind === 'message_field')
    ).toHaveLength(65)
    expect(prepared?.context.participants).toHaveLength(66)
    expect(
      new Set(
        prepared?.evidenceBases.flatMap((basis) =>
          basis.evidence.kind === 'text_span' ? [basis.evidence.messageRef.object_id] : []
        )
      )
    ).toEqual(new Set(refs.map((entry) => entry.id)))
    expect(
      new Set(
        prepared.evidenceBases.flatMap((basis) =>
          basis.evidence.kind === 'message_field' ? [basis.evidence.messageRef.object_id] : []
        )
      )
    ).toEqual(new Set(refs.map((entry) => entry.id)))
    await db
      .updateTable('email_message')
      .set({ body_clean_text: null })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', extra[63]!.id)
      .execute()
    expect(
      await runAsFixtureWorker(fixture, () => load.loadMessageOrThreadSource(input))
    ).toBeNull()
    await db
      .updateTable('email_message')
      .set({ body_clean_text: body })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', extra[63]!.id)
      .execute()
    await db
      .updateTable('object_ref')
      .set({ no_ai_usage: true })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', extra[63]!.ref)
      .execute()
    // Revocation must not be bypassed to complete a prepared source.
    expect(
      await runAsFixtureWorker(fixture, () => load.loadMessageOrThreadSource(input))
    ).toBeNull()
  })

  it('selects only hash-verified clean-body segments as extraction bases', async () => {
    const cleanBody = 'Clean question?\n\n  Exact answer context.'
    const cleanBodyHash = createHash('sha256').update(cleanBody).digest('hex')
    await db
      .updateTable('email_message')
      .set({ body_clean_text: cleanBody, body_hash: cleanBodyHash })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.messageId)
      .execute()
    await persistIncludeRule(db, fixture, 'email_message')
    await persistIncludeRule(db, fixture, 'email_thread')
    await registerSource(runtimeDb, 'email_message', fixture.tenantId, fixture.messageId)
    await registerSource(runtimeDb, 'email_thread', fixture.tenantId, fixture.threadId)
    const queued = await scheduleSource(runtimeDb, fixture, 'email_message', fixture.messageId)
    const lease = await claim(db, fixture.tenantId, queued.preparedJobId)
    const repository = new KyselyPreparedAtomicUnitEmailSourceRepository(runtimeDb)
    const claimed = await runAsFixtureWorker(fixture, () => repository.loadClaimed(lease))
    const messageRef = await db
      .selectFrom('object_ref')
      .select(['id', 'source_hash'])
      .where('tenant_id', '=', fixture.tenantId)
      .where('object_type', '=', 'email_message')
      .where('object_id', '=', fixture.messageId)
      .executeTakeFirstOrThrow()
    await db
      .insertInto('source_text_segment')
      .values([
        {
          id: randomUUID(),
          tenant_id: fixture.tenantId,
          object_ref_id: messageRef.id,
          object_source_id: null,
          source_text_table: 'email_message',
          source_text_id: fixture.messageId,
          segment_type: 'paragraph',
          segment_index: 0,
          page_number: null,
          section_label: null,
          start_char: 0,
          end_char: 16,
          text: 'Quoted raw body',
          text_hash: createHash('sha256').update('Quoted raw body').digest('hex'),
          language: 'en',
          extraction_method: 'email_message',
          quality_state: 'usable',
          created_at: fixture.now,
        },
        {
          id: randomUUID(),
          tenant_id: fixture.tenantId,
          object_ref_id: messageRef.id,
          object_source_id: null,
          source_text_table: 'email_message_clean_body',
          source_text_id: fixture.messageId,
          segment_type: 'paragraph',
          segment_index: 0,
          page_number: null,
          section_label: null,
          start_char: 0,
          end_char: cleanBody.length,
          text: cleanBody,
          text_hash: cleanBodyHash,
          language: 'en',
          extraction_method: 'email_message_clean_body',
          quality_state: 'usable',
          created_at: fixture.now,
        },
      ])
      .execute()
    if (!claimed) throw new Error('INTEGRATION_CLEAN_BODY_CLAIM_MISSING')
    const source = await runAsFixtureWorker(fixture, () =>
      (
        repository as unknown as {
          loadMessageOrThreadSource(input: {
            tenant_id: string
            workspace_id: string
            object_ref_id: string
            object_type: 'email_message'
            object_id: string
            source_hash: string
            source_kind: 'provider_synced'
          }): Promise<PreparedEmailMaterializationSource | null>
        }
      ).loadMessageOrThreadSource({
        tenant_id: fixture.tenantId,
        workspace_id: claimed.sourceGeneration.workspaceKey,
        object_ref_id: claimed.sourceGeneration.objectRefId,
        object_type: 'email_message',
        object_id: fixture.messageId,
        source_hash: claimed.sourceGeneration.sourceHash,
        source_kind: 'provider_synced',
      })
    )
    if (!source) throw new Error('INTEGRATION_CLEAN_BODY_SOURCE_MISSING')
    expect(source.evidenceBases).toHaveLength(2)
    const basis = source.evidenceBases.find((entry) => entry.evidence.kind === 'text_span')
    if (!basis || basis.evidence.kind !== 'text_span') {
      throw new Error('INTEGRATION_CLEAN_BODY_BASIS_MISSING')
    }
    expect(basis.coordinateSpace).toBe('clean_body')
    expect(basis.evidence.startOffset).toBe(0)
    expect(basis.evidence.endOffset).toBe(cleanBody.length)
  })

  it.each(['email_message', 'email_thread'] as const)(
    'materializes a subject-only %s fact with exact field provenance and an intentionally empty body',
    async (family) => {
      await persistIncludeRule(db, fixture, 'email_message')
      await persistIncludeRule(db, fixture, 'email_thread')
      await seedSemanticReplaySource(db, runtimeDb, fixture, {
        body: '',
        subject: 'The release is approved.',
        family,
      })
      if (family === 'email_thread') {
        // Thread admission is authoritative; message discovery admission is not an extra gate.
        await persistIncludeRule(db, fixture, 'email_message', {
          expectedRevision: 1,
          enabled: false,
        })
        await expect(
          runAsFixtureWorker(fixture, () =>
            new KyselyEmailMessageSemanticSourceRepository(runtimeDb).readRegistrationSource({
              tenantId: fixture.tenantId,
              sourceObjectId: fixture.messageId,
            })
          )
        ).resolves.toBeUndefined()
      }
      const qualification = await db
        .selectFrom('email_qualification')
        .select('email_id')
        .where('tenant_id', '=', fixture.tenantId)
        .where('email_id', '=', fixture.messageId)
        .execute()
      expect(qualification).toEqual([])
      const objectId = family === 'email_message' ? fixture.messageId : fixture.threadId
      const queued = await scheduleSource(runtimeDb, fixture, family, objectId)
      const lease = await claim(db, fixture.tenantId, queued.preparedJobId)
      const extractor = semanticReplayExtractor(db, fixture)
      const result = await runAsFixtureWorker(fixture, () =>
        createPreparedAtomicUnitEmailProductionPipelineForDeterministicTest(
          runtimeDb,
          extractor
        ).executeClaimed(lease)
      )
      expect(result).toMatchObject({ outcome: 'processed_with_units' })
      const evidence = await db
        .selectFrom('atomic_unit_evidence')
        .select(['locator_type', 'policy_snapshot_json'])
        .where('tenant_id', '=', fixture.tenantId)
        .execute()
      expect(evidence).toHaveLength(1)
      expect(evidence[0]!.locator_type).toBe('structured_field')
      expect(evidence[0]!.policy_snapshot_json).toMatchObject({
        kind: 'current_message_field',
        field_name: 'subject',
        field_hash: createHash('sha256').update('The release is approved.').digest('hex'),
        message_object_id: fixture.messageId,
      })
      const body = await db
        .selectFrom('email_message')
        .select(['body_clean_text', 'body_hash'])
        .where('tenant_id', '=', fixture.tenantId)
        .where('id', '=', fixture.messageId)
        .executeTakeFirstOrThrow()
      expect(body).toEqual({
        body_clean_text: '',
        body_hash: createHash('sha256').update('').digest('hex'),
      })
    }
  )

  it.each(['email_message', 'email_thread'] as const)(
    'refuses stale %s subject preparation and changes both canonical generations after subject mutation',
    async (family) => {
      await persistIncludeRule(db, fixture, 'email_message')
      await persistIncludeRule(db, fixture, 'email_thread')
      await seedSemanticReplaySource(db, runtimeDb, fixture, {
        body: '',
        subject: 'The release is approved.',
        family,
      })
      const messages = new KyselyEmailMessageSemanticSourceRepository(runtimeDb)
      const threads = new KyselyEmailThreadSemanticSourceRepository(runtimeDb)
      const messageBefore = await runAsFixtureWorker(fixture, () =>
        messages.readRegistrationSource({
          tenantId: fixture.tenantId,
          sourceObjectId: fixture.messageId,
        })
      )
      const threadBefore = await runAsFixtureWorker(fixture, () =>
        threads.readExactCurrentGeneration({
          tenantId: fixture.tenantId,
          threadObjectId: fixture.threadId,
        })
      )
      expect(messageBefore).toBeDefined()
      expect(threadBefore).not.toBeNull()
      const objectId = family === 'email_message' ? fixture.messageId : fixture.threadId
      const queued = await scheduleSource(runtimeDb, fixture, family, objectId)
      const lease = await claim(db, fixture.tenantId, queued.preparedJobId)
      await db
        .updateTable('email_message')
        .set({ subject: 'The release is cancelled.' })
        .where('tenant_id', '=', fixture.tenantId)
        .where('id', '=', fixture.messageId)
        .execute()
      const messageAfter = await runAsFixtureWorker(fixture, () =>
        messages.readRegistrationSource({
          tenantId: fixture.tenantId,
          sourceObjectId: fixture.messageId,
        })
      )
      expect(messageAfter?.sourceHash).not.toBe(messageBefore!.sourceHash)
      await expect(
        runAsFixtureWorker(fixture, () =>
          threads.readExactCurrentGeneration({
            tenantId: fixture.tenantId,
            threadObjectId: fixture.threadId,
          })
        )
      ).resolves.toBeNull()
      const extractor = semanticReplayExtractor(db, fixture)
      const extraction = vi.spyOn(extractor, 'extract')
      const result = await runAsFixtureWorker(fixture, () =>
        createPreparedAtomicUnitEmailProductionPipelineForDeterministicTest(
          runtimeDb,
          extractor
        ).executeClaimed(lease)
      )
      expect(result).toMatchObject({ outcome: 'stale_reprocess_required' })
      expect(extraction).not.toHaveBeenCalled()
      await expect(
        readSettlement(db, fixture.tenantId, queued.preparedJobId)
      ).resolves.toMatchObject({
        job_status: 'skipped',
        job_lease_owner: null,
        requirement_state: 'stale',
        requirement_is_current: false,
        job_metrics: { processing_outcome: 'stale_reprocess_required' },
      })
      const count = await db
        .selectFrom('atomic_unit')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .where('tenant_id', '=', fixture.tenantId)
        .executeTakeFirstOrThrow()
      expect(count.count).toBe('0')
      await registerSource(runtimeDb, 'email_message', fixture.tenantId, fixture.messageId)
      await registerSource(runtimeDb, 'email_thread', fixture.tenantId, fixture.threadId)
      const threadAfter = await runAsFixtureWorker(fixture, () =>
        threads.readExactCurrentGeneration({
          tenantId: fixture.tenantId,
          threadObjectId: fixture.threadId,
        })
      )
      expect(threadAfter).not.toBeNull()
      expect(threadAfter!.sourceHash).not.toBe(threadBefore!.sourceHash)
    }
  )

  it.each(['email_message', 'email_thread'] as const)(
    'retains exact historical %s body evidence without granting legacy subject authority',
    async (family) => {
      await persistIncludeRule(db, fixture, 'email_message')
      await persistIncludeRule(db, fixture, 'email_thread')
      await seedSemanticReplaySource(db, runtimeDb, fixture, { family })
      const messages = new KyselyEmailMessageSemanticSourceRepository(runtimeDb)
      const identity = await runAsFixtureWorker(fixture, () =>
        messages.readCurrentIdentity({
          tenantId: fixture.tenantId,
          sourceObjectId: fixture.messageId,
        })
      )
      expect(identity).toBeDefined()
      // Reproduce a persisted pre-subject generation; no new extraction is allowed from it.
      await db
        .updateTable('object_ref')
        .set({ source_hash: identity!.legacyBodySourceHash })
        .where('tenant_id', '=', fixture.tenantId)
        .where('object_type', '=', 'email_message')
        .where('object_id', '=', fixture.messageId)
        .execute()
      const threads = new KyselyEmailThreadSemanticSourceRepository(runtimeDb)
      const historicalThread = await runAsFixtureWorker(fixture, () =>
        threads.readExactCurrentGeneration({
          tenantId: fixture.tenantId,
          threadObjectId: fixture.threadId,
          historicalBodyEvidence: true,
        })
      )
      expect(historicalThread).not.toBeNull()
      await expect(
        runAsFixtureWorker(fixture, () =>
          threads.readExactCurrentGeneration({
            tenantId: fixture.tenantId,
            threadObjectId: fixture.threadId,
          })
        )
      ).resolves.toBeNull()
      await db
        .updateTable('object_ref')
        .set({ source_hash: historicalThread!.sourceHash })
        .where('tenant_id', '=', fixture.tenantId)
        .where('object_type', '=', 'email_thread')
        .where('object_id', '=', fixture.threadId)
        .execute()
      if (family === 'email_thread') {
        await persistIncludeRule(db, fixture, 'email_message', {
          expectedRevision: 1,
          enabled: false,
        })
      }
      const messageRef = await db
        .selectFrom('object_ref')
        .selectAll()
        .where('tenant_id', '=', fixture.tenantId)
        .where('object_type', '=', 'email_message')
        .where('object_id', '=', fixture.messageId)
        .executeTakeFirstOrThrow()
      const sourceRef =
        family === 'email_message'
          ? messageRef
          : await db
              .selectFrom('object_ref')
              .selectAll()
              .where('tenant_id', '=', fixture.tenantId)
              .where('object_type', '=', 'email_thread')
              .where('object_id', '=', fixture.threadId)
              .executeTakeFirstOrThrow()
      const admission = await runAsFixtureWorker(fixture, () =>
        createSemanticSourceAdmissionService(runtimeDb).read({
          tenantId: fixture.tenantId,
          objectRefId: sourceRef.id,
        })
      )
      expect(admission?.admitted).toBe(true)
      const body = await db
        .selectFrom('email_message')
        .select(['body_hash', 'subject', 'body_clean_text'])
        .where('tenant_id', '=', fixture.tenantId)
        .where('id', '=', fixture.messageId)
        .executeTakeFirstOrThrow()
      const snapshot = {
        schema: 'sara.email-atomic-unit-source-policy.v1',
        kind: 'current_email_message',
        email_source_object_ref_id: sourceRef.id,
        email_source_object_type: family,
        email_source_object_id: sourceRef.object_id,
        email_source_version: String(sourceRef.source_version),
        email_source_hash: sourceRef.source_hash,
        admission_policy_revision: admission!.policyRevision,
        admission_policy_hash: admission!.policyHash,
        object_ref_id: messageRef.id,
        message_object_ref_id: messageRef.id,
        message_object_id: fixture.messageId,
        message_source_version: String(messageRef.source_version),
        message_source_hash: messageRef.source_hash,
        thread_object_id: fixture.threadId,
        body_hash: body.body_hash,
      }
      const context = new KyselyGovernedEmailAtomicUnitContextRepository(runtimeDb)
      const source = {
        object: {
          objectRefId: messageRef.id,
          objectType: 'email_message' as const,
          objectId: fixture.messageId,
        },
        sourceVersion: String(messageRef.source_version),
        sourceHash: messageRef.source_hash,
        addressHash: HASH_A,
        role: 'derivation',
        policyVersion: 1,
        sensitivity: 'internal',
        observedAt: fixture.now,
        policySnapshot: snapshot,
      }
      const readPolicy = (policySnapshot: Readonly<Record<string, unknown>> = snapshot) =>
        runAsFixtureWorker(fixture, () =>
          context.readSourcePolicy({
            db: runtimeDb,
            tenantId: fixture.tenantId,
            source: { ...source, policySnapshot },
          })
        )
      await expect(readPolicy()).resolves.toMatchObject({ exists: true, visible: true })
      const segment = await db
        .selectFrom('source_text_segment')
        .selectAll()
        .where('tenant_id', '=', fixture.tenantId)
        .where('object_ref_id', '=', messageRef.id)
        .where('text_hash', '=', body.body_hash!)
        .executeTakeFirstOrThrow()
      const spanSnapshot = {
        ...snapshot,
        kind: 'current_clean_text_span',
        segment_id: segment.id,
        segment_text_hash: segment.text_hash,
        segment_start_char: segment.start_char,
        segment_end_char: segment.end_char,
        locator_start_offset: 0,
        locator_end_offset: segment.text.length,
      }
      await expect(readPolicy(spanSnapshot)).resolves.toMatchObject({ exists: true, visible: true })
      await expect(
        readPolicy({ ...spanSnapshot, segment_text_hash: HASH_B })
      ).resolves.toMatchObject({ visible: false })
      await db
        .updateTable('email_message')
        .set({ body_clean_text: `${body.body_clean_text} changed` })
        .where('tenant_id', '=', fixture.tenantId)
        .where('id', '=', fixture.messageId)
        .execute()
      expect((await readPolicy(spanSnapshot))?.visible).not.toBe(true)
      await db
        .updateTable('email_message')
        .set({ body_clean_text: body.body_clean_text })
        .where('tenant_id', '=', fixture.tenantId)
        .where('id', '=', fixture.messageId)
        .execute()
      await db
        .updateTable('object_ref')
        .set({ source_hash: HASH_B })
        .where('tenant_id', '=', fixture.tenantId)
        .where('id', '=', messageRef.id)
        .execute()
      expect((await readPolicy(spanSnapshot))?.visible).not.toBe(true)
      await db
        .updateTable('object_ref')
        .set({ source_hash: messageRef.source_hash, no_ai_usage: true })
        .where('tenant_id', '=', fixture.tenantId)
        .where('id', '=', messageRef.id)
        .execute()
      expect((await readPolicy(spanSnapshot))?.visible).not.toBe(true)
      await db
        .updateTable('object_ref')
        .set({ no_ai_usage: false, deleted_at: fixture.now })
        .where('tenant_id', '=', fixture.tenantId)
        .where('id', '=', messageRef.id)
        .execute()
      expect((await readPolicy(spanSnapshot))?.visible).not.toBe(true)
      await db
        .updateTable('object_ref')
        .set({ deleted_at: null })
        .where('tenant_id', '=', fixture.tenantId)
        .where('id', '=', messageRef.id)
        .execute()
      await expect(readPolicy(spanSnapshot)).resolves.toMatchObject({ visible: true })
      await expect(
        readPolicy({
          ...snapshot,
          kind: 'current_message_field',
          field_name: 'subject',
          field_hash: createHash('sha256')
            .update(body.subject ?? '')
            .digest('hex'),
        })
      ).resolves.toBeUndefined()
      await persistIncludeRule(db, fixture, family, { expectedRevision: 1, enabled: false })
      await expect(readPolicy()).resolves.toMatchObject({ visible: false })
    }
  )

  it('keeps the job and requirement unchanged when worker or lease-generation fences are wrong', async () => {
    await persistIncludeRule(db, fixture, 'email_message')
    const queued = await scheduleSource(runtimeDb, fixture, 'email_message', fixture.messageId)
    const lease = await claim(db, fixture.tenantId, queued.preparedJobId)
    const completion = new KyselyPreparedAtomicUnitEmailExecutionRepository(runtimeDb)
    const terminal = {
      tenantId: fixture.tenantId,
      preparedJobId: queued.preparedJobId,
      outcome: 'failed_terminal' as const,
      failure: { code: 'EMAIL_EXTRACTION_CAPABILITY_UNAVAILABLE', class: 'execution' as const },
      metrics: { scenario: 'lease-fence' },
    }

    await expect(
      runAsFixtureWorker(fixture, () =>
        completion.complete({ ...terminal, ...lease, workerId: 'wrong-worker' })
      )
    ).resolves.toEqual({ accepted: false })
    await expect(
      runAsFixtureWorker(fixture, () =>
        completion.complete({ ...terminal, ...lease, leaseGeneration: lease.leaseGeneration + 1 })
      )
    ).resolves.toEqual({ accepted: false })
    await expect(readSettlement(db, fixture.tenantId, queued.preparedJobId)).resolves.toMatchObject(
      {
        job_status: 'running',
        job_lease_owner: lease.workerId,
        job_lease_generation: String(lease.leaseGeneration),
        requirement_failure_code: null,
      }
    )

    await expect(
      runAsFixtureWorker(fixture, () => completion.complete({ ...terminal, ...lease }))
    ).resolves.toEqual({
      accepted: true,
      outcome: 'failed_terminal',
    })
    await expect(readSettlement(db, fixture.tenantId, queued.preparedJobId)).resolves.toMatchObject(
      {
        job_status: 'permanent_error',
        job_lease_owner: null,
        requirement_state: 'permanent_error',
        requirement_failure_code: 'EMAIL_EXTRACTION_CAPABILITY_UNAVAILABLE',
      }
    )
  })

  it('rejects a claimed job whose family profile no longer matches its requirement', async () => {
    await persistIncludeRule(db, fixture, 'email_message')
    const queued = await scheduleSource(runtimeDb, fixture, 'email_message', fixture.messageId)
    const lease = await claim(db, fixture.tenantId, queued.preparedJobId)
    await db
      .updateTable('prepared_job')
      .set({ job_version: 'email-thread-materialization.v1' })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', queued.preparedJobId)
      .executeTakeFirstOrThrow()

    await expect(
      runAsFixtureWorker(fixture, () =>
        new KyselyPreparedAtomicUnitEmailSourceRepository(runtimeDb).loadClaimed(lease)
      )
    ).resolves.toBeNull()
    await expect(
      runAsFixtureWorker(fixture, () =>
        new KyselyPreparedAtomicUnitEmailExecutionRepository(runtimeDb).complete({
          ...lease,
          outcome: 'failed_terminal',
          failure: { code: 'EMAIL_PROFILE_FENCE_TEST', class: 'validation' },
          metrics: { scenario: 'profile-fence' },
        })
      )
    ).resolves.toEqual({ accepted: false })
  })

  it('terminally settles an exact running claim after its source generation is invalidated', async () => {
    await persistIncludeRule(db, fixture, 'email_message')
    const queued = await scheduleSource(runtimeDb, fixture, 'email_message', fixture.messageId)
    const lease = await claim(db, fixture.tenantId, queued.preparedJobId)
    await db
      .updateTable('email_message')
      .set({ body_hash: HASH_B, updated_at: new Date(fixture.now.getTime() + 1_000) })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.messageId)
      .executeTakeFirstOrThrow()
    await registerSource(runtimeDb, 'email_message', fixture.tenantId, fixture.messageId)
    const claimedObject = await db
      .selectFrom('prepared_job')
      .select('object_ref_id')
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', queued.preparedJobId)
      .executeTakeFirstOrThrow()
    if (!claimedObject.object_ref_id) throw new Error('INTEGRATION_CLAIM_OBJECT_REF_MISSING')
    await new PreparedObjectRequirementService(db).invalidateCurrentForObject({
      tenantId: fixture.tenantId,
      objectRefId: claimedObject.object_ref_id,
      reason: 'source_hash_changed',
    })

    await expect(
      runAsFixtureWorker(fixture, () =>
        new KyselyPreparedAtomicUnitEmailSourceRepository(runtimeDb).readCurrentFence(lease)
      )
    ).resolves.toBeNull()
    await expect(
      runAsFixtureWorker(fixture, () =>
        new KyselyPreparedAtomicUnitEmailExecutionRepository(runtimeDb).complete({
          ...lease,
          outcome: 'stale_reprocess_required',
          metrics: { scenario: 'source-generation-invalidated' },
        })
      )
    ).resolves.toEqual({ accepted: true, outcome: 'stale_reprocess_required' })
    await expect(readSettlement(db, fixture.tenantId, queued.preparedJobId)).resolves.toMatchObject(
      {
        job_status: 'skipped',
        job_lease_owner: null,
        requirement_state: 'stale',
        job_metrics: { processing_outcome: 'stale_reprocess_required' },
      }
    )
  })

  it('normalizes an exhausted retry into one atomic terminal settlement', async () => {
    await persistIncludeRule(db, fixture, 'email_message')
    await persistIncludeRule(db, fixture, 'email_thread')
    await persistIncludeRule(db, fixture, 'email_attachment')
    const attachment = await seedAttachmentFixture(db, runtimeDb, fixture, 'visibly_signed')
    const queued = await scheduleSource(
      runtimeDb,
      fixture,
      'email_attachment',
      attachment.attachmentId
    )
    await db
      .updateTable('prepared_job')
      .set({ max_attempts: 1 })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', queued.preparedJobId)
      .executeTakeFirstOrThrow()
    const lease = await claim(db, fixture.tenantId, queued.preparedJobId)

    const result = await runAsFixtureWorker(fixture, () =>
      createPreparedAtomicUnitEmailProductionPipelineForDeterministicTest(runtimeDb, {
        async preflight() {
          return { available: true }
        },
        async extract() {
          return {
            status: 'failed_retryable',
            code: 'PROVIDER_TIMEOUT',
            failureClass: 'timeout',
          }
        },
      }).executeClaimed(lease)
    )

    expect(result).toMatchObject({ outcome: 'failed_terminal', completed: true })

    await expect(readSettlement(db, fixture.tenantId, queued.preparedJobId)).resolves.toMatchObject(
      {
        job_status: 'permanent_error',
        job_lease_owner: null,
        requirement_state: 'permanent_error',
        requirement_retry_status: 'exhausted',
        requirement_failure_code: 'PROVIDER_TIMEOUT',
        requirement_failure_retryable: false,
        job_error: { code: 'PROVIDER_TIMEOUT', class: 'timeout', retryable: false },
        job_metrics: { processing_outcome: 'failed_terminal' },
      }
    )
  })

  it('persists the exact current message generation when a thread lease settles', async () => {
    await persistIncludeRule(db, fixture, 'email_message')
    await persistIncludeRule(db, fixture, 'email_thread')
    await registerSource(runtimeDb, 'email_message', fixture.tenantId, fixture.messageId)
    const queued = await scheduleSource(runtimeDb, fixture, 'email_thread', fixture.threadId)
    const lease = await claim(db, fixture.tenantId, queued.preparedJobId)

    await expect(
      runAsFixtureWorker(fixture, () =>
        new KyselyPreparedAtomicUnitEmailExecutionRepository(runtimeDb).complete({
          ...lease,
          outcome: 'failed_terminal',
          failure: { code: 'EMAIL_EXTRACTION_CAPABILITY_UNAVAILABLE', class: 'execution' },
          metrics: { scenario: 'thread-generation' },
        })
      )
    ).resolves.toEqual({ accepted: true, outcome: 'failed_terminal' })

    const [threadRef, snapshot, job] = await Promise.all([
      db
        .selectFrom('object_ref')
        .select('id')
        .where('tenant_id', '=', fixture.tenantId)
        .where('object_type', '=', 'email_thread')
        .where('object_id', '=', fixture.threadId)
        .executeTakeFirstOrThrow(),
      new KyselyEmailThreadSemanticSourceRepository(db).readCurrentThread({
        tenantId: fixture.tenantId,
        threadObjectId: fixture.threadId,
      }),
      db
        .selectFrom('prepared_job')
        .select(['status', 'metrics_json'])
        .where('tenant_id', '=', fixture.tenantId)
        .where('id', '=', queued.preparedJobId)
        .executeTakeFirstOrThrow(),
    ])
    if (!snapshot || snapshot.generationCompleteness.state !== 'complete') {
      throw new Error('INTEGRATION_CURRENT_THREAD_GENERATION_MISSING')
    }
    const expected = deriveEmailThreadGeneration({
      tenantId: fixture.tenantId,
      threadObjectRefId: threadRef.id,
      threadObjectId: fixture.threadId,
      orderedMessages: snapshot.orderedMessages,
    })

    expect(job.status).toBe('permanent_error')
    expect(job.metrics_json).toMatchObject({ thread_generation: expected })
  })

  it('prepares one ordered multi-message evidence set under the thread independence group', async () => {
    const messageBodies = ['Message body 1', 'Message body 2']
    const messageBodyHashes = messageBodies.map((body) =>
      createHash('sha256').update(body).digest('hex')
    )
    await db
      .updateTable('email_message')
      .set({ body_clean_text: messageBodies[0], body_hash: messageBodyHashes[0] })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.messageId)
      .execute()
    await persistIncludeRule(db, fixture, 'email_message')
    await persistIncludeRule(db, fixture, 'email_thread')
    await registerSource(runtimeDb, 'email_message', fixture.tenantId, fixture.messageId)
    const secondMessageId = randomUUID()
    const secondObservedAt = new Date(fixture.now.getTime() + 1_000)
    await db
      .insertInto('email_message')
      .values({
        id: secondMessageId,
        tenant_id: fixture.tenantId,
        user_id: ACTOR_ID,
        thread_id: fixture.threadId,
        source_provider: 'imap',
        source_account_id: fixture.accountId,
        source_object_id: `message-${secondMessageId}`,
        provider_message_id: `provider-message-${secondMessageId}`,
        from_addr: jsonb({ email: 'sender@example.test' }),
        from_email_norm: 'sender@example.test',
        to_addrs: jsonb([{ email: 'owner@example.test' }]),
        to_emails_norm: jsonb(['owner@example.test']),
        cc_addrs: jsonb([]),
        cc_emails_norm: jsonb([]),
        bcc_addrs: jsonb([]),
        bcc_emails_norm: jsonb([]),
        subject: 'AU4 production composition follow-up',
        body_clean_text: messageBodies[1],
        body_hash: messageBodyHashes[1],
        received_at: secondObservedAt,
        sent_at: secondObservedAt,
        direction: 'inbound',
        raw_headers: jsonb({}),
        ingested_at: secondObservedAt,
        updated_at: secondObservedAt,
        sync_state: 'active',
        raw: jsonb({}),
        spam_state: 'done',
        ai_processing_state: 'pending',
      } as never)
      .execute()
    await db
      .insertInto('email_message_container')
      .values({
        email_message_id: secondMessageId,
        external_container_id: fixture.containerId,
        created_at: secondObservedAt,
      })
      .execute()
    await registerSource(runtimeDb, 'email_message', fixture.tenantId, secondMessageId)
    await registerSource(runtimeDb, 'email_thread', fixture.tenantId, fixture.threadId)
    const queued = await scheduleSource(runtimeDb, fixture, 'email_thread', fixture.threadId)
    const lease = await claim(db, fixture.tenantId, queued.preparedJobId)
    const repository = new KyselyPreparedAtomicUnitEmailSourceRepository(runtimeDb)
    const claimed = await runAsFixtureWorker(fixture, () => repository.loadClaimed(lease))
    if (!claimed) throw new Error('INTEGRATION_THREAD_SOURCE_CLAIM_MISSING')
    const refs = await db
      .selectFrom('object_ref')
      .select(['id', 'object_id'])
      .where('tenant_id', '=', fixture.tenantId)
      .where('object_type', '=', 'email_message')
      .where('object_id', 'in', [fixture.messageId, secondMessageId])
      .execute()
    const refByMessage = new Map(refs.map((ref) => [ref.object_id, ref.id]))
    await db
      .insertInto('source_text_segment')
      .values(
        [fixture.messageId, secondMessageId].map((messageId, index) => ({
          id: randomUUID(),
          tenant_id: fixture.tenantId,
          object_ref_id: refByMessage.get(messageId)!,
          object_source_id: null,
          source_text_table: 'email_message_clean_body',
          source_text_id: messageId,
          segment_type: 'paragraph' as const,
          segment_index: 0,
          page_number: null,
          section_label: null,
          start_char: 0,
          end_char: messageBodies[index]!.length,
          text: messageBodies[index]!,
          text_hash: messageBodyHashes[index]!,
          language: 'en',
          extraction_method: 'email_message_clean_body',
          quality_state: 'usable' as const,
          created_at: new Date(fixture.now.getTime() + index * 1_000),
        }))
      )
      .execute()
    const source = await runAsFixtureWorker(fixture, () =>
      (
        repository as unknown as {
          loadMessageOrThreadSource(input: {
            tenant_id: string
            workspace_id: string
            object_ref_id: string
            object_type: 'email_thread'
            object_id: string
            source_hash: string
            source_kind: 'provider_synced'
          }): Promise<PreparedEmailMaterializationSource | null>
        }
      ).loadMessageOrThreadSource({
        tenant_id: fixture.tenantId,
        workspace_id: claimed.sourceGeneration.workspaceKey,
        object_ref_id: claimed.sourceGeneration.objectRefId,
        object_type: 'email_thread',
        object_id: fixture.threadId,
        source_hash: claimed.sourceGeneration.sourceHash,
        source_kind: 'provider_synced',
      })
    )
    if (!source) throw new Error('INTEGRATION_THREAD_SOURCE_MISSING')

    expect(
      source.evidenceBases.flatMap((basis) =>
        basis.evidence.kind === 'text_span' ? [basis.evidence.messageRef.object_id] : []
      )
    ).toEqual([fixture.messageId, secondMessageId])
    expect(
      source.evidenceBases.flatMap((basis) =>
        basis.evidence.kind === 'message_field' ? [basis.evidence.messageRef.object_id] : []
      )
    ).toEqual([fixture.messageId, secondMessageId])
    expect(source.expectedIndependenceGroupId).toBe(
      deriveEmailThreadIndependenceGroupId({
        tenantId: fixture.tenantId,
        threadObjectRefId: claimed.sourceGeneration.objectRefId,
      })
    )
    expect(new Set(source.evidenceBases.map(() => source.expectedIndependenceGroupId)).size).toBe(1)
  })

  it('settles a claimed thread as blocked after its include policy is disabled', async () => {
    await persistIncludeRule(db, fixture, 'email_message')
    const threadRule = await persistIncludeRule(db, fixture, 'email_thread')
    await registerSource(runtimeDb, 'email_message', fixture.tenantId, fixture.messageId)
    const queued = await scheduleSource(runtimeDb, fixture, 'email_thread', fixture.threadId)
    const lease = await claim(db, fixture.tenantId, queued.preparedJobId)

    await persistIncludeRule(db, fixture, 'email_thread', {
      expectedRevision: threadRule.rule.revision,
      enabled: false,
    })
    const result = await runAsFixtureWorker(fixture, () =>
      createPreparedAtomicUnitEmailProductionPipeline(runtimeDb).executeClaimed(lease)
    )

    expect(result).toMatchObject({ outcome: 'blocked_policy', completed: true })
    await expect(readSettlement(db, fixture.tenantId, queued.preparedJobId)).resolves.toMatchObject(
      {
        job_status: 'skipped',
        requirement_state: 'blocked_policy',
        job_metrics: {
          processing_outcome: 'blocked_policy',
          thread_generation: expect.objectContaining({ threadObjectId: fixture.threadId }),
        },
      }
    )
  })

  it('returns only bounded, current, positively inspected prepared page evidence', async () => {
    await persistIncludeRule(db, fixture, 'email_message')
    await persistIncludeRule(db, fixture, 'email_thread')
    await persistIncludeRule(db, fixture, 'email_attachment')
    const attachment = await seedAttachmentFixture(db, runtimeDb, fixture, 'visibly_signed')

    const readiness = await runAsFixtureWorker(fixture, () =>
      new KyselyPreparedAtomicUnitEmailSourceRepository(runtimeDb).resolve({
        tenantId: fixture.tenantId,
        assetId: attachment.assetId,
        assetVersionId: attachment.assetVersionId,
        requirement: 'segments',
      })
    )

    expect(readiness.state).toBe('ready_reusable')
    expect(readiness.source?.evidenceBases).toHaveLength(1)
    expect(readiness.source?.evidenceBases[0]).toMatchObject({
      evidence: {
        kind: 'page',
        pageRef: { object_type: 'prepared_document_page', object_id: attachment.currentPageId },
        assetVersionRef: { object_id: attachment.assetVersionId },
        textHash: attachment.assetVersionSourceHash,
      },
    })
    expect(readiness.source?.context.metadata).toMatchObject({
      asset_version_id: attachment.assetVersionId,
      current_visual_pages: [
        {
          page_id: attachment.currentPageId,
          status: 'visibly_signed',
          scope: 'page',
          source_hash: attachment.assetVersionSourceHash,
        },
      ],
    })
    expect(JSON.stringify(readiness.source)).not.toContain(attachment.stalePageId)
  })

  it('binds prepared evidence to the claimed attachment when an asset version is shared', async () => {
    await persistIncludeRule(db, fixture, 'email_message')
    await persistIncludeRule(db, fixture, 'email_thread')
    await persistIncludeRule(db, fixture, 'email_attachment')
    const attachment = await seedAttachmentFixture(db, runtimeDb, fixture, 'visibly_signed')
    const duplicateId = randomUUID()
    const [attachmentRow, sourceRow, claimedRef] = await Promise.all([
      db
        .selectFrom('email_attachment')
        .selectAll()
        .where('tenant_id', '=', fixture.tenantId)
        .where('id', '=', attachment.attachmentId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('email_attachment_source')
        .selectAll()
        .where('tenant_id', '=', fixture.tenantId)
        .where('email_attachment_id', '=', attachment.attachmentId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('object_ref')
        .select(['id', 'source_hash', 'source_version'])
        .where('tenant_id', '=', fixture.tenantId)
        .where('object_type', '=', 'email_attachment')
        .where('object_id', '=', attachment.attachmentId)
        .executeTakeFirstOrThrow(),
    ])
    await db
      .insertInto('email_attachment')
      .values({
        ...attachmentRow,
        id: duplicateId,
        source_object_id: `attachment-${duplicateId}`,
        provider_part_id: `part-${duplicateId}`,
      } as never)
      .execute()
    await db
      .insertInto('email_attachment_source')
      .values({
        ...sourceRow,
        id: randomUUID(),
        email_attachment_id: duplicateId,
        provider_attachment_id: `provider-attachment-${duplicateId}`,
      })
      .execute()
    await registerSource(runtimeDb, 'email_attachment', fixture.tenantId, duplicateId)

    const readiness = await runAsFixtureWorker(fixture, () =>
      new KyselyPreparedAtomicUnitEmailSourceRepository(runtimeDb).resolve({
        tenantId: fixture.tenantId,
        assetVersionId: attachment.assetVersionId,
        requirement: 'segments',
        claimedSource: {
          objectId: attachment.attachmentId,
          objectRefId: claimedRef.id,
          sourceHash: claimedRef.source_hash,
          sourceVersion: String(claimedRef.source_version),
        },
      })
    )

    expect(readiness.state).toBe('ready_reusable')
    expect(readiness.source?.evidenceBases[0]).toMatchObject({
      evidence: {
        attachmentRef: { object_id: attachment.attachmentId },
      },
    })
    expect(JSON.stringify(readiness.source)).not.toContain(duplicateId)
  })

  it('fails closed on attachment evidence limit+1 without truncating the prepared pages', async () => {
    await persistIncludeRule(db, fixture, 'email_message')
    await persistIncludeRule(db, fixture, 'email_thread')
    await persistIncludeRule(db, fixture, 'email_attachment')
    const attachment = await seedAttachmentFixture(db, runtimeDb, fixture, 'visibly_signed')
    const metadata = new PreparedObjectMetadataService(db)
    for (let pageNumber = 3; pageNumber <= 66; pageNumber += 1) {
      const pageId = randomUUID()
      await db
        .insertInto('prepared_visual_evidence_page')
        .values({
          id: pageId,
          tenant_id: fixture.tenantId,
          asset_id: attachment.assetId,
          asset_version_id: attachment.assetVersionId,
          page_number: pageNumber,
          render_profile_version: 'managed-v2-fixture.v1',
          status: 'available',
          derivative_id: null,
          source_hash: attachment.assetVersionSourceHash,
          reason_code: null,
          metadata_json: {
            signature_visual_inspection: {
              schema: 'sara.signature-visual-inspection.v1',
              performed: true,
              status: 'visibly_signed',
              scope: 'page',
            },
          },
          prepared_at: fixture.now,
          invalidated_at: null,
          created_at: fixture.now,
          updated_at: fixture.now,
        })
        .execute()
      await metadata.registerObjectRef({
        tenantId: fixture.tenantId,
        objectType: 'prepared_document_page',
        objectId: pageId,
        sourceKind: 'system_created',
        sourceProvider: 'sara',
        sourcePayload: { asset_version_id: attachment.assetVersionId, page_id: pageId },
        noAiUsage: false,
      })
    }

    await expect(
      runAsFixtureWorker(fixture, () =>
        new KyselyPreparedAtomicUnitEmailSourceRepository(runtimeDb).resolve({
          tenantId: fixture.tenantId,
          assetVersionId: attachment.assetVersionId,
          requirement: 'segments',
        })
      )
    ).resolves.toMatchObject({
      state: 'blocked_unsupported',
      reason: 'EMAIL_PREPARED_SOURCE_EVIDENCE_OVERFLOW',
    })
  })

  it('keeps exhausted OCR preparation terminal across repeated readiness checks', async () => {
    await persistIncludeRule(db, fixture, 'email_message')
    await persistIncludeRule(db, fixture, 'email_thread')
    await persistIncludeRule(db, fixture, 'email_attachment')
    const attachment = await seedAttachmentFixture(db, runtimeDb, fixture, 'visibly_signed')
    await db
      .insertInto('asset_processing_jobs')
      .values({
        id: randomUUID(),
        tenant_id: fixture.tenantId,
        asset_id: attachment.assetId,
        asset_version_id: attachment.assetVersionId,
        prepared_job_id: null,
        job_type: 'ocr',
        status: 'failed',
        priority: 60,
        attempts: 3,
        max_attempts: 3,
        not_before: fixture.now,
        locked_at: null,
        locked_by: null,
        started_at: fixture.now,
        finished_at: fixture.now,
        last_error: { code: 'OCR_RETRY_EXHAUSTED' },
        payload: { source: 'ocr' },
        created_at: fixture.now,
        updated_at: fixture.now,
      })
      .execute()
    const readiness = new PreparedAssetReadinessService(runtimeDb)
    const before = await db
      .selectFrom('asset_processing_jobs')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .where('tenant_id', '=', fixture.tenantId)
      .where('asset_version_id', '=', attachment.assetVersionId)
      .executeTakeFirstOrThrow()

    const first = await runAsFixtureWorker(fixture, () =>
      readiness.resolve({
        tenantId: fixture.tenantId,
        assetVersionId: attachment.assetVersionId,
        requirement: 'ocr',
        explicitOcr: true,
      })
    )
    const second = await runAsFixtureWorker(fixture, () =>
      readiness.resolve({
        tenantId: fixture.tenantId,
        assetVersionId: attachment.assetVersionId,
        requirement: 'ocr',
        explicitOcr: true,
      })
    )
    const after = await db
      .selectFrom('asset_processing_jobs')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .where('tenant_id', '=', fixture.tenantId)
      .where('asset_version_id', '=', attachment.assetVersionId)
      .executeTakeFirstOrThrow()

    expect(first).toMatchObject({
      state: 'blocked_unsupported',
      reason: 'preparation_terminal_without_output',
    })
    expect(second).toEqual(first)
    expect(after).toEqual(before)
  })

  it.each([
    ['document.signature_state', 'visibly_signed'],
    ['document.stamp_state', 'visibly_stamped'],
  ] as const)(
    'materializes the deterministic %s positive cell from current prepared visual evidence',
    async (label, visualStatus) => {
      await persistIncludeRule(db, fixture, 'email_message')
      await persistIncludeRule(db, fixture, 'email_thread')
      await persistIncludeRule(db, fixture, 'email_attachment')
      const attachment = await seedAttachmentFixture(db, runtimeDb, fixture, visualStatus)
      const queued = await scheduleSource(
        runtimeDb,
        fixture,
        'email_attachment',
        attachment.attachmentId
      )
      const lease = await claim(db, fixture.tenantId, queued.preparedJobId)

      const result = await runAsFixtureWorker(fixture, () =>
        createPreparedAtomicUnitEmailProductionPipelineForDeterministicTest(
          runtimeDb,
          deterministicVisualExtractor(label, visualStatus)
        ).executeClaimed(lease)
      )

      expect(result).toMatchObject({
        outcome: 'processed_with_units',
        completed: true,
        processedUnitCount: 1,
      })
      await expect(
        readSettlement(db, fixture.tenantId, queued.preparedJobId)
      ).resolves.toMatchObject({
        job_status: 'completed',
        job_lease_owner: null,
        requirement_state: 'satisfied',
        job_metrics: { processing_outcome: 'processed_with_units', processed_unit_count: 1 },
      })
      await expect(
        db
          .selectFrom('atomic_unit')
          .select(['label_key', 'label_schema_version', 'value_type', 'value_json'])
          .where('tenant_id', '=', fixture.tenantId)
          .where('label_key', '=', label)
          .executeTakeFirstOrThrow()
      ).resolves.toMatchObject({
        label_key: label,
        label_schema_version: 1,
        value_type: 'enum',
        value_json: { value: visualStatus },
      })
    }
  )

  it.each([
    ['confirmed', 'EMAIL_CANDIDATE_VALIDATION_REJECTED', null],
    ['ambiguous', 'EMAIL_MATERIALIZATION_VALIDATION_FAILED', 'EMAIL_EXTRACTION_ENVELOPE_INVALID'],
    ['unresolved', 'EMAIL_MATERIALIZATION_VALIDATION_FAILED', 'EMAIL_EXTRACTION_ENVELOPE_INVALID'],
    [
      'invented',
      'EMAIL_MATERIALIZATION_VALIDATION_FAILED',
      'EMAIL_CONTACT_ID_NOT_SUPPLIED_BY_RESOLVER',
    ],
  ] as const)(
    'fails closed for %s Contact attribution through production composition',
    async (resolutionKind, expectedFailure, expectedErrorCode) => {
      await persistIncludeRule(db, fixture, 'email_message')
      await persistIncludeRule(db, fixture, 'email_thread')
      await persistIncludeRule(db, fixture, 'email_attachment')
      const attachment = await seedAttachmentFixture(db, runtimeDb, fixture, 'visibly_signed')
      const knownContactIds =
        resolutionKind === 'confirmed' || resolutionKind === 'ambiguous'
          ? await Promise.all([
              seedLinkedContact(db, fixture, 'sender@example.test'),
              ...(resolutionKind === 'ambiguous'
                ? [seedLinkedContact(db, fixture, 'second@example.test')]
                : []),
            ])
          : []
      const queued = await scheduleSource(
        runtimeDb,
        fixture,
        'email_attachment',
        attachment.attachmentId
      )
      const lease = await claim(db, fixture.tenantId, queued.preparedJobId)

      const result = await runAsFixtureWorker(fixture, () =>
        createPreparedAtomicUnitEmailProductionPipelineForDeterministicTest(
          runtimeDb,
          contactRejectingVisualExtractor(resolutionKind, knownContactIds)
        ).executeClaimed(lease)
      )

      expect(result).toMatchObject({ outcome: 'failed_terminal', completed: true })
      const settlement = await readSettlement(db, fixture.tenantId, queued.preparedJobId)
      expect(settlement.requirement_failure_code).toBe(expectedFailure)
      if (expectedErrorCode)
        expect(settlement.job_metrics).toMatchObject({ error_code: expectedErrorCode })
      await expect(
        db
          .selectFrom('atomic_unit')
          .select(({ fn }) => fn.countAll<string>().as('count'))
          .where('tenant_id', '=', fixture.tenantId)
          .executeTakeFirstOrThrow()
      ).resolves.toEqual({ count: '0' })
    }
  )

  it('automatically fills an empty phone from a new inbound signature during prepared email materialization', async () => {
    // The disposable integration DB is owned by supabase_admin, while the canonical SECURITY DEFINER
    // partition function is owned by postgres. Align only this disposable case with the function's
    // required public-schema DDL privilege; the application writer itself remains restricted to sara_app.
    await sql`GRANT CREATE ON SCHEMA public TO postgres`.execute(db)
    const body = 'Hello,\n\nAlex Example\nPhone +1 555 0101\n'
    const phone = '+1 555 0101'
    const priorActivation = process.env.SARA_CONTACT_MAIL_ENRICHMENT_FROM_UTC
    process.env.SARA_CONTACT_MAIL_ENRICHMENT_FROM_UTC =
      new Date(fixture.now.getTime() - 1).toISOString()

    try {
      await db.updateTable('email_message').set({
        body_text: body,
        body_clean_text: body,
        body_hash: createHash('sha256').update(body).digest('hex'),
        gate_state: 'done',
      }).where('tenant_id', '=', fixture.tenantId).where('id', '=', fixture.messageId).execute()
      await db.insertInto('email_qualification').values({
        tenant_id: fixture.tenantId,
        email_id: fixture.messageId,
        config_version: 'automatic-phone-test',
        config_hash: HASH_A,
        gate_decision: 'keep_normal',
        mailbox_context_json: sql`${JSON.stringify({ bulk_band: 'personal' })}::jsonb`,
      }).execute()
      await persistIncludeRule(db, fixture, 'email_message')
      await persistIncludeRule(db, fixture, 'email_thread')
      await seedSemanticReplaySource(db, runtimeDb, fixture, { body })
      const contactId = await seedLinkedContact(db, fixture, 'sender@example.test')
      const queued = await scheduleSource(runtimeDb, fixture, 'email_message', fixture.messageId)
      const lease = await claim(db, fixture.tenantId, queued.preparedJobId)

      const extractor: EmailAtomicUnitExtractorPort = {
        async preflight() { return { available: true } },
        async extract({ preparedSource }) {
          const source = preparedSource.context.contactEnrichmentSources?.find(
            item => item.direction === 'inbound' && item.senderAddress === 'sender@example.test'
          )
          const participant = preparedSource.context.participants.find(
            item => item.addressNorm === 'sender@example.test' && item.canonicalContactObjectRefIds.length === 1
          )
          if (!source || !participant) throw new Error('INTEGRATION_PHONE_SIGNATURE_SOURCE_MISSING')
          const candidate: ContactMailExtractionCandidate = {
            contactAddress: participant.addressNorm,
            candidate: {
              field: 'phone',
              value: phone,
              source: {
                mailId: source.mailId,
                mailDate: source.mailDate,
                objectRefId: source.objectRefId,
                sourceHash: source.sourceHash,
                sourceVersion: source.sourceVersion,
                excerpt: 'Alex Example\nPhone +1 555 0101',
                proof: 'Literal phone in the inbound sender signature.',
                kind: 'person_signature',
              },
            },
          }
          return { status: 'completed', candidates: [], contactCandidates: [candidate] }
        },
      }

      const result = await runAsFixtureWorker(fixture, () =>
        createPreparedAtomicUnitEmailProductionPipelineForDeterministicTest(runtimeDb, extractor, contactService)
          .executeClaimed(lease)
      )
      const settlement = await readSettlement(db, fixture.tenantId, queued.preparedJobId)
      if (!result.completed) {
        throw new Error(`INTEGRATION_PHONE_PIPELINE_NOT_COMPLETE:${result.outcome}:${JSON.stringify(settlement.job_error)}:${JSON.stringify(settlement.job_metrics)}`)
      }

      await expect(
        db.selectFrom('contact_channel_link as link')
          .innerJoin('contact_point as point', join => join
            .onRef('point.tenant_id', '=', 'link.tenant_id')
            .onRef('point.id', '=', 'link.contact_point_id'))
          .select(['link.type', 'point.value_raw'])
          .where('link.tenant_id', '=', fixture.tenantId)
          .where('link.person_id', '=', contactId)
          .where('link.type', '=', 'phone')
          .where('link.valid_to', 'is', null)
          .execute()
      ).resolves.toEqual([{ type: 'phone', value_raw: phone }])
      await expect(
        db.selectFrom('audit_revisions')
          .select('patch')
          .where('tenant_id', '=', fixture.tenantId)
          .where('table_name', '=', 'contact')
          .where('record_pk', '=', contactId)
          .where(sql<boolean>`patch->'contact_mail_enrichment'->>'field' = 'phone'`)
          .executeTakeFirstOrThrow()
      ).resolves.toMatchObject({
        patch: {
          contact_mail_enrichment: {
            field: 'phone',
            source: { mailId: fixture.messageId },
          },
        },
      })
    } finally {
      if (priorActivation === undefined) delete process.env.SARA_CONTACT_MAIL_ENRICHMENT_FROM_UTC
      else process.env.SARA_CONTACT_MAIL_ENRICHMENT_FROM_UTC = priorActivation
    }
  })

  it('replays the same governed candidate across a renewed lease without an idempotency conflict', async () => {
    await persistIncludeRule(db, fixture, 'email_message')
    await persistIncludeRule(db, fixture, 'email_thread')
    await persistIncludeRule(db, fixture, 'email_attachment')
    const attachment = await seedAttachmentFixture(db, runtimeDb, fixture, 'visibly_signed')
    const queued = await scheduleSource(
      runtimeDb,
      fixture,
      'email_attachment',
      attachment.attachmentId
    )
    const lease = await claim(db, fixture.tenantId, queued.preparedJobId)
    const sources = new KyselyPreparedAtomicUnitEmailSourceRepository(runtimeDb)
    const claimed = await runAsFixtureWorker(fixture, () => sources.loadClaimed(lease))
    if (!claimed) throw new Error('INTEGRATION_REPLAY_CLAIM_MISSING')
    const readiness = await runAsFixtureWorker(fixture, () =>
      sources.resolve({
        tenantId: fixture.tenantId,
        assetVersionId: attachment.assetVersionId,
        requirement: 'segments',
        claimedSource: {
          objectId: claimed.sourceGeneration.sourceObjectId,
          objectRefId: claimed.sourceGeneration.objectRefId,
          sourceHash: claimed.sourceGeneration.sourceHash,
          sourceVersion: claimed.sourceGeneration.sourceVersion,
        },
      })
    )
    if (readiness.state !== 'ready_reusable' || !readiness.source) {
      throw new Error('INTEGRATION_REPLAY_SOURCE_NOT_READY')
    }
    const preparedSource = readiness.source
    const extraction = await deterministicVisualExtractor(
      'document.signature_state',
      'visibly_signed'
    ).extract({
      claim: claimed,
      preparedSource,
      lane: null,
      attachmentReadiness: readiness,
      continuation: null,
      maxCandidates: MAX_EMAIL_ATOMIC_UNIT_CANDIDATES_PER_EXECUTION,
    })
    if (extraction.status !== 'completed' || extraction.candidates.length !== 1) {
      throw new Error('INTEGRATION_REPLAY_EXTRACTION_FAILED')
    }
    const envelope = new EmailAtomicUnitEvidenceMapper().map({
      envelope: extraction.candidates[0]!,
      bases: preparedSource.evidenceBases,
      expectedIndependenceGroupId: preparedSource.expectedIndependenceGroupId,
    })
    const runtime = new GovernedEmailAtomicUnitRuntime(runtimeDb)
    const {
      firstRecord,
      firstIntake,
      firstReconciliation,
      replayRecord,
      replayIntake,
      replayReconciliation,
    } = await runAsFixtureWorker(fixture, async () => {
      const workerContext = await sql<{
        tenant_id: string
        tenant_role: string
        is_platform_admin: string
      }>`
        SELECT
          current_setting('app.tenant_id', true) AS tenant_id,
          current_setting('app.tenant_role', true) AS tenant_role,
          current_setting('app.is_platform_admin', true) AS is_platform_admin
      `.execute(runtimeDb)
      expect(workerContext.rows).toEqual([
        {
          tenant_id: fixture.tenantId,
          tenant_role: 'worker',
          is_platform_admin: 'false',
        },
      ])

      const sourceRef = envelope.candidate.source_refs[0]
      const evidenceRef = envelope.candidate.evidence_refs[0]
      if (!sourceRef || !evidenceRef) {
        throw new Error('INTEGRATION_REPLAY_MAPPED_LINEAGE_MISSING')
      }
      expect(sourceRef).not.toHaveProperty('source_hash')
      const contexts = new KyselyGovernedEmailAtomicUnitContextRepository(runtimeDb)
      const [sourceContext, evidenceContext] = await Promise.all([
        contexts.resolveSourceContext(sourceRef, 'source', claimed.sourceGeneration),
        contexts.resolveSourceContext(evidenceRef, 'evidence', claimed.sourceGeneration),
      ])
      if (!sourceContext || !evidenceContext) {
        throw new Error('INTEGRATION_REPLAY_PERSISTED_LINEAGE_MISSING')
      }
      expect(sourceContext).toMatchObject({
        sourceVersion: sourceRef.source_version,
        sourceHash: claimed.sourceGeneration.sourceHash,
        exists: true,
        visible: true,
        noAiUsage: false,
      })
      expect(evidenceContext).toMatchObject({
        sourceVersion: evidenceRef.source_version,
        sourceHash: evidenceRef.source_hash,
        exists: true,
        visible: true,
        noAiUsage: false,
      })

      const validation = await runtime.validate({
        claim: claimed,
        envelope,
        preparedSource,
        candidate: envelope.candidate,
      })
      if (!validation.ok) {
        throw new Error(`INTEGRATION_REPLAY_VALIDATION_FAILED:${validation.reason}`)
      }
      expect(validation.candidate.source_refs).toMatchObject([
        {
          source_version: sourceContext.sourceVersion,
          source_hash: sourceContext.sourceHash,
        },
      ])
      expect(validation.candidate.evidence_refs).toMatchObject([
        {
          source_version: evidenceContext.sourceVersion,
          source_hash: evidenceContext.sourceHash,
          role: 'visual_confirmation',
        },
      ])

      const firstRecord = await runtime.create({
        claim: claimed,
        envelope,
        candidate: validation.candidate,
      })
      const firstIntake = await runtime.intakeCandidate(firstRecord)
      const firstReconciliation = await runtime.reconcile(firstIntake.id)

      const renewedClaim = {
        ...claimed,
        workerId: `au4-email-renewed-${randomUUID()}`,
        leaseGeneration: claimed.leaseGeneration + 1,
      }
      const replayRecord = await runtime.create({
        claim: renewedClaim,
        envelope,
        candidate: validation.candidate,
      })
      const replayIntake = await runtime.intakeCandidate(replayRecord)
      const replayReconciliation = await runtime.reconcile(replayIntake.id)
      return {
        firstRecord,
        firstIntake,
        firstReconciliation,
        replayRecord,
        replayIntake,
        replayReconciliation,
      }
    })

    expect(replayRecord.id).toBe(firstRecord.id)
    expect(replayIntake.id).toBe(firstIntake.id)
    expect(firstReconciliation).toMatchObject({ status: 'materialized' })
    expect(replayReconciliation).toMatchObject({
      status: 'materialized',
      unitId: firstReconciliation.unitId,
      operationId: firstReconciliation.operationId,
    })
  })

  it.each(['attachment', 'semantic'] as const)(
    'replays %s intake after a lost checkpoint exactly once on a new lease',
    async (mode) => {
      await persistIncludeRule(db, fixture, 'email_message')
      await persistIncludeRule(db, fixture, 'email_thread')
      await persistIncludeRule(db, fixture, 'email_attachment')
      const sourceId =
        mode === 'attachment'
          ? (await seedAttachmentFixture(db, runtimeDb, fixture, 'visibly_signed')).attachmentId
          : await seedSemanticReplaySource(db, runtimeDb, fixture)
      const queued = await scheduleSource(
        db,
        fixture,
        mode === 'attachment' ? 'email_attachment' : 'email_message',
        sourceId
      )
      const firstLease = await claim(db, fixture.tenantId, queued.preparedJobId)
      if (mode === 'semantic') {
        const repository = new KyselyPreparedAtomicUnitEmailSourceRepository(runtimeDb)
        const loaded = await runAsFixtureWorker(fixture, () => repository.loadClaimed(firstLease))
        expect(loaded).not.toBeNull()
        const generation = loaded!.sourceGeneration
        await expect(
          runAsFixtureWorker(fixture, () =>
            repository.buildForJob({
              tenant_id: generation.tenantId,
              workspace_id: generation.workspaceKey,
              object_ref_id: generation.objectRefId,
              object_type: 'email_message',
              object_id: generation.sourceObjectId,
              source_hash: generation.sourceHash,
              source_kind: 'provider_synced',
            })
          )
        ).resolves.toMatchObject({ state: 'ready' })
      }
      const baseExtractor =
        mode === 'attachment'
          ? deterministicVisualExtractor('document.signature_state', 'visibly_signed')
          : semanticReplayExtractor(db, fixture)
      let resumedCursor: string | null = null
      const extractor: EmailAtomicUnitExtractorPort = {
        preflight: (input) => baseExtractor.preflight(input),
        async extract(input) {
          if (input.continuation) {
            resumedCursor = input.continuation.cursor.sourceObjectId
            return { status: 'completed', candidates: [] }
          }
          const first = await baseExtractor.extract(input)
          if (first.status !== 'completed' || first.candidates.length !== 1) {
            throw new Error('INTEGRATION_CONTINUATION_FIRST_EXTRACTION_FAILED')
          }
          if (mode === 'semantic') return first
          return {
            status: 'partial',
            candidates: first.candidates,
            continuation: {
              schema: 'sara.email-source-continuation.v1',
              tenantId: input.claim.tenantId,
              sourceFamily: input.claim.sourceGeneration.sourceFamily,
              admissionPolicyRevision: input.claim.sourceGeneration.admissionPolicyRevision,
              admissionPolicyHash: input.claim.sourceGeneration.admissionPolicyHash,
              processingRevision: input.claim.sourceGeneration.processingRevision,
              cursor: {
                observedAt:
                  input.claim.sourceGeneration.observedAt ??
                  input.claim.sourceGeneration.recordedAt,
                sourceObjectId: input.claim.sourceGeneration.sourceObjectId,
              },
              limit: 1,
            },
            remainingUnitCount: 1,
            nextBatchSize: 1,
          }
        },
      }
      const pipeline = createPreparedAtomicUnitEmailProductionPipelineForDeterministicTest(
        runtimeDb,
        extractor
      )

      // The provider has returned before this transaction. Fail only after reconciliation has
      // actually persisted a unit, operation and outbox; every productive effect must roll back.
      let observedReconciledEffects = false
      let rolledBackMeaningHash: Buffer | null = null
      const completion = vi
        .spyOn(KyselyPreparedAtomicUnitEmailExecutionRepository.prototype, 'complete')
        .mockImplementationOnce(async function (
          this: KyselyPreparedAtomicUnitEmailExecutionRepository
        ) {
          const transaction = (this as unknown as { db: Kysely<Database> }).db
          expect(transaction.isTransaction).toBe(true)
          for (const table of [
            'atomic_unit_candidate',
            'atomic_unit',
            'atomic_unit_materialization_operation',
            'atomic_unit_outbox',
          ]) {
            const result = await sql<{
              count: string
            }>`SELECT count(*)::text AS count FROM ${sql.table(table)} WHERE tenant_id = ${fixture.tenantId}::uuid`.execute(
              transaction
            )
            expect(Number(result.rows[0]!.count), table).toBeGreaterThan(0)
          }
          rolledBackMeaningHash = (
            await transaction
              .selectFrom('atomic_unit')
              .select('canonical_meaning_hash')
              .where('tenant_id', '=', fixture.tenantId)
              .executeTakeFirstOrThrow()
          ).canonical_meaning_hash
          observedReconciledEffects = true
          return { accepted: false }
        })
      await expect(
        runAsFixtureWorker(fixture, () => pipeline.executeClaimed(firstLease))
      ).resolves.toMatchObject({
        outcome: 'failed_retryable',
        completed: false,
        processedUnitCount: 0,
      })
      completion.mockRestore()
      expect(observedReconciledEffects).toBe(true)
      for (const table of [
        'atomic_unit_candidate',
        'atomic_unit',
        'atomic_unit_materialization_operation',
        'atomic_unit_outbox',
      ]) {
        const result = await sql<{
          count: string
        }>`SELECT count(*)::text AS count FROM ${sql.table(table)} WHERE tenant_id = ${fixture.tenantId}::uuid`.execute(
          db
        )
        expect(result.rows[0]!.count, table).toBe('0')
      }
      const uncheckpointed = await db
        .selectFrom('prepared_job')
        .select(['status', 'metrics_json'])
        .where('tenant_id', '=', fixture.tenantId)
        .where('id', '=', queued.preparedJobId)
        .executeTakeFirstOrThrow()
      expect(uncheckpointed.status).toBe('retry_scheduled')
      expect(uncheckpointed.metrics_json).not.toHaveProperty('checkpoint_version')
      await db
        .updateTable('prepared_job')
        .set({ run_after: new Date(0) })
        .where('tenant_id', '=', fixture.tenantId)
        .where('id', '=', queued.preparedJobId)
        .execute()
      const replayLease = await claim(db, fixture.tenantId, queued.preparedJobId)
      expect(replayLease.leaseGeneration).toBeGreaterThan(firstLease.leaseGeneration)
      await expect(
        runAsFixtureWorker(fixture, () => pipeline.executeClaimed(replayLease))
      ).resolves.toMatchObject({
        outcome: mode === 'semantic' ? 'processed_with_units' : 'partial',
        completed: mode === 'semantic',
        processedUnitCount: 1,
      })
      const beforeReplay = await db
        .selectFrom('atomic_unit')
        .select('id')
        .where('tenant_id', '=', fixture.tenantId)
        .execute()
      expect(beforeReplay).toHaveLength(1)
      const checkpointCounts = new Map<string, string>()
      for (const table of [
        'atomic_unit_candidate',
        'atomic_unit',
        'atomic_unit_materialization_operation',
        'atomic_unit_outbox',
      ]) {
        const result = await sql<{
          count: string
        }>`SELECT count(*)::text AS count FROM ${sql.table(table)} WHERE tenant_id = ${fixture.tenantId}::uuid`.execute(
          db
        )
        const count = result.rows[0]!.count
        expect(count, table).toBe('1')
        checkpointCounts.set(table, count)
      }
      if (mode === 'semantic') {
        const persisted = await db
          .selectFrom('atomic_unit')
          .select('canonical_meaning_hash')
          .where('tenant_id', '=', fixture.tenantId)
          .executeTakeFirstOrThrow()
        expect(rolledBackMeaningHash).not.toBeNull()
        expect(persisted.canonical_meaning_hash).not.toEqual(rolledBackMeaningHash)
        return
      }
      await db
        .updateTable('prepared_job')
        .set({ run_after: new Date(0) })
        .where('tenant_id', '=', fixture.tenantId)
        .where('id', '=', queued.preparedJobId)
        .executeTakeFirstOrThrow()
      const checkpointed = await db
        .selectFrom('prepared_job')
        .select(['status', 'attempt', 'metrics_json'])
        .where('tenant_id', '=', fixture.tenantId)
        .where('id', '=', queued.preparedJobId)
        .executeTakeFirstOrThrow()
      expect(checkpointed).toMatchObject({
        status: 'pending',
        attempt: 1,
        metrics_json: { checkpoint_version: 1 },
      })
      expect(
        await db
          .selectFrom('atomic_unit')
          .select('id')
          .where('tenant_id', '=', fixture.tenantId)
          .execute()
      ).toEqual(beforeReplay)
      const secondLease = await claim(db, fixture.tenantId, queued.preparedJobId)
      expect(secondLease.leaseGeneration).toBeGreaterThan(replayLease.leaseGeneration)

      await expect(
        runAsFixtureWorker(fixture, () => pipeline.executeClaimed(secondLease))
      ).resolves.toMatchObject({
        outcome: 'processed_zero_units',
        completed: true,
        processedUnitCount: 0,
      })
      expect(resumedCursor).toBe(sourceId)
      for (const [table, count] of checkpointCounts) {
        const result = await sql<{
          count: string
        }>`SELECT count(*)::text AS count FROM ${sql.table(table)} WHERE tenant_id = ${fixture.tenantId}::uuid`.execute(
          db
        )
        expect(result.rows[0]!.count, table).toBe(count)
      }
      await expect(
        db
          .selectFrom('atomic_unit')
          .select(({ fn }) => fn.countAll<string>().as('count'))
          .where('tenant_id', '=', fixture.tenantId)
          .executeTakeFirstOrThrow()
      ).resolves.toEqual({ count: '1' })
    }
  )
})

async function seedEmailFixture(db: Kysely<Database>, tenantId: string): Promise<EmailFixture> {
  const fixture: EmailFixture = {
    tenantId,
    accountId: randomUUID(),
    containerId: randomUUID(),
    threadId: randomUUID(),
    messageId: randomUUID(),
    now: new Date(),
  }
  await ensureTenant(db, fixture.tenantId)
  await sql`
    INSERT INTO public.user_roles (user_id, tenant_id, role)
    VALUES (${ACTOR_ID}::uuid, ${fixture.tenantId}::uuid, 'admin')
    ON CONFLICT (user_id, tenant_id) DO NOTHING
  `.execute(db)
  await db
    .insertInto('integration_account')
    .values({
      id: fixture.accountId,
      tenant_id: fixture.tenantId,
      user_id: ACTOR_ID,
      provider: 'imap',
      account_label: 'AU4 email production composition',
      provider_account_id: `au4-${fixture.accountId}`,
      status: 'active',
      enabled_products: {},
      capabilities: {},
      delta_cursor: {},
      heartbeat_sync_enabled: false,
      next_sync_at: fixture.now,
      processing_attempts: 0,
    })
    .execute()
  await db
    .insertInto('external_container')
    .values({
      id: fixture.containerId,
      tenant_id: fixture.tenantId,
      user_id: ACTOR_ID,
      source_provider: 'imap',
      source_account_id: fixture.accountId,
      product: 'mail',
      container_type: 'folder',
      source_container_id: `inbox-${fixture.containerId}`,
      name: 'Inbox',
    })
    .execute()
  await db
    .insertInto('email_thread')
    .values({
      id: fixture.threadId,
      tenant_id: fixture.tenantId,
      user_id: ACTOR_ID,
      source_provider: 'imap',
      source_account_id: fixture.accountId,
      source_object_id: `thread-${fixture.threadId}`,
      provider_thread_id: `provider-thread-${fixture.threadId}`,
      subject_norm: 'au4 production composition',
      subject_canonical: 'AU4 production composition',
      last_message_at: fixture.now,
      thread_kind: 'single_message',
      message_count: 1,
      inbound_count: 1,
      outbound_count: 0,
      external_domains: sql`'["example.test"]'::jsonb`,
      participant_count: 2,
      thread_confidence: 'provider',
      thread_status: 'active',
      thread_reasoning_json: sql`'{}'::jsonb`,
      last_direction: 'inbound',
      waiting_on: 'us',
      thread_state: 'waiting_on_us',
      ingested_at: fixture.now,
      created_at: fixture.now,
      updated_at: fixture.now,
      sync_state: 'active',
      raw: sql`'{}'::jsonb`,
      ai_processing_state: 'pending',
    } as never)
    .execute()
  await db
    .insertInto('email_message')
    .values({
      id: fixture.messageId,
      tenant_id: fixture.tenantId,
      user_id: ACTOR_ID,
      thread_id: fixture.threadId,
      source_provider: 'imap',
      source_account_id: fixture.accountId,
      source_object_id: `message-${fixture.messageId}`,
      provider_message_id: `provider-message-${fixture.messageId}`,
      from_addr: sql`'{"email":"sender@example.test"}'::jsonb`,
      from_email_norm: 'sender@example.test',
      to_addrs: sql`'[{"email":"owner@example.test"}]'::jsonb`,
      to_emails_norm: sql`'["owner@example.test"]'::jsonb`,
      cc_addrs: sql`'[]'::jsonb`,
      cc_emails_norm: sql`'[]'::jsonb`,
      bcc_addrs: sql`'[]'::jsonb`,
      bcc_emails_norm: sql`'[]'::jsonb`,
      subject: 'AU4 production composition',
      body_hash: HASH_A,
      received_at: fixture.now,
      sent_at: fixture.now,
      direction: 'inbound',
      raw_headers: sql`'{}'::jsonb`,
      ingested_at: fixture.now,
      updated_at: fixture.now,
      sync_state: 'active',
      raw: sql`'{}'::jsonb`,
      spam_state: 'done',
      ai_processing_state: 'pending',
    } as never)
    .execute()
  await db
    .insertInto('email_message_container')
    .values({
      email_message_id: fixture.messageId,
      external_container_id: fixture.containerId,
      created_at: fixture.now,
    })
    .execute()
  return fixture
}

function runAsFixtureWorker<T>(fixture: EmailFixture, operation: () => Promise<T>): Promise<T> {
  return runWithDatabaseTenantContext(
    {
      tenantId: fixture.tenantId,
      userId: ACTOR_ID,
      tenantRole: 'worker',
      isPlatformAdmin: false,
    },
    operation
  )
}

async function persistIncludeRule(
  db: Kysely<Database>,
  fixture: EmailFixture,
  sourceFamily: EmailSemanticSourceFamily,
  options: { expectedRevision?: number; enabled?: boolean } = {}
) {
  return new SemanticSourceAdmissionRuleService(
    db as unknown as Kysely<SemanticSourceAdmissionDatabase>
  ).persistRevision(
    { tenantId: fixture.tenantId, createdBy: ACTOR_ID },
    {
      operationId: randomUUID(),
      expectedRevision: options.expectedRevision ?? 0,
      selector: normalizeSemanticSourceSelector({
        sourceFamily,
        sourceObjectRefId: null,
        sourceAccountId: fixture.accountId,
        externalContainerId: null,
        partyRole: 'any',
        partyMatchType: null,
        partyMatchValue: null,
        direction: 'any',
      }),
      overrides: normalizeSemanticSourceAdmissionOverrides({
        enabled: options.enabled ?? true,
        admissionAction: 'include',
        processingPolicy: 'local_only',
        historyStartAt: new Date(fixture.now.getTime() - 86_400_000).toISOString(),
        historyEndAt: new Date(fixture.now.getTime() + 86_400_000).toISOString(),
        includeThreadContext: true,
        includeAttachments: true,
        attachmentMimeAllowlist: ['application/pdf'],
        maxAttachmentBytes: 10_000_000,
        priority: 1,
      }),
    }
  )
}

function registrationService(db: Kysely<Database>) {
  const messages = new KyselyEmailMessageSemanticSourceRepository(db)
  const threads = new KyselyEmailThreadSemanticSourceRepository(db)
  const attachments = new KyselyEmailAttachmentSemanticSourceRepository(db)
  const reader: EmailSemanticSourceReaderPort = {
    readCurrent: async (input) => {
      if (input.sourceFamily === 'email_message') return messages.readRegistrationSource(input)
      if (input.sourceFamily === 'email_thread') return threads.readRegistrationSource(input)
      return attachments.readRegistrationSource(input)
    },
  }
  return new EmailSemanticSourceRegistrationService(
    reader,
    new KyselyEmailSemanticSourceRegistrationRepository(db, claimFenceIdentity)
  )
}

async function registerSource(
  db: Kysely<Database>,
  sourceFamily: EmailSemanticSourceFamily,
  tenantId: string,
  sourceObjectId: string
) {
  // Registration must run inside canonical tenant context: the object_ref lifecycle trigger is a
  // SECURITY DEFINER fenced by app_current_tenant_id(), so without this context its prepared_job
  // cancel silently matches zero rows and the stale-settlement restore cannot succeed.
  const registration = await runWithDatabaseTenantContext(
    {
      tenantId,
      userId: null,
      tenantRole: 'worker',
      isPlatformAdmin: false,
    },
    () =>
      registrationService(db).register({
        tenantId,
        sourceFamily,
        sourceObjectId,
      })
  )
  if (registration.status !== 'registered') {
    const detail = 'detail' in registration && registration.detail ? `:${registration.detail}` : ''
    throw new Error(
      `INTEGRATION_SOURCE_REGISTRATION_FAILED:${registration.status}:${registration.reason}${detail}`
    )
  }
  return registration
}

async function scheduleSource(
  db: Kysely<Database>,
  fixture: EmailFixture,
  sourceFamily: EmailSemanticSourceFamily,
  sourceObjectId: string
) {
  const requirements = new PreparedObjectRequirementService(db)
  const trigger = new EmailSemanticSourceAdmissionTrigger({
    registration: registrationService(db),
    admission: createSemanticSourceAdmissionService(db),
    requirements: {
      ensureGeneration: async (input) => {
        const requirement = await requirements.ensureGeneration(input)
        if (requirement.source_version === null) {
          throw new Error('INTEGRATION_REQUIREMENT_SOURCE_VERSION_MISSING')
        }
        return { ...requirement, source_version: requirement.source_version }
      },
      markSemanticProcessingOutcome: (input) => requirements.markSemanticProcessingOutcome(input),
    },
    ledger: new PreparedWorkLedgerService(db),
  })
  const result = await runAsFixtureWorker(fixture, () =>
    trigger.dispatch({
      tenantId: fixture.tenantId,
      sourceFamily,
      sourceObjectId,
    })
  )
  if (result.status !== 'queued') {
    throw new Error(`INTEGRATION_SOURCE_SCHEDULE_FAILED:${result.status}:${result.reason}`)
  }
  return result
}

async function claim(
  db: Kysely<Database>,
  tenantId: string,
  preparedJobId: string
): Promise<PreparedAtomicUnitEmailMaterializationLease> {
  const workerId = `au4-email-${randomUUID()}`
  const result = await new PreparedWorkLedgerService(db).claim({
    tenantId,
    preparedJobId,
    workerId,
    leaseSeconds: 180,
  })
  if (!result.claimed || !result.envelope) throw new Error('INTEGRATION_CLAIM_FAILED')
  return {
    tenantId,
    preparedJobId,
    workerId,
    leaseGeneration: result.envelope.leaseGeneration,
  }
}

async function terminalizeFixturePreparedWork(
  db: Kysely<Database>,
  tenantId: string
): Promise<void> {
  const active = await db
    .selectFrom('prepared_job')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('status', 'in', ['pending', 'retry_scheduled', 'running'])
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute()
  const ledger = new PreparedWorkLedgerService(db)
  for (const job of active) {
    await ledger.cancel({
      tenantId,
      preparedJobId: job.id,
      reason: 'managed_v2_fixture_teardown',
    })
  }
  const remaining = await db
    .selectFrom('prepared_job')
    .select('id')
    .where('tenant_id', '=', tenantId)
    .where('status', 'in', ['pending', 'retry_scheduled', 'running'])
    .executeTakeFirst()
  if (remaining) throw new Error('INTEGRATION_FIXTURE_ACTIVE_PREPARED_WORK_REMAINS')
}

function jsonb(value: unknown) {
  return sql`${JSON.stringify(value)}::jsonb`
}

async function seedAttachmentFixture(
  db: Kysely<Database>,
  runtimeDb: Kysely<Database>,
  fixture: EmailFixture,
  visualStatus: 'visibly_signed' | 'visibly_stamped'
): Promise<AttachmentFixture> {
  await registerSource(runtimeDb, 'email_message', fixture.tenantId, fixture.messageId)
  await registerSource(runtimeDb, 'email_thread', fixture.tenantId, fixture.threadId)
  const attachment: AttachmentFixture = {
    attachmentId: randomUUID(),
    assetId: randomUUID(),
    assetVersionId: randomUUID(),
    currentPageId: randomUUID(),
    stalePageId: randomUUID(),
    assetVersionSourceHash: '',
  }
  const documentText = 'Signed contract fixture'
  await db
    .insertInto('assets')
    .values({
      id: attachment.assetId,
      tenant_id: fixture.tenantId,
      owner_id: ACTOR_ID,
      title: 'Signed contract',
      original_filename: 'contract.pdf',
      mime: 'application/pdf',
      size_bytes: documentText.length,
      read_only: true,
      no_ai_usage: false,
      current_version: 1,
      status: 'ready',
      deleted_at: null,
      created_at: fixture.now,
      updated_at: fixture.now,
    } as never)
    .execute()
  await db
    .insertInto('asset_versions')
    .values({
      id: attachment.assetVersionId,
      asset_id: attachment.assetId,
      version_number: 1,
      storage_bucket: 'managed-v2-fixture',
      storage_path: `fixtures/${attachment.assetVersionId}.pdf`,
      filename: 'contract.pdf',
      mime: 'application/pdf',
      size_bytes: documentText.length,
      checksum: HASH_B,
      metadata: {},
      status: 'ready',
      created_by: ACTOR_ID,
      deleted_at: null,
      created_at: fixture.now,
      updated_at: fixture.now,
    })
    .execute()
  await db
    .insertInto('asset_text')
    .values({
      asset_version_id: attachment.assetVersionId,
      text_plain: documentText,
      text_source: 'pdf_native',
      confidence: 1,
      char_count: documentText.length,
      content_hash: HASH_A,
      coverage_status: 'complete',
      extraction_version: 'asset_text.v1',
      metadata_json: {},
    })
    .execute()
  await db
    .insertInto('asset_text_segment')
    .values({
      id: randomUUID(),
      tenant_id: fixture.tenantId,
      asset_id: attachment.assetId,
      asset_version_id: attachment.assetVersionId,
      segment_index: 0,
      segment_kind: 'text',
      text_exact: documentText,
      text_search: documentText,
      char_start: 0,
      char_end: documentText.length,
      page_number: 1,
      sheet_name: null,
      row_start: null,
      row_end: null,
      extraction_version: PREPARED_ASSET_ALGORITHM_VERSIONS.segments,
      content_hash: HASH_A,
      metadata_json: {
        readiness_config_version: PREPARED_ASSET_CONFIG_VERSIONS.segments,
      },
      created_at: fixture.now,
      updated_at: fixture.now,
    })
    .execute()
  await db
    .insertInto('email_attachment')
    .values({
      id: attachment.attachmentId,
      tenant_id: fixture.tenantId,
      user_id: ACTOR_ID,
      email_message_id: fixture.messageId,
      source_provider: 'imap',
      source_account_id: fixture.accountId,
      source_object_id: `attachment-${attachment.attachmentId}`,
      filename: 'contract.pdf',
      mime_type: 'application/pdf',
      size_bytes: documentText.length,
      asset_id: attachment.assetId,
      asset_version_id: attachment.assetVersionId,
      dam_ingest_status: 'ready',
      dam_error: null,
      is_inline: false,
      content_id: null,
      disposition: 'attachment',
      provider_part_id: 'part-1',
      source_etag: HASH_A,
      source_last_modified_at: fixture.now,
      created_at: fixture.now,
      ingested_at: fixture.now,
      updated_at: fixture.now,
      deleted_at: null,
      sync_state: 'active',
      raw: {},
    })
    .execute()
  await db
    .insertInto('email_attachment_source')
    .values({
      id: randomUUID(),
      tenant_id: fixture.tenantId,
      user_id: ACTOR_ID,
      email_attachment_id: attachment.attachmentId,
      source_provider: 'imap',
      source_account_id: fixture.accountId,
      provider_message_id: `provider-message-${fixture.messageId}`,
      provider_attachment_id: `provider-attachment-${attachment.attachmentId}`,
      fetch_hint: {},
      created_at: fixture.now,
    })
    .execute()

  const metadata = new PreparedObjectMetadataService(db)
  const versionRef = await metadata.registerObjectRef({
    tenantId: fixture.tenantId,
    objectType: 'asset_version',
    objectId: attachment.assetVersionId,
    sourceKind: 'system_created',
    sourceProvider: 'sara',
    sourcePayload: { asset_id: attachment.assetId, checksum: HASH_B },
    noAiUsage: false,
  })
  const inspection = {
    signature_visual_inspection: {
      schema: 'sara.signature-visual-inspection.v1',
      performed: true,
      status: visualStatus,
      scope: 'page',
    },
  }
  await db
    .insertInto('prepared_visual_evidence_page')
    .values([
      {
        id: attachment.currentPageId,
        tenant_id: fixture.tenantId,
        asset_id: attachment.assetId,
        asset_version_id: attachment.assetVersionId,
        page_number: 1,
        render_profile_version: 'managed-v2-fixture.v1',
        status: 'available',
        derivative_id: null,
        source_hash: versionRef.source_hash,
        reason_code: null,
        metadata_json: inspection,
        prepared_at: fixture.now,
        invalidated_at: null,
        created_at: fixture.now,
        updated_at: fixture.now,
      },
      {
        id: attachment.stalePageId,
        tenant_id: fixture.tenantId,
        asset_id: attachment.assetId,
        asset_version_id: attachment.assetVersionId,
        page_number: 2,
        render_profile_version: 'managed-v2-fixture.v1',
        status: 'available',
        derivative_id: null,
        source_hash: versionRef.source_hash,
        reason_code: 'SUPERSEDED',
        metadata_json: inspection,
        prepared_at: fixture.now,
        invalidated_at: fixture.now,
        created_at: fixture.now,
        updated_at: fixture.now,
      },
    ])
    .execute()
  for (const pageId of [attachment.currentPageId, attachment.stalePageId]) {
    await metadata.registerObjectRef({
      tenantId: fixture.tenantId,
      objectType: 'prepared_document_page',
      objectId: pageId,
      sourceKind: 'system_created',
      sourceProvider: 'sara',
      sourcePayload: { asset_version_id: attachment.assetVersionId, page_id: pageId },
      noAiUsage: false,
    })
  }
  await registerSource(runtimeDb, 'email_attachment', fixture.tenantId, attachment.attachmentId)
  return { ...attachment, assetVersionSourceHash: versionRef.source_hash }
}

async function seedLinkedContact(
  db: Kysely<Database>,
  fixture: EmailFixture,
  email: string
): Promise<string> {
  const contactId = randomUUID()
  await db
    .insertInto('contact')
    .values({
      id: contactId,
      tenant_id: fixture.tenantId,
      first_name: 'AU4',
      last_name: 'Contact',
      formality: 'unknown',
      preferred_language: 'unknown',
      gender: 'unknown',
      contacts: { email },
      tags: {},
      notes: null,
      metadata: {},
      created_at: fixture.now,
      updated_at: fixture.now,
    } as never)
    .execute()
  await new PreparedObjectMetadataService(db).registerObjectRef({
    tenantId: fixture.tenantId,
    objectType: 'contact',
    objectId: contactId,
    sourceKind: 'system_created',
    sourceProvider: 'sara',
    sourcePayload: { contact_id: contactId, primary_email: email },
    noAiUsage: false,
  })
  await db
    .insertInto('email_contact_link')
    .values({
      tenant_id: fixture.tenantId,
      email_message_id: fixture.messageId,
      contact_id: contactId,
      link_role: 'from',
      link_source: 'exact_contact_point',
      confidence: 1,
      created_at: fixture.now,
    })
    .execute()
  return contactId
}

function contactRejectingVisualExtractor(
  resolutionKind: 'confirmed' | 'ambiguous' | 'unresolved' | 'invented',
  knownContactIds: readonly string[]
): EmailAtomicUnitExtractorPort {
  const base = deterministicVisualExtractor('document.signature_state', 'visibly_signed')
  return {
    preflight: (input) => base.preflight(input),
    async extract(input) {
      const extracted = await base.extract(input)
      if (extracted.status !== 'completed' || extracted.candidates.length !== 1) {
        throw new Error('INTEGRATION_CONTACT_BASE_EXTRACTION_FAILED')
      }
      const envelope = extracted.candidates[0]!
      const contactId =
        resolutionKind === 'invented' ? randomUUID() : (knownContactIds[0] ?? randomUUID())
      const sourceParticipantRef = envelope.authorship.sourceActorRef
      const subjectResolution = EmailSubjectResolutionSchema.parse(
        resolutionKind === 'unresolved'
          ? { kind: 'unresolved', sourceParticipantRef }
          : resolutionKind === 'ambiguous'
            ? { kind: 'ambiguous', candidateContactIds: knownContactIds }
            : resolutionKind === 'confirmed'
              ? { kind: 'confirmed', contactId }
              : { kind: 'deterministic', contactId }
      )
      const contact = {
        tenant_id: input.claim.tenantId,
        object_type: 'contact' as const,
        object_id: contactId,
      }
      const rejectedEnvelope = {
        ...envelope,
        candidate: {
          ...envelope.candidate,
          meaning: { ...envelope.candidate.meaning, subject: contact },
          scopes: { primary: { class: 'object' as const, ref: contact }, additional: [] },
        },
        subjectResolution,
      } satisfies EmailExtractionCandidate
      return {
        status: 'completed',
        candidates: [rejectedEnvelope],
      }
    },
  }
}

function deterministicVisualExtractor(
  label: 'document.signature_state' | 'document.stamp_state',
  visualStatus: 'visibly_signed' | 'visibly_stamped'
): EmailAtomicUnitExtractorPort {
  return {
    async preflight() {
      return { available: true }
    },
    async extract({ claim, preparedSource }) {
      const basis = preparedSource.evidenceBases[0]
      if (!basis || basis.evidence.kind !== 'page') {
        throw new Error('INTEGRATION_CURRENT_PAGE_EVIDENCE_MISSING')
      }
      const evidence = basis.evidence
      const assetVersionSourceVersion = basis.sourceVersions.find(
        (version) => version.object.object_type === 'asset_version'
      )?.sourceVersion
      if (!assetVersionSourceVersion) {
        throw new Error('INTEGRATION_ASSET_VERSION_SOURCE_VERSION_MISSING')
      }
      const candidate = AtomicUnitCandidateV1Schema.parse({
        id: randomUUID(),
        tenant_id: claim.tenantId,
        state: 'pending',
        meaning: {
          subject: evidence.assetVersionRef,
          label: { key: label, version: 1 },
          unit_type: 'observation',
          value: { type: 'enum', value: visualStatus },
          qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
        },
        scopes: {
          primary: { class: 'object', ref: evidence.assetVersionRef },
          additional: [],
        },
        source_refs: [
          {
            object: evidence.attachmentRef,
            source_version: claim.sourceGeneration.sourceVersion,
            source_hash: claim.sourceGeneration.sourceHash,
            locator: { type: 'whole_object' },
            role: 'contextual',
            observed_at: claim.sourceGeneration.observedAt,
            visibility_scope: 'tenant',
            sensitivity: 'normal',
            trust_tier: 'connected_provider',
            allowed_use: ['candidate_generation', 'audit'],
          },
        ],
        evidence_refs: [
          {
            object: evidence.assetVersionRef,
            source_version: assetVersionSourceVersion,
            source_hash: evidence.textHash,
            locator: { type: 'document_page', page_ref: evidence.pageRef },
            role: 'supporting',
            observed_at: basis.observedAt,
            visibility_scope: 'tenant',
            sensitivity: 'normal',
            trust_tier: 'connected_provider',
            allowed_use: ['candidate_generation', 'audit'],
          },
        ],
        contradiction_refs: [],
        proposed_support: 'supported',
        confidence: { kind: 'deterministic' },
        persistence_intent: 'object_scoped',
        origin: { kind: 'deterministic', key: 'email.attachment.visual-state', version: '1' },
        semantic_fingerprint: '0'.repeat(64),
        idempotency_key: `managed-v2-email-${label}-${evidence.pageRef.object_id}`,
        reason_code: 'deterministic_extraction',
        limitations: [],
      })
      const envelope = EmailExtractionCandidateSchema.parse({
        schema: 'sara.email-extraction-candidate.v1',
        candidate,
        sourceGeneration: claim.sourceGeneration,
        evidence: [evidence],
        authorship: basis.authorship,
        subjectResolution: null,
        independenceGroupId: preparedSource.expectedIndependenceGroupId,
        admissionPolicyRevision: claim.sourceGeneration.admissionPolicyRevision,
        admissionPolicyHash: claim.sourceGeneration.admissionPolicyHash,
      })
      return { status: 'completed', candidates: [envelope] }
    },
  }
}

async function readSettlement(db: Kysely<Database>, tenantId: string, preparedJobId: string) {
  return db
    .selectFrom('prepared_job as job')
    .innerJoin('prepared_object_requirement as requirement', (join) =>
      join
        .onRef('requirement.tenant_id', '=', 'job.tenant_id')
        .onRef('requirement.id', '=', 'job.requirement_id')
    )
    .select([
      'job.status as job_status',
      'job.lease_owner as job_lease_owner',
      'job.lease_generation as job_lease_generation',
      'job.error_json as job_error',
      'job.metrics_json as job_metrics',
      'requirement.state as requirement_state',
      'requirement.is_current as requirement_is_current',
      'requirement.retry_status as requirement_retry_status',
      'requirement.failure_code as requirement_failure_code',
      'requirement.failure_retryable as requirement_failure_retryable',
    ])
    .where('job.tenant_id', '=', tenantId)
    .where('job.id', '=', preparedJobId)
    .executeTakeFirstOrThrow()
}

/** Isolated prerequisite state only: this fixture is not a rollout qualification or activation. */
async function seedSemanticReplaySource(
  db: Kysely<Database>,
  runtimeDb: Kysely<Database>,
  fixture: EmailFixture,
  options: { body?: string; subject?: string; family?: 'email_message' | 'email_thread' } = {}
) {
  const body = options.body ?? 'The release is approved.'
  await db
    .updateTable('email_message')
    .set({
      ...(options.subject === undefined ? {} : { subject: options.subject }),
      body_clean_text: body,
      body_hash: createHash('sha256').update(body).digest('hex'),
    })
    .where('tenant_id', '=', fixture.tenantId)
    .where('id', '=', fixture.messageId)
    .execute()
  await registerSource(runtimeDb, 'email_message', fixture.tenantId, fixture.messageId)
  await registerSource(runtimeDb, 'email_thread', fixture.tenantId, fixture.threadId)
  const ref = await db
    .selectFrom('object_ref')
    .select('id')
    .where('tenant_id', '=', fixture.tenantId)
    .where('object_type', '=', 'email_message')
    .where('object_id', '=', fixture.messageId)
    .executeTakeFirstOrThrow()
  if (body.length > 0)
    await db
      .insertInto('source_text_segment')
      .values({
        id: randomUUID(),
        tenant_id: fixture.tenantId,
        object_ref_id: ref.id,
        object_source_id: null,
        source_text_table: 'email_message_clean_body',
        source_text_id: fixture.messageId,
        segment_type: 'paragraph',
        segment_index: 0,
        page_number: null,
        section_label: null,
        start_char: 0,
        end_char: body.length,
        text: body,
        text_hash: createHash('sha256').update(body).digest('hex'),
        language: 'en',
        extraction_method: 'email_message_clean_body',
        quality_state: 'usable',
        created_at: fixture.now,
      })
      .execute()
  const capabilityId =
    EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY[options.family ?? 'email_message']
  const capabilityVersion = EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION
  const scorecardId = randomUUID()
  await db
    .insertInto('tool_broker_capability_scorecard')
    .values({
      id: scorecardId,
      tenant_id: fixture.tenantId,
      capability_id: capabilityId,
      capability_version: capabilityVersion,
      eval_run_id: null,
      idempotency_key: `isolated-replay:${scorecardId}`,
      scorecard_schema_version: TOOL_BROKER_SCORECARD_SCHEMA,
      scorecard_hash: HASH_A,
      status: 'passed',
      sample_size: 1,
      critical_regression_count: 0,
      metrics_json: {},
      gates_json: sql<[]>`'[]'::jsonb`,
      failures_json: sql<[]>`'[]'::jsonb`,
      created_at: fixture.now,
    })
    .execute()
  const decision = {
    tenantId: fixture.tenantId,
    capabilityId,
    capabilityVersion,
    idempotencyKey: `isolated-replay:${randomUUID()}`,
    fromStage: null,
    toStage: 'canary' as const,
    decision: 'applied' as const,
    emergencyDisabled: false,
    scorecardId,
    reason:
      'Isolated transaction fixture prerequisite; no runtime activation or quality qualification',
    decidedBy: ACTOR_ID,
    evidence: { transition: { target_scorecard_required: true } },
  }
  await new KyselyToolBrokerRolloutStore(db).insertDecision({
    ...decision,
    decisionHash: hashToolBrokerRolloutDecision(decision),
  })
  return fixture.messageId
}

function semanticReplayExtractor(
  db: Kysely<Database>,
  fixture: EmailFixture
): EmailAtomicUnitExtractorPort {
  let extractionCount = 0
  return {
    async preflight() {
      return { available: true }
    },
    async extract(input) {
      extractionCount += 1
      const attemptId = randomUUID()
      const now = new Date()
      // Authoritative accounting fixture for a deterministic model response; no external egress.
      await db
        .insertInto('ai_provider_attempt')
        .values({
          id: attemptId,
          idempotency_key: `email-replay:${attemptId}`,
          tenant_id: fixture.tenantId,
          actor_kind: 'service',
          actor_user_id: null,
          service_principal: 'email-replay-integration-test',
          logical_request_id: `logical:${attemptId}`,
          trace_id: null,
          run_id: null,
          thread_id: fixture.threadId,
          job_id: input.claim.preparedJobId,
          message_id: fixture.messageId,
          batch_item_id: null,
          tool_round: null,
          retry_number: 0,
          parent_attempt_id: null,
          workload: 'email_atomic_unit_extraction',
          runtime_key: 'email_atomic_unit_extraction',
          lane: 'email',
          agent_id: null,
          hat_id: null,
          profile_id: null,
          binding_id: null,
          provider: 'openai',
          resolved_provider: 'openai',
          requested_model: 'test-model',
          resolved_model: 'test-model',
          credential_id: null,
          protocol: 'responses',
          endpoint_fingerprint: HASH_A,
          stream_requested: false,
          request_max_output_tokens: 32000,
          started_at: now,
          deadline_at: null,
          created_at: now,
        })
        .execute()
      await db
        .insertInto('ai_provider_attempt_outcome')
        .values({
          attempt_id: attemptId,
          tenant_id: fixture.tenantId,
          terminal_status: 'succeeded',
          ended_at: now,
          latency_ms: 1,
          stream_completed: true,
          http_status: 200,
          provider_request_id: null,
          reported_model: 'test-model',
          input_tokens: null,
          cached_input_tokens: null,
          cache_write_input_tokens: null,
          output_tokens: null,
          reasoning_tokens: null,
          total_tokens: null,
          audio_input_tokens: null,
          audio_output_tokens: null,
          other_units: {},
          usage_quality: 'unknown',
          raw_provider_usage: null,
          usage_parser_version: 'isolated-fixture-v1',
          provider_error_type: null,
          provider_error_code: null,
          error_class: null,
          error_code: null,
          created_at: now,
        })
        .execute()
      const provenance = await new KyselyEmailAtomicUnitProviderArtifactRepository(
        db
      ).registerSuccessful({
        tenantId: fixture.tenantId,
        preparedJobId: input.claim.preparedJobId,
        attemptId,
      })
      const compiled = compileEmailAtomicUnitSemanticCandidates({
        claim: input.claim,
        preparedSource: input.preparedSource,
        provider: 'openai',
        model: 'test-model',
        provenance,
        modelEnvelope: {
          abstain: false,
          abstention_reason: null,
          proposals: [
            {
              basis_index: input.preparedSource.evidenceBases.findIndex(
                (basis) => basis.promptText === 'The release is approved.'
              ),
              category: 'decision',
              label_key: 'email.confirmed_decision',
              summary:
                extractionCount === 1
                  ? 'The release is approved.'
                  : 'Approval has been granted for the release.',
              attribution: 'sender_explicit',
              subject_selection: { kind: 'unresolved' },
              confidence: 0.99,
            },
          ],
        },
      })
      expect(compiled.skippedCodes).toEqual([])
      expect(compiled.candidates).toHaveLength(1)
      return { status: 'completed', candidates: compiled.candidates }
    },
  }
}
