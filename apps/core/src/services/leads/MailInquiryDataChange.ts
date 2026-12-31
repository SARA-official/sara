import { upsertMailInquirySession, readMailInquiryPriorJournal, insertMailInquiryJournal, completeMailInquiryJournal, agentSessionScope } from '../../db/repositories/agentSession'
import { createHash, randomUUID } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import type { Database } from '../../config/database'
import type { CanonicalAgentExecutorInput } from '../../ai-employees/canonical/tools/executor/shared'
import { dataChangeObservationContract } from '../../ai-employees/canonical/runtime/dataChangeProvenance'
import { decodeDataChange } from '../../ai-employees/canonical/runtime/dataChange'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { tenantAccessService } from '../TenantAccessService'
import { readUnassignedHatId } from '../hat-context'
import { readMailInquiryLeadSetting } from './MailInquiryLeadSetting'
import { getEffectivePolicyForPrincipal, resolveTeamAgentPrincipal } from '../../coreengine/registry/teamRegistry'
import { readMailInquiryCandidate, type MailInquiryCandidate } from './MailInquiryCandidates'

type Db = Kysely<Database> | Transaction<Database>
export interface MailInquiryDataChangeInput {
  scope: { tenantId: string; userId: string }
  mail: MailInquiryCandidate
  pipelineRunId: string
  workerId: string
  attempt: number
  agentId: string
  payload: { operation: 'data.change'; arguments: Record<string, unknown> }
  canonicalKey: string
  boardId: string
  leadEntityTypeId: string
  signal?: AbortSignal
}
export interface MailInquiryRecordChangeContext {
  readonly leadEntityTypeId: string
  readonly boardId: string
  readonly canonicalKey: string
  readonly mailId: string
  readonly threadId: string
  readonly pipelineRunId: string
  revalidate(): Promise<void>
  runEffect<T>(effect: () => Promise<T>): Promise<T>
  idempotency(suffix: string): string
}
// Only this module can bind an execution object. No model/runtime flag can mint this capability.
const admitted = new WeakMap<CanonicalAgentExecutorInput, MailInquiryRecordChangeContext>()
export const mailInquiryRecordChangeContext = (input: CanonicalAgentExecutorInput) => admitted.get(input) ?? null
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const object = (value: unknown): Record<string, unknown> | null => value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
export function mailInquiryClassificationHash(mail: MailInquiryCandidate): string {
  return hash([mail.sourceHash,mail.classificationUpdatedAt,mail.classificationModel,mail.inquiryConfidence,mail.classificationReason])
}

async function assertSetting(db: Db, tenantId: string): Promise<void> {
  // The intake owner already holds the existing shared setting admission; never nest its lock.
  if (!await readMailInquiryLeadSetting(db,tenantId)) throw new Error('MAIL_INQUIRY_LEADS_DISABLED')
}

/** Reusable before contact/company effects; exactly the normal team and effective-policy APIs. */
export async function preflightMailInquiryActor(db: Kysely<Database>,
  scope: MailInquiryDataChangeInput['scope'], agentId: string): Promise<{tenantRole:string;policyId:string}> {
  const member = await tenantAccessService.resolveTenantContext({userId:scope.userId,requestedTenantId:scope.tenantId})
  if (member.tenantId !== scope.tenantId || !['admin','user'].includes(member.tenantRole ?? ''))
    throw new Error('MAIL_INQUIRY_OWNER_WRITE_ROLE_REQUIRED')
  await resolveTeamAgentPrincipal(scope.tenantId,agentId)
  const hatId = await readUnassignedHatId(db,scope.tenantId)
  const policy = await getEffectivePolicyForPrincipal({tenantId:scope.tenantId,principalType:'agent',principalId:agentId,hatId})
  if (!policy) throw new Error('MAIL_INQUIRY_AGENT_POLICY_REQUIRED')
  return {tenantRole:member.tenantRole!,policyId:policy.id}
}

