import { beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import { createRecordingKysely } from '../../tests/recording-kysely'
import type { AtomicUnitGovernedActionInput } from './AtomicUnitGovernedActionCoordinator'
import { assertOwnChatOrRunFact, KyselyAtomicUnitGovernedSemanticAdapter } from './AtomicUnitGovernedSemanticAdapter'

const { enqueue } = vi.hoisted(() => ({ enqueue: vi.fn() }))
vi.mock('../prepared-work/PreparedRetrievalPipelineService', () => ({
  PreparedRetrievalPipelineService: class { ensureCorrectedUnitRepresentation = enqueue },
}))
vi.mock('../memory/MemoryFirewallService', () => ({ MemoryFirewallService: class {} }))
vi.mock('./AtomicUnitRuntimeFactory', () => ({ createAtomicUnitFingerprintRuntime: vi.fn() }))
vi.mock('./AtomicUnitStore', () => ({ KyselyAtomicUnitPersistenceAdapter: class {},
  canonicalJson: JSON.stringify, stableHash: vi.fn(), stableOperationId: vi.fn(),
}))

const tenantId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const unitId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const input = { action: 'correct', tenantId } as AtomicUnitGovernedActionInput
const semantic = { status: 'unit_correct', staleReadsBlocked: false,
  details: { replacementUnitId: unitId, exposureState: 'active', exactRetry: false } }

beforeEach(() => { enqueue.mockReset().mockResolvedValue([{ id: 'representation-job' }]) })

// apply reads its persisted policy before entering the post-commit path. Keep that real SQL
// executor while controlling only the transaction outcome these representation tests exercise.
function postCommitDatabase(execute: () => Promise<unknown>) {
  const { db } = createRecordingKysely(() => [])
  Object.defineProperty(db, 'transaction', { value: () => ({ execute }) })
  return db
}

describe('AU7 correction post-commit representation arrival', () => {
  it.each([false, true])('enqueues the exact replacement after commit, including exact retry=%s', async (exactRetry) => {
    const events: string[] = []
    const result = { ...semantic, details: { ...semantic.details, exactRetry } }
    const db = postCommitDatabase(async () => { events.push('commit'); return result })
    enqueue.mockImplementation(async () => { events.push('enqueue'); return [] })
    expect(await new KyselyAtomicUnitGovernedSemanticAdapter(db).apply(input, 'operation')).toBe(result)
    expect(events).toEqual(['commit', 'enqueue'])
    expect(enqueue).toHaveBeenCalledTimes(1)
    expect(enqueue).toHaveBeenCalledWith({ tenantId, unitId })
  })

  it('does not enqueue a failed transaction', async () => {
    const db = postCommitDatabase(async () => { throw new Error('rollback') })
    await expect(new KyselyAtomicUnitGovernedSemanticAdapter(db).apply(input, 'operation')).rejects.toThrow('rollback')
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('does not render or reactivate an inactive historical correction', async () => {
    const db = postCommitDatabase(async () => ({ ...semantic,
      details: { ...semantic.details, exposureState: 'inactive' } }))
    await new KyselyAtomicUnitGovernedSemanticAdapter(db).apply(input, 'operation')
    expect(enqueue).not.toHaveBeenCalled()
  })

  it('reports committed indexing-pending failure through the existing resumable request contract', async () => {
    const db = postCommitDatabase(async () => semantic)
    enqueue.mockRejectedValue(new Error('queue unavailable'))
    await expect(new KyselyAtomicUnitGovernedSemanticAdapter(db).apply(input, 'operation')).rejects.toMatchObject({
      code: 'AU7_REPRESENTATION_ENQUEUE_RETRY_REQUIRED', statusCode: 502,
      message: 'The correction is committed; search indexing is pending. Retry the same request.',
    })
  })
})


describe('AU7 withdrawal of a fact read in an earlier run of the same private thread', () => {
  function authorizationFixture(allowed: boolean) {
    const queries: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      return { rows: query.sql.includes('AS allowed')
        ? [{allowed: query.sql.includes('AND count(*)>0') ? allowed : false}] : [] }
    } }) as never
    const db = new Kysely<any>({dialect:{createAdapter:()=>new PostgresAdapter(),createDriver:()=>driver,
      createIntrospector:instance=>new PostgresIntrospector(instance),createQueryCompiler:()=>new PostgresQueryCompiler()}})
    return {db,queries}
  }
  const request = {tenantId, actorUserId:'cccccccc-cccc-4ccc-8ccc-cccccccccccc',targetId:unitId} as AtomicUnitGovernedActionInput

  it('binds the source artifact to its own run and both actual principals to one private thread, while permitting different sessions', async () => {
    const {db,queries}=authorizationFixture(true)
    try {
      await expect(assertOwnChatOrRunFact(db as never,request)).resolves.toBeUndefined()
      const authorization=queries.find(query=>query.sql.includes('AND count(*)>0'))!
      expect(authorization.sql).toContain('writer_run.id=candidate.origin_run_id')
      expect(authorization.sql).toContain("run.id::text=COALESCE(candidate.inherited_policy_json->>'source_run_id',candidate.origin_run_id::text)")
      expect(authorization.sql).toContain("step.run_id=run.id")
      expect(authorization.sql).toContain("step.id::text=candidate.inherited_policy_json->>'source_step_id'")
      expect(authorization.sql).toContain('AND run.id=ref.object_id')
      expect(authorization.sql).toContain('run.id=writer_run.id OR (')
      expect(authorization.sql).toContain("candidate.inherited_policy_json->>'writer_run_id'=writer_run.id::text")
      expect(authorization.sql).toContain('run.finished_at<=writer_run.started_at')
      expect(authorization.sql).toContain('step.created_at<=writer_run.started_at')
      expect(authorization.sql).toContain("candidate.inherited_policy_json->'source_scope'->>'tenantId'=")
      expect(authorization.sql).toContain("candidate.inherited_policy_json->'source_scope'->>'userId'=")
      expect(authorization.sql).toContain("writer_turn.requested_by_user_id=")
      expect(authorization.sql).toContain("turn.requested_by_user_id=")
      expect(authorization.sql).toContain('writer_turn.thread_id=session.source_entity_id')
      expect(authorization.sql).toContain("writer_thread.visibility='private'")
      expect(authorization.sql).toContain("origin_thread.visibility='private'")
      expect(authorization.sql).not.toContain('writer_session.id=session.id')
      // This widening never drops the current source/ref policy or exact successful artifact proof.
      for (const predicate of ['ref.deleted_at IS NULL AND NOT ref.no_ai_usage',
        "step.result_status='success'", 'evidence.source_version=source.source_version',
        'evidence.source_hash=source.source_hash',
        "evidence.locator_json->'artifact_ref'->>'object_id'=run.id::text",
        "evidence.locator_json->'result_path'=jsonb_build_array('steps','step-'||step.id::text,'tool_result')"])
        expect(authorization.sql).toContain(predicate)
      expect(authorization.parameters).toContain(request.actorUserId)
      expect(authorization.parameters).toContain(request.tenantId)
      expect(authorization.parameters).toContain(request.targetId)
    } finally {await db.destroy()}
  })

  it('accepts native B mail lineage only through its exact committed observation candidate and authenticated source run', async () => {
    const {db,queries}=authorizationFixture(true)
    try {
      await expect(assertOwnChatOrRunFact(db as never,request)).resolves.toBeUndefined()
      const authorization=queries.find(query=>query.sql.includes('AND count(*)>0'))!
      const start=authorization.sql.indexOf("(ref.object_type='email_message'")
      const native=authorization.sql.slice(start,authorization.sql.indexOf("(ref.object_type='chat_run'",start))
      expect(start).toBeGreaterThan(0)
      for (const proof of [
        "ref.source_kind='provider_synced'", "ref.visibility_scope IN ('scope','tenant')", 'unit.label_schema_version=3',
        'source.source_version=ref.source_version::text', "encode(source.source_hash,'hex')=ref.source_hash",
        'mail_materialization.operation_id=source.origin_operation_id',
        'mail_evidence.origin_operation_id=mail_materialization.operation_id',
        'mail_candidate_source.canonical_address_hash=source.canonical_address_hash',
        'mail_candidate_evidence.canonical_address_hash=mail_evidence.canonical_address_hash',
        'mail_candidate_evidence.quote_text=mail_evidence.quote_text',
        "mail_candidate.inherited_policy_json->>'schema'='sara.run.tool-statement.v1'",
        "mail_candidate.inherited_policy_json->>'producer_key'='run-tool-remember-v1'",
        "mail_candidate.inherited_policy_json->>'source_actor_user_id'=",
        "mail_candidate.inherited_policy_json->>'writer_run_id'=mail_run.id::text",
        "mail_candidate.inherited_policy_json->>'source_run_id'=mail_run.id::text",
        "mail_candidate.inherited_policy_json->'source_scope'->>'userId'=",
        "mail_candidate.inherited_policy_json->'source_scope'->>'tenantId'=",
        "mail_candidate.inherited_policy_json->'source_scope'->>'agentId'=mail_session.agent_id::text",
        "mail_writer_step.tool_key='knowledge_remember'", 'mail_turn.requested_by_user_id=',
        "mail_thread.visibility='private'", 'NOT mail_thread.is_archived',
        "mail_origin.role='system'", 'mail_origin.ai_context_enabled',
        "mail_run.tool_scope_snapshot_json->'proactive'->>'source_turn_id'=mail_turn.id::text",
        "mail_snapshot.event_payload=mail_run.tool_scope_snapshot_json->'proactive'",
        "mail_wake.event_payload->>'message_id'=mail_origin.id::text",
        "mail_wake.event_payload->'session_wake_cause'->>'cause_id'=mail_wake.id::text",
        'mailbox_read_setting', 'readable_mailbox', 'native_mail.deleted_at IS NULL',
        "native_mail.sync_state<>'tombstoned'", 'mail_withheld.no_ai_usage',
        "mail_evidence.locator_type='text_span'",
        "mail_evidence.locator_json->'segment_ref'->>'object_id'=native_mail.id::text",
        "mail_evidence.policy_snapshot_json->'provenance'->>'origin'='proactive_wake'",
        'length(mail_evidence.quote_text)>0',
      ]) expect(native).toContain(proof)
      // Appended confirmations retain their own immutable observation authority, not the unit creator.
      expect(native).not.toContain('mail_materialization.operation_id=unit.creation_operation_id')
      // A committed observation is not a second write or an after-commit tool success claim.
      expect(native).not.toContain("mail_writer_step.result_status='success'")
      expect(native).not.toContain("->'mail'->>'mail_id'")
      expect(native).not.toContain("->'mail'->>'run_id'")
      expect(native).not.toContain('lease_expires_at')
      expect(authorization.sql).toContain("step.result_status='success'") // historical artifact path is unchanged
      expect(authorization.parameters).toContain(request.actorUserId)
      expect(authorization.parameters).toContain(request.tenantId)
    } finally {await db.destroy()}
  })

  it('keeps a denied SQL authorization decision denied rather than treating saved writer metadata as permission', async () => {
    const {db}=authorizationFixture(false)
    try {
      await expect(assertOwnChatOrRunFact(db as never,request)).rejects.toMatchObject({code:'AU7_OPERATION_DENIED',statusCode:403})
    } finally {await db.destroy()}
  })
})
