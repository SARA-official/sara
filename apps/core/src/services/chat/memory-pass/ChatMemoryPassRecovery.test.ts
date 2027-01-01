import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../../../tests/recording-kysely'
const m = vi.hoisted(() => ({ ensure: vi.fn(), settings: vi.fn(), access: vi.fn(), learning: vi.fn() }))
vi.mock('../../prepared-work/PreparedWorkLedgerService', () => ({PreparedWorkLedgerService:class {ensure=m.ensure}}))
vi.mock('../../TenantSettingsService', () => ({TenantSettingsService:class {getSetting=m.settings}}))
vi.mock('../../TenantAccessService', () => ({TenantAccessService:class {resolveTenantContextFresh=m.access}}))
vi.mock('../../../settings/semantic-memory/SemanticMemoryLearningPolicy', () => ({ semanticMemoryLearningAllowed: m.learning }))
import { memoryPassRecoveryEligibility, verifiedMemoryPassKeeperLockFailure, recoverChatMemoryPass } from './ChatMemoryPassRecovery'
import { chatMemoryPassRunId } from './ChatMemoryPassTrigger'
import { chatMessageSourcePayload, hashCanonicalJson } from '../ChatAtomicUnitSourceRegistrationService'
const id=(n:number)=>`${String(n).padStart(8,'0')}-1111-4111-8111-111111111111`
const input={tenantId:id(1),userId:id(2),turnId:id(3)}
const base={causes:[],failedReasons:['PROVIDER_ERROR'],archived:false,ownerMatches:true,withdrawn:false,compaction:false}
const leaseCode='MEMORY_PASS_LEASE_INVALID'
function keeperLockProof() {
  return {
    original:{id:id(9),status:'permanent_error',object_ref_id:null,attempt:1,lease_generation:'1',error_json:{cause_code:leaseCode}},
    pass:{stop_reason:'memory_pass_failed',error_json:{cause_code:leaseCode},tool_scope_snapshot_json:{
      kind:'chat_memory_pass',prepared_job_id:id(9),source_run_id:id(4),phase_timestamps:{
        model_1_finished_at:'2026-11-09T09:39:19.657Z',commit_started_at:'2026-11-09T09:39:19.657Z'}}},
    sourceRun:{id:id(4),run_type:'heartbeat'},
    steps:[{result_json:{tool_result:{pass:{status:'failed',failure_code:leaseCode},
      entries:[{kind:'chat_note',outcome:'unconfirmed',unit_id:null}]}}}],
  }
}