async function assertClaim(db: Db, input: MailInquiryDataChangeInput, lock = false): Promise<void> {
  input.signal?.throwIfAborted()
  let query = db.selectFrom('pipeline_run').select(['metadata'])
    .where('tenant_id','=',input.scope.tenantId).where('id','=',input.pipelineRunId)
    .where('status','=','running').where('worker_id','=',input.workerId).where('attempt','=',input.attempt)
    .where('lane','=','email.enrich').where('step_name','=','lead_from_inquiry')
    .where('object_type','=','email_message').where('object_id','=',input.mail.emailMessageId)
  if (lock) query = query.forShare()
  const row = await query.executeTakeFirst()
  const metadata = object(row?.metadata)
  if (!row || metadata?.purpose !== 'leads.from_mail_inquiries' || metadata.user_id !== input.scope.userId ||
    metadata.source_hash !== input.mail.sourceHash || metadata.thread_id !== input.mail.threadId ||
    (metadata.classification_hash !== undefined && metadata.classification_hash !== mailInquiryClassificationHash(input.mail)))
    throw new Error('MAIL_INQUIRY_PIPELINE_CLAIM_INVALID')
}
async function assertSource(db: Db, input: MailInquiryDataChangeInput): Promise<void> {
  input.signal?.throwIfAborted()
  const current = await readMailInquiryCandidate(db, { ...input.scope,emailMessageId:input.mail.emailMessageId })
  if (!current || current.sourceHash !== input.mail.sourceHash || current.threadId !== input.mail.threadId ||
    mailInquiryClassificationHash(current) !== mailInquiryClassificationHash(input.mail))
    throw new Error('MAIL_INQUIRY_SOURCE_CHANGED_OR_INELIGIBLE')
}

/** Actual non-Chat rows in the existing durable journal, tied to this claimed pipeline attempt. */
async function beginJournal(db: Kysely<Database>, input: MailInquiryDataChangeInput) {
  return db.transaction().execute(async trx => {
    await assertClaim(trx,input,true)
    const agent = await trx.selectFrom('agent').select('id').where('tenant_id','=',input.scope.tenantId)
      .where('id','=',input.agentId).where('status','=','active').executeTakeFirst()
    if (!agent) throw new Error('MAIL_INQUIRY_AGENT_UNAVAILABLE')
    const session = (await upsertMailInquirySession(agentSessionScope(input.scope.tenantId, trx), randomUUID(), input.mail.emailMessageId, input.agentId)).rows[0]!
    const prior = await readMailInquiryPriorJournal(agentSessionScope(input.scope.tenantId, trx), session.id, input.pipelineRunId, input.attempt)
    if (prior) {
      const old = object(prior.result_json)?.tool_result
      if (prior.status === 'completed' && typeof old === 'string')
        return {sessionId:session.id,runId:prior.run_id,stepId:prior.step_id,prior:old}
      throw new Error('MAIL_INQUIRY_JOURNAL_RECONCILIATION_REQUIRED')
    }
    const runId = randomUUID(), stepId = randomUUID(), toolCallId = `mail-inquiry:${input.pipelineRunId}:${input.attempt}`
    const trace = {purpose:'leads.from_mail_inquiries',pipeline_run_id:input.pipelineRunId,
      pipeline_attempt:input.attempt,worker_id:input.workerId,user_id:input.scope.userId,
      email_message_id:input.mail.emailMessageId,thread_id:input.mail.threadId,source_hash:input.mail.sourceHash,
      classification_hash:mailInquiryClassificationHash(input.mail),board_id:input.boardId,
      lead_entity_type_id:input.leadEntityTypeId,canonical_key:input.canonicalKey}
    await insertMailInquiryJournal(agentSessionScope(input.scope.tenantId, trx), {
      sessionId: session.id, runId, stepId, toolCallId, trace, workerId: input.workerId, attempt: input.attempt,
      payload: input.payload, inputHash: hash(input.payload),
    })
    return {sessionId:session.id,runId,stepId,toolCallId,prior:null}
  })
}

/** The existing headless-owner context pattern, after owner/claim/current-source proof. */
export async function executeMailInquiryDataChange(db: Kysely<Database>, input: MailInquiryDataChangeInput): Promise<string> {
  const failure = (code:string) => JSON.stringify({status:'rejected',outcome:'rejected',error_code:code,code})
  const actor = getDatabaseTenantContext()
  if (!actor || (actor.tenantId && actor.tenantId !== input.scope.tenantId) ||
    (actor.userId && actor.userId !== input.scope.userId) ||
    (!actor.userId && !['worker','platform_worker'].includes(actor.tenantRole ?? '')))
    return failure('MAIL_INQUIRY_OWNER_CONTEXT_REQUIRED')
  try {
    await assertSetting(db,input.scope.tenantId)
    await assertClaim(db,input)
    await assertSource(db,input)
    // Mail execution cannot borrow the private proactive Chat exception or bypass team policy.
    const member = await preflightMailInquiryActor(db,input.scope,input.agentId)
    return runWithDatabaseTenantContext({tenantId:input.scope.tenantId,userId:input.scope.userId,
      tenantRole:member.tenantRole,isPlatformAdmin:false,canonicalAgentOperation:null},
      () => executeAdmittedMailInquiryDataChange(db,input))
  } catch (error) {
    return failure(error instanceof Error ? error.message : 'MAIL_INQUIRY_ADMISSION_FAILED')
  }
}