describe('system-fault eligibility, without interpreting provider prose', () => {
  it('admits a concrete lease code only with server-verified keeper-lock evidence', () => {
    const valid={...base,causes:[leaseCode],failedReasons:[leaseCode]}
    expect(verifiedMemoryPassKeeperLockFailure(keeperLockProof())).toBe(true)
    expect(memoryPassRecoveryEligibility(valid).eligible).toBe(false)
    expect(memoryPassRecoveryEligibility({...valid,verifiedKeeperLockFailure:true})).toEqual({eligible:true,reason:`ELIGIBLE:${leaseCode}`})
    expect(memoryPassRecoveryEligibility({...valid,verifiedKeeperLockFailure:true,causes:[leaseCode,'SOURCE_POLICY_BLOCKED']}).eligible).toBe(false)
    expect(memoryPassRecoveryEligibility({...valid,verifiedKeeperLockFailure:true,failedReasons:['MEMORY_PASS_ACCESS_DENIED']}).eligible).toBe(false)
    // A flag alone is not a legacy lease-failure classification.
    expect(memoryPassRecoveryEligibility({...valid,verifiedKeeperLockFailure:true,causes:[]}).eligible).toBe(false)
  })
  it.each(['archived','withdrawn','compaction'] as const)('verified lease evidence never overrides current %s', flag => {
    expect(memoryPassRecoveryEligibility({...base,causes:[leaseCode],failedReasons:[leaseCode],
      verifiedKeeperLockFailure:true,[flag]:true}).eligible).toBe(false)
  })
  it.each([
    (proof:ReturnType<typeof keeperLockProof>)=>{proof.original.status='running'},
    (proof:ReturnType<typeof keeperLockProof>)=>{proof.original.attempt=2},
    (proof:ReturnType<typeof keeperLockProof>)=>{proof.original.lease_generation='2'},
    (proof:ReturnType<typeof keeperLockProof>)=>{Object.assign(proof.original,{object_ref_id:id(20)})},
    (proof:ReturnType<typeof keeperLockProof>)=>{proof.pass.error_json.cause_code='MEMORY_PASS_ACCESS_DENIED'},
    (proof:ReturnType<typeof keeperLockProof>)=>{proof.pass.stop_reason='memory_pass_completed'},
    (proof:ReturnType<typeof keeperLockProof>)=>{proof.pass.tool_scope_snapshot_json.prepared_job_id=id(20)},
    (proof:ReturnType<typeof keeperLockProof>)=>{proof.pass.tool_scope_snapshot_json.source_run_id=id(20)},
    (proof:ReturnType<typeof keeperLockProof>)=>{proof.sourceRun.run_type='system'},
    (proof:ReturnType<typeof keeperLockProof>)=>{Object.assign(proof.pass.tool_scope_snapshot_json.phase_timestamps,{commit_finished_at:'2026-11-09T09:40:00Z'})},
    (proof:ReturnType<typeof keeperLockProof>)=>{proof.pass.tool_scope_snapshot_json.phase_timestamps.commit_started_at=undefined as never},
    (proof:ReturnType<typeof keeperLockProof>)=>{proof.pass.tool_scope_snapshot_json.phase_timestamps.model_1_finished_at=undefined as never},
    (proof:ReturnType<typeof keeperLockProof>)=>{proof.steps=[]},
    (proof:ReturnType<typeof keeperLockProof>)=>{proof.steps[0]!.result_json.tool_result.entries=[]},
    (proof:ReturnType<typeof keeperLockProof>)=>{proof.steps[0]!.result_json.tool_result.entries[0]!.kind='fact'},
    (proof:ReturnType<typeof keeperLockProof>)=>{proof.steps[0]!.result_json.tool_result.entries[0]!.outcome='executed'},
    (proof:ReturnType<typeof keeperLockProof>)=>{Object.assign(proof.steps[0]!.result_json.tool_result.entries[0]!,{unit_id:id(20)})},
  ])('rejects incomplete or conflicting server evidence %#', mutate => {
    const proof=keeperLockProof();mutate(proof)
    expect(verifiedMemoryPassKeeperLockFailure(proof)).toBe(false)
  })
  it.each(['PROVIDER_OUTPUT_LIMIT_REQUIRED','PROVIDER_ERROR','TIMEOUT','HTTP_402','HTTP_429'])('admits %s', code => {
    expect(memoryPassRecoveryEligibility({...base,causes:[code]}).eligible).toBe(true)
  })
  it.each(['MEMORY_PASS_THREAD_ARCHIVED','MEMORY_PASS_ACCESS_DENIED','SOURCE_POLICY_BLOCKED','42501',
    'MEMORY_PASS_SCHEMA_INVALID','MEMORY_PASS_SOURCE_FENCE_INVALID','unknown', 'private provider prose'])('denial %s wins over coarse provider class', code => {
    expect(memoryPassRecoveryEligibility({...base,causes:['PROVIDER_ERROR',code]}).eligible).toBe(false)
  })
  it.each(['archived','withdrawn','compaction'] as const)('current %s blocks a historical provider fault', flag => {
    expect(memoryPassRecoveryEligibility({...base,[flag]:true}).eligible).toBe(false)
  })
  it('never lets a provider cause override a conflicting permission or schema failure class',()=>{
    for(const reason of ['MEMORY_PASS_ACCESS_DENIED','SOURCE_POLICY_BLOCKED','SCHEMA_INVALID'])
      expect(memoryPassRecoveryEligibility({...base,causes:['PROVIDER_ERROR'],failedReasons:[reason]}).eligible).toBe(false)
  })
  it('allows the pre-R90 stored class but rejects unproven or mixed classifications', () => {
    expect(memoryPassRecoveryEligibility(base)).toEqual({eligible:true,reason:'ELIGIBLE_LEGACY_CLASS:PROVIDER_ERROR'})
    expect(memoryPassRecoveryEligibility({...base,failedReasons:[]} ).eligible).toBe(false)
    expect(memoryPassRecoveryEligibility({...base,failedReasons:['PROVIDER_ERROR','INTERNAL']} ).eligible).toBe(false)
  })
})

function fixture(options: {archived?:boolean;deleted?:boolean;trashed?:boolean;evidenceTrashed?:boolean;derivationTrashed?:boolean;cause?:string;foreign?:boolean;disabled?:boolean;verifiedLease?:boolean;leaseGeneration?:number;jobAttempt?:number;jobStatus?:string;sourceType?:string;commitFinished?:boolean;entryKind?:string;explicitRetryGrant?:boolean;conflictingFailure?:boolean}={}) {
  const meta={source_run_id:id(4),session_id:id(5),thread_id:id(6),requested_by_user_id:input.userId,user_message_id:id(7),reply_message_id:id(8)}
  const lease=options.verifiedLease?keeperLockProof():undefined
  const cause=options.cause??(lease?leaseCode:null),reason=lease?leaseCode:'PROVIDER_ERROR'
  const recorded=createRecordingKysely(index=>{
    const query=recorded.queries[index]!, text=query.sql
    if(text.includes('from "audit_activity" as "retry_grant"')) return options.explicitRetryGrant?[{id:id(12)}]:[]
    if(text.startsWith('update "prepared_job"')) return []
    if(text.includes('"chat_turn" as "turn"')) return options.foreign?[]:[{id:input.turnId,thread_id:id(6),agent_session_id:id(5),user_message_id:id(7),final_message_id:id(8),is_archived:options.archived??false,cancel_requested_at:null}]
    if(text.includes('from "chat_turn"')) return options.foreign?[]:[{id:input.turnId}]
    if(text.includes('from "prepared_job"')) return query.parameters.includes(`chat-memory-pass:${input.turnId}`)
      ? [{...lease?.original,id:id(9),status:options.jobStatus??'permanent_error',attempt:options.jobAttempt??lease?.original.attempt,lease_generation:options.leaseGeneration??lease?.original.lease_generation,metrics_json:{memory_pass:meta},error_json:{cause_code:cause,failed_reason:reason}}]
      : [{id:id(10),status:'pending'}]
    if(text.includes('from "agent_session_run"')) {
      if(query.parameters.includes(id(4))) return [{id:id(4),run_type:options.sourceType??'heartbeat'}]
      const pass=lease?{...lease.pass,tool_scope_snapshot_json:{...lease.pass.tool_scope_snapshot_json,
        phase_timestamps:{...lease.pass.tool_scope_snapshot_json.phase_timestamps,
          ...(options.commitFinished?{commit_finished_at:'2026-11-09T09:40:00Z'}:{})}}}:{}
      return [{...pass,stop_reason:'memory_pass_failed',error_json:{cause_code:cause,failed_reason:reason}}]
    }
    if(text.includes('from "agent_session_step"')) return lease
      ? [{error_json:{cause_code:cause,failed_reason:reason},result_json:{tool_result:{
          pass:{status:'failed',failure_code:cause,failed_reason:reason},
          entries:[{kind:options.entryKind??'chat_note',outcome:'unconfirmed',unit_id:null}]}}}]
      : [{error_json:{},result_json:{tool_result:{pass:{failed_reason:'PROVIDER_ERROR',
          ...(options.conflictingFailure?{failure_code:'SOURCE_POLICY_BLOCKED'}:{})}}}}]
    if(text.includes('from "chat_messages"')) return options.deleted?[{id:id(8)}]:[{id:id(7)},{id:id(8)}]
    if(text.includes('from "atomic_unit_trash"')) return (options.trashed||options.evidenceTrashed||options.derivationTrashed)?[{unit_id:id(11)}]:[]
    throw Error('Unexpected query: '+text)
  })
  m.settings.mockResolvedValue({enabled:!options.disabled,dry_run:false,catalog_variant:true})
  return recorded
}
beforeEach(()=>{
  vi.clearAllMocks()
  m.ensure.mockResolvedValue({id:id(10)})
  m.access.mockResolvedValue({tenantId:input.tenantId,memberships:[{tenant_id:input.tenantId,role:'user'}]})
  m.learning.mockResolvedValue(true)
})