/** Same governed custom-record writer, with a private claimed-mail capability instead of Chat. */
async function executeAdmittedMailInquiryDataChange(db: Kysely<Database>, input: MailInquiryDataChangeInput): Promise<string> {
  const failure = (code:string) => JSON.stringify({status:'rejected',outcome:'rejected',error_code:code,code})
  let execution: CanonicalAgentExecutorInput | undefined
  let journal: Awaited<ReturnType<typeof beginJournal>> | undefined
  try {
    if (![input.scope.tenantId,input.scope.userId,input.mail.emailMessageId,input.pipelineRunId,input.agentId,
      input.boardId,input.leadEntityTypeId].every(value => UUID.test(value)) || !input.workerId ||
      !Number.isInteger(input.attempt) || input.attempt < 1 || !input.canonicalKey.trim() || input.payload.operation !== 'data.change')
      return failure('MAIL_INQUIRY_SCOPE_INVALID')
    if (input.mail.sourceRef !== `email_message:${input.mail.emailMessageId}`) return failure('MAIL_INQUIRY_SCOPE_INVALID')
    const change = decodeDataChange(input.payload.arguments)
    if (change.entity !== 'custom_entity_record' || change.reference || change.fields.entity_type_id !== input.leadEntityTypeId)
      return failure('MAIL_INQUIRY_CREATE_ONLY')
    await assertClaim(db,input)
    await assertSource(db,input)
    await assertSetting(db,input.scope.tenantId)
    journal = await beginJournal(db,input)
    if (journal.prior) return journal.prior
    const contract = dataChangeObservationContract(input.payload.arguments)
    contract.fieldProvenance = Object.fromEntries(Object.keys(contract.fields).filter(key => key !== 'entity_type_id').map(key =>
      [key,{source_ref:input.mail.sourceRef,quote_or_reason:contract.fieldProvenance?.[key]?.quote_or_reason ??
        'The source mail is a current unanswered inbound inquiry.',sourceVersion:input.mail.sourceHash}]))
    execution = {tenantId:input.scope.tenantId,userId:input.scope.userId,agentId:input.agentId,
      toolName:'execute',payload:input.payload,runtime:{sessionId:journal.sessionId,runId:journal.runId,
        stepId:journal.stepId,toolCallId:journal.toolCallId!,dataChangeContract:contract,
        throwIfStopped:async () => {input.signal?.throwIfAborted();await assertClaim(db,input)} }}
    admitted.set(execution, {leadEntityTypeId:input.leadEntityTypeId,boardId:input.boardId,
      canonicalKey:input.canonicalKey,mailId:input.mail.emailMessageId,threadId:input.mail.threadId,
      pipelineRunId:input.pipelineRunId,revalidate:async () => {await assertSetting(db,input.scope.tenantId);await assertClaim(db,input);await assertSource(db,input)},
      idempotency:suffix => hash([input.scope.tenantId,input.pipelineRunId,input.boardId,input.canonicalKey,suffix]),
      runEffect:effect => db.transaction().execute(async trx => {
        await assertSetting(trx,input.scope.tenantId)
        // Prepare source evidence before the claim lock. Final source pins then stay shared-locked
        // through the existing CoreEngine commit; no agent lease row or keeper is locked here.
        await assertSource(trx,input)
        const pinned = (await sql<{id:string}>`SELECT message.id FROM public.email_message message
          JOIN public.email_index_classification classification ON classification.tenant_id=message.tenant_id
            AND classification.email_message_id=message.id AND classification.user_id=message.user_id
          WHERE message.tenant_id=${input.scope.tenantId}::uuid AND message.user_id=${input.scope.userId}::uuid
            AND message.id=${input.mail.emailMessageId}::uuid AND message.thread_id=${input.mail.threadId}::uuid
            AND classification.is_inquiry=true AND classification.source_hash=${input.mail.sourceHash}
            AND classification.updated_at=${input.mail.classificationUpdatedAt}::timestamptz
          FOR SHARE OF message,classification`.execute(trx)).rows[0]
        if (!pinned) throw new Error('MAIL_INQUIRY_SOURCE_CHANGED_OR_INELIGIBLE')
        await sql`SELECT id FROM public.object_ref WHERE tenant_id=${input.scope.tenantId}::uuid
          AND ((object_type='email_message' AND object_id=${input.mail.emailMessageId}::uuid)
            OR (object_type='email_thread' AND object_id=${input.mail.threadId}::uuid)) FOR SHARE`.execute(trx)
        await sql`SELECT id FROM public.integration_account WHERE tenant_id=${input.scope.tenantId}::uuid
          AND user_id=${input.scope.userId}::uuid AND id=${input.mail.sourceAccountId}::uuid FOR SHARE`.execute(trx)
        await assertSource(trx,input)
        await assertClaim(trx,input,true)
        input.signal?.throwIfAborted()
        await assertSetting(trx,input.scope.tenantId)
        return effect()
      }) })
    const { executeCustomRecordChange } = await import('../../ai-employees/canonical/runtime/customRecordChange')
    const raw = await executeCustomRecordChange(db,execution)
    const receipt = object(JSON.parse(raw))
    const failed = !receipt || receipt.error_code || receipt.outcome === 'rejected'
    const observationWarning = object(receipt?.field_observations)?.status === 'failed'
    const result = JSON.stringify({...receipt,journal:{session_id:journal.sessionId,run_id:journal.runId,
      step_id:journal.stepId,pipeline_run_id:input.pipelineRunId}})
    await db.transaction().execute(async trx => {
      await completeMailInquiryJournal(agentSessionScope(input.scope.tenantId, trx), {
        stepId: journal!.stepId, runId: journal!.runId, failed: Boolean(failed), observationWarning,
        result, executedActionCount: Array.isArray(receipt?.commands) ? receipt.commands.length : 0,
      })
    })
    return result
  } catch (error) {
    const code = error instanceof Error ? error.message : 'MAIL_INQUIRY_CHANGE_FAILED'
    // A surviving running journal is intentionally not replayed blindly after an uncertain effect.
    return JSON.stringify({status:'rejected',outcome:'rejected',error_code:code,code,
      ...(journal ? {journal:{session_id:journal.sessionId,run_id:journal.runId,step_id:journal.stepId},reconcile_required:true} : {})})
  } finally { if (execution) admitted.delete(execution) }
}