const repairInput = { ...input, repairPreferenceUnitId: id(21) }
const quote = 'For future TEST tasks, do not send mail without my approval.'
function ruleRepairFixture(options: {
  archived?: boolean; inactive?: boolean; foreign?: boolean; withdrawn?: boolean; quoteCleared?: boolean
  rule?: boolean; sender?: string; evidence?: boolean; edited?: boolean; sourceBlocked?: boolean
} = {}) {
  const original = {
    id: id(9), status: 'completed', metrics_json: { memory_pass: {
      source_run_id: id(4), session_id: id(5), thread_id: id(6), requested_by_user_id: input.userId,
      user_message_id: id(7), reply_message_id: id(8),
    } },
  }
  const message = {
    id: id(7), thread_id: id(6), role: 'user' as const, content: 'TEST rule. ' + quote,
    reasoning_content: null, agent_session_id: null, agent_session_run_id: null, chat_turn_id: null,
    ai_context_enabled: true, ai_context_toggled_at: null, ai_context_toggled_by: null, created_at: new Date('2026-11-29T11:00:00Z'),
  }
  const sourceHash = hashCanonicalJson(chatMessageSourcePayload(message))
  const locator = { type: 'text_span', segment_ref: { tenant_id: input.tenantId, object_type: 'chat_message', object_id: message.id },
    start_offset: message.content.indexOf(quote), end_offset: message.content.length }
  const jobs = new Map<string, { id: string; status: string; error_json?: Record<string, string> }>()
  m.ensure.mockImplementation(async ({ idempotencyKey }: { idempotencyKey: string }) => {
    const job = { id: id(10 + jobs.size), status: 'pending' }
    jobs.set(idempotencyKey, job)
    return job
  })
  const recorded = createRecordingKysely(index => {
    const { sql, parameters } = recorded.queries[index]!
    if (sql.includes('"chat_turn" as "turn"')) return [{ id: input.turnId, thread_id: id(6), agent_session_id: id(5),
      user_message_id: message.id, final_message_id: id(8), is_archived: options.archived ?? false, cancel_requested_at: null }]
    if (sql.includes('from "chat_turn"')) return parameters.includes(input.userId) ? [{ id: input.turnId }] : []
    if (sql.includes('from "prepared_job"')) {
      if (parameters.includes(`chat-memory-pass:${input.turnId}`)) return [original]
      return [...jobs].filter(([key, job]) => parameters.includes(key) || parameters.includes(job.id))
        .map(([, job]) => job)
    }
    if (sql.includes('from "agent_session_run"')) return [{ stop_reason: 'memory_pass_completed' }]
    if (sql.includes('from "chat_messages" as "message"')) return options.sourceBlocked ? [] : [{ ...message,
      content: options.edited ? message.content + ' Changed.' : message.content,
      ref_id: id(22), source_version: 1, source_hash: sourceHash,
      message_params: { sender: { class: options.sender ?? 'owner' } },
    }]
    if (sql.includes('from "atomic_unit" as "unit"')) {
      if (parameters.includes('chat.stable_constraint')) return options.rule ? [{ id: id(23) }] : []
      if (sql.includes('"atomic_unit_head"')) return options.inactive ? [] : [{ id: id(21) }]
      return options.foreign ? [] : [{ id: id(21), value_json: { type: 'structured', schema_id: 'preference.v1',
        fields: { dimension: 'communication', preference: quote } } }]
    }
    if (sql.includes('from "atomic_unit_evidence" as "evidence"')) {
      if (options.evidence === false) return []
      if (options.quoteCleared && !sql.includes('"evidence"."quote_text" is null')) return []
      return [{ locator_json: locator, quote_text: options.quoteCleared ? null : quote }]
    }
    if (sql.includes('from "atomic_unit_trash"')) return options.withdrawn ? [{ unit_id: id(21) }] : []
    throw Error('Unexpected query: ' + sql)
  })
  m.settings.mockResolvedValue({ enabled: true, dry_run: false, catalog_variant: true })
  return { ...recorded, jobs }
}

describe('verbatim rule repair on a completed original pass', () => {
  it('queues the same recovery run and job for the exact original evidence on replay', async () => {
    const { db, queries } = ruleRepairFixture()
    const first = await recoverChatMemoryPass(db, repairInput)
    expect(await recoverChatMemoryPass(db, repairInput)).toEqual(first)
    expect(first).toMatchObject({ status: 'pending', prepared_job_id: id(10), recovery_of_job_id: id(9) })
    expect(first).not.toMatchObject({ run_id: chatMemoryPassRunId(input.tenantId, input.turnId) })
    expect(m.ensure).toHaveBeenCalledTimes(1)
    expect(m.ensure).toHaveBeenCalledWith(expect.objectContaining({
      idempotencyKey: expect.stringMatching(new RegExp(`^chat-memory-pass:rule-repair:${input.turnId}:[0-9a-f]{64}$`)),
      metrics: { memory_pass: expect.objectContaining({ purpose: 'rule_repair', repair_rule_from_preference_unit_id: id(21) }) },
    }))
    const citations = queries.find(q => q.sql.includes('from "atomic_unit_evidence" as "evidence"'))!
    expect(citations.parameters).toEqual(expect.arrayContaining([input.tenantId, id(21), id(22), quote, '1']))
  })

  it('returns the same active rule after AU7 clears the withdrawn preference quote', async () => {
    const state = { inactive: false, withdrawn: false, quoteCleared: false, rule: false }
    const { db, jobs, queries } = ruleRepairFixture(state)
    await recoverChatMemoryPass(db, repairInput)
    const [{ idempotencyKey }] = m.ensure.mock.calls[0]!
    jobs.set(idempotencyKey, { id: id(10), status: 'completed' })
    state.rule = true
    const completed = await recoverChatMemoryPass(db, repairInput)
    expect(completed).toEqual({ status: 'completed', rule_unit_id: id(23) })

    state.inactive = true
    state.withdrawn = true
    state.quoteCleared = true
    const replayStart = queries.length
    await expect(recoverChatMemoryPass(db, repairInput)).resolves.toEqual(completed)
    const replay = queries.slice(replayStart)
    const lookup = replay.find(query => query.parameters.includes('chat.stable_constraint'))!
    expect(lookup.sql).toContain('"evidence"."quote_text" =')
    expect(lookup.sql).toContain('evidence.locator_json =')
    expect(lookup.parameters).toEqual(expect.arrayContaining([input.tenantId, input.userId, id(22), quote, '1']))
    expect(replay.some(query => query.parameters.includes('user.communication_preference') &&
      query.sql.includes('"atomic_unit_head"'))).toBe(false)
    await expect(recoverChatMemoryPass(db, { ...repairInput, userId: id(24) }))
      .rejects.toMatchObject({ code: 'MEMORY_PASS_RECOVERY_NOT_FOUND' })

    state.rule = false
    await expect(recoverChatMemoryPass(db, repairInput))
      .rejects.toMatchObject({ reason: 'RULE_REPAIR_VERBATIM_EVIDENCE_REQUIRED' })
    expect(m.ensure).toHaveBeenCalledTimes(1)
    expect(jobs.size).toBe(1)
  })

  it.each([
    [{ archived: true }, 'RULE_REPAIR_ORIGINAL_TURN_UNAVAILABLE'],
    [{ inactive: true }, 'RULE_REPAIR_PREFERENCE_NOT_ACTIVE'],
    [{ quoteCleared: true }, 'RULE_REPAIR_VERBATIM_EVIDENCE_REQUIRED'],
    [{ withdrawn: true }, 'RULE_REPAIR_SOURCE_WITHDRAWN'],
    [{ sender: 'owner_delegate' }, 'RULE_REPAIR_OWNER_SOURCE_UNAVAILABLE'],
    [{ sender: 'owner_attributed' }, 'RULE_REPAIR_OWNER_SOURCE_UNAVAILABLE'],
    [{ edited: true, inactive: true, quoteCleared: true, rule: true }, 'RULE_REPAIR_OWNER_SOURCE_UNAVAILABLE'],
    [{ sourceBlocked: true, inactive: true, quoteCleared: true, rule: true }, 'RULE_REPAIR_OWNER_SOURCE_UNAVAILABLE'],
    [{ evidence: false }, 'RULE_REPAIR_VERBATIM_EVIDENCE_REQUIRED'],
  ] as const)('rejects invalid current authority and evidence %j', async (options, reason) => {
    await expect(recoverChatMemoryPass(ruleRepairFixture(options).db, repairInput)).rejects.toMatchObject({ reason })
    expect(m.ensure).not.toHaveBeenCalled()
  })

  it('preserves a failed attempt, admits a new run under the same repair key and replays the active rule', async () => {
    const state = { rule: false }
    const { db, jobs } = ruleRepairFixture(state)
    const first = await recoverChatMemoryPass(db, repairInput)
    const [{ idempotencyKey, metrics }] = m.ensure.mock.calls[0]!
    const failed = { id: id(10), status: 'permanent_error',
      error_json: { repair_rejection_reason: 'MEMORY_SOURCE_AUTHORSHIP_UNVERIFIED' } }
    jobs.set(idempotencyKey, failed)

    const retry = await recoverChatMemoryPass(db, repairInput)
    expect(retry).toMatchObject({ status: 'pending', prepared_job_id: id(11), recovery_of_job_id: id(9) })
    expect(retry).not.toMatchObject({ run_id: metrics.memory_pass.pass_run_id })
    expect(m.ensure).toHaveBeenLastCalledWith(expect.objectContaining({
      idempotencyKey: `${idempotencyKey}:${failed.id}`,
      metrics: { memory_pass: expect.objectContaining({
        repair_source_key: metrics.memory_pass.repair_source_key, repair_retry_of_job_id: failed.id,
      }) },
    }))
    expect(jobs.get(idempotencyKey)).toEqual(failed)
    expect(await recoverChatMemoryPass(db, repairInput)).toEqual(retry)

    jobs.set(`${idempotencyKey}:${failed.id}`, { id: id(11), status: 'completed' })
    state.rule = true
    const completed = await recoverChatMemoryPass(db, repairInput)
    expect(completed).toEqual({ status: 'completed', rule_unit_id: id(23) })
    expect(await recoverChatMemoryPass(db, repairInput)).toEqual(completed)
    await expect(recoverChatMemoryPass(db, { ...repairInput, userId: id(24) }))
      .rejects.toMatchObject({ code: 'MEMORY_PASS_RECOVERY_NOT_FOUND' })
    expect(m.ensure).toHaveBeenCalledTimes(2)
    expect(jobs.size).toBe(2)
    expect(first).toMatchObject({ status: 'pending', prepared_job_id: failed.id })
  })

  it('withholds a foreign preference and exposes a skipped repair rejection', async () => {
    await expect(recoverChatMemoryPass(ruleRepairFixture({ foreign: true }).db, repairInput))
      .rejects.toMatchObject({ code: 'MEMORY_PASS_RECOVERY_NOT_FOUND' })
    expect(m.ensure).not.toHaveBeenCalled()
    const { db, jobs } = ruleRepairFixture()
    await recoverChatMemoryPass(db, repairInput)
    const [{ idempotencyKey }] = m.ensure.mock.calls[0]!
    const reason = 'source_unavailable'
    jobs.set(idempotencyKey, { id: id(10), status: 'skipped', error_json: { cause_code: reason } })
    await expect(recoverChatMemoryPass(db, repairInput))
      .rejects.toMatchObject({ code: 'MEMORY_PASS_RECOVERY_INELIGIBLE', reason })
    expect(m.ensure).toHaveBeenCalledTimes(1)
  })
})
describe('governed admission with real compiled SQL and in-memory ledger port',()=>{
  it.each(['40P01','MEMORY_PASS_SCHEMA_INVALID'])('requires the explicit bound grant for a paid R139 %s retry',async cause=>{
    const denied=fixture({cause,jobAttempt:3,leaseGeneration:3})
    await expect(recoverChatMemoryPass(denied.db,input)).rejects.toMatchObject({code:'MEMORY_PASS_RECOVERY_INELIGIBLE'})
    expect(m.ensure).not.toHaveBeenCalled()
    const {db,queries}=fixture({cause,jobAttempt:3,leaseGeneration:3,explicitRetryGrant:true})
    const result=await recoverChatMemoryPass(db,input)
    expect(result).toMatchObject({recovery_attempt:1,recovery_of_job_id:id(9),prepared_job_id:id(10)})
    const grant=queries.find(q=>q.sql.includes('from "audit_activity" as "retry_grant"'))!
    expect(grant.parameters).toEqual(expect.arrayContaining([input.tenantId,input.userId,input.turnId,id(9),
      chatMemoryPassRunId(input.tenantId,input.turnId),'3',JSON.stringify({cause_code:cause,failed_reason:'PROVIDER_ERROR'}),
      cause==='40P01'?'R139_564_M11_ONE_RETRY':'R139_564_M14_ONE_RETRY']))
    expect(grant.sql).toContain('ai_provider_attempt_outcome')
    expect(grant.sql).toContain('first_response_sha256')
    expect(grant.sql).toContain('original_job_error')
    const cap=queries.find(q=>q.sql.startsWith('update "prepared_job"'))!
    expect(cap.sql).toContain('"max_attempts"')
    expect(cap.parameters).toEqual(expect.arrayContaining([1,input.tenantId,id(10),'chat_memory_pass']))
    expect(cap.parameters).not.toContain(id(9))
  })
  it.each([{archived:true},{deleted:true},{trashed:true},{conflictingFailure:true},{cause:'MEMORY_PASS_SOURCE_FENCE_INVALID'}])(
    'the explicit grant cannot override revocation or other concrete causes: %j',async denied=>{
      const {db,queries}=fixture({cause:'40P01',jobAttempt:3,leaseGeneration:3,explicitRetryGrant:true,...denied})
      await expect(recoverChatMemoryPass(db,input)).rejects.toMatchObject({code:'MEMORY_PASS_RECOVERY_INELIGIBLE'})
      expect(m.ensure).not.toHaveBeenCalled()
      expect(queries.some(q=>q.sql.includes('from "audit_activity"'))).toBe(false)
    })
  it('an explicit grant still requires fresh owner membership',async()=>{
    const {db}=fixture({cause:'40P01',jobAttempt:3,leaseGeneration:3,explicitRetryGrant:true})
    m.access.mockResolvedValue({tenantId:input.tenantId,memberships:[]})
    await expect(recoverChatMemoryPass(db,input)).rejects.toMatchObject({code:'MEMORY_PASS_RECOVERY_NOT_FOUND'})
    expect(m.ensure).not.toHaveBeenCalled()
  })
  it('derives keeper-lock admission from original rows and reuses the fixed recovery slot',async()=>{
    const {db,queries}=fixture({verifiedLease:true})
    const result=await recoverChatMemoryPass(db,input)
    expect(result).toMatchObject({recovery_attempt:1,recovery_of_job_id:id(9)})
    expect(m.ensure).toHaveBeenCalledTimes(1)
    const boundSource=queries.find(query=>query.sql.includes('from "agent_session_run"')&&query.parameters.includes(id(4)))!
    expect(boundSource.parameters).toEqual(expect.arrayContaining([input.tenantId,id(4),id(5),input.turnId]))
  })
  it.each([
    {verifiedLease:false,cause:leaseCode},
    {verifiedLease:true,leaseGeneration:2},
    {verifiedLease:true,jobAttempt:2},
    {verifiedLease:true,jobStatus:'running'},
    {verifiedLease:true,sourceType:'system'},
    {verifiedLease:true,commitFinished:true},
    {verifiedLease:true,entryKind:'fact'},
    {verifiedLease:true,cause:'SOURCE_POLICY_BLOCKED'},
    {verifiedLease:true,deleted:true},
    {verifiedLease:true,trashed:true},
    {verifiedLease:true,archived:true},
  ])('never enqueues an unverified, reclaimed or revoked lease failure: %j',async options=>{
    const {db}=fixture(options)
    await expect(recoverChatMemoryPass(db,input)).rejects.toMatchObject({code:'MEMORY_PASS_RECOVERY_INELIGIBLE'})
    expect(m.ensure).not.toHaveBeenCalled()
  })
  it('ignores a caller-supplied verification flag and still requires fresh membership',async()=>{
    await expect(recoverChatMemoryPass(fixture({cause:leaseCode}).db,
      {...input,verifiedKeeperLockFailure:true} as typeof input)).rejects.toMatchObject({code:'MEMORY_PASS_RECOVERY_INELIGIBLE'})
    expect(m.ensure).not.toHaveBeenCalled()
    const {db}=fixture({verifiedLease:true});m.access.mockResolvedValue({tenantId:input.tenantId,memberships:[]})
    await expect(recoverChatMemoryPass(db,input)).rejects.toMatchObject({code:'MEMORY_PASS_RECOVERY_NOT_FOUND'})
    expect(m.ensure).not.toHaveBeenCalled()
  })
  it('repeated requests use one fixed new key/run, preserving original turn and job',async()=>{
    const {db,queries}=fixture()
    const first=await recoverChatMemoryPass(db,input),second=await recoverChatMemoryPass(db,input)
    expect(second).toEqual(first)
    expect(first.run_id).not.toBe(chatMemoryPassRunId(input.tenantId,input.turnId))
    expect(first).toMatchObject({recovery_attempt:1,recovery_of_job_id:id(9),status:'pending'})
    for(const [args] of m.ensure.mock.calls) expect(args).toMatchObject({
      idempotencyKey:`chat-memory-pass:recovery:${input.turnId}:1`,sourceJobId:input.turnId,
      metrics:{memory_pass:{recovery_attempt:1,recovery_of_job_id:id(9),model_resolution:'current_thread_profile',pass_run_id:first.run_id}}})
    expect(queries.filter(q=>q.sql.endsWith('for no key update'))).toHaveLength(2)
    expect(queries.every(q=>q.sql.startsWith('select'))).toBe(true)
    const withdrawal=queries.find(q=>q.sql.includes('from \"atomic_unit_trash\"'))!
    expect(withdrawal.sql).toContain('atomic_unit_evidence')
    expect(withdrawal.sql).toContain('atomic_unit_derivation_source')
    expect(withdrawal.parameters).toEqual(expect.arrayContaining([input.tenantId,input.turnId,id(7),id(8)]))
    const reads=queries.filter(q=>q.sql.includes('"chat_turn" as "turn"'))
    expect(reads.every(q=>q.parameters.includes(input.tenantId)&&q.parameters.includes(input.userId))).toBe(true)
  })
  it.each([{archived:true},{deleted:true},{trashed:true},{evidenceTrashed:true},{derivationTrashed:true},{cause:'SOURCE_POLICY_BLOCKED'},{disabled:true}])('never ensures a denied source: %j',async options=>{
    const {db}=fixture(options)
    await expect(recoverChatMemoryPass(db,input)).rejects.toMatchObject({code:options.disabled?'MEMORY_PASS_RECOVERY_DISABLED':'MEMORY_PASS_RECOVERY_INELIGIBLE'})
    expect(m.ensure).not.toHaveBeenCalled()
  })
  it('does not expose a foreign turn, or a revoked membership',async()=>{
    await expect(recoverChatMemoryPass(fixture({foreign:true}).db,input)).rejects.toMatchObject({code:'MEMORY_PASS_RECOVERY_NOT_FOUND'})
    const {db}=fixture();m.access.mockResolvedValue({tenantId:input.tenantId,memberships:[]})
    await expect(recoverChatMemoryPass(db,input)).rejects.toMatchObject({code:'MEMORY_PASS_RECOVERY_NOT_FOUND'})
    expect(m.ensure).not.toHaveBeenCalled()
  })
})
