import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'
import { getDatabaseTenantContext } from './DatabaseTenantContext'
import { selectAgentForRoute } from '../coreengine/registry/teamRegistry'
import { listMailInquiryCandidates, listMailInquiryCandidatesForMessages, readMailInquiryCandidate, type MailInquiryCandidate } from './leads/MailInquiryCandidates'
import { resolveLeadBoard, findExistingInquiryLead, type LeadBoardPlan } from './leads/LeadBoard'
import { resolveMailInquiryIdentity, type MailInquiryIdentity } from './leads/MailInquiryIdentity'
import { preflightMailInquiryActor } from './leads/MailInquiryDataChange'
import { admitMailInquiryLeadCreation, readMailInquiryLeadSetting } from './leads/MailInquiryLeadSetting'
import { createMailInquiryProposal } from './leads/MailInquiryProposal'

export interface LeadIntakeScope { tenantId:string; userId:string }
export interface LeadIntakeDecision {
  mailId:string; threadId:string; sourceRef:string; receivedAt:string; sender:string; subject:string|null
  inquiryConfidence:number|null; decision:'would_create'|'duplicate'|'deferred'|'created'
  reason:string; contactId?:string|null; wouldCreateContact?:boolean; companyName?:string|null; recordId?:string|null
}
export interface LeadIntakeDryRun { asOf:string; windowStartedAt:string; examined:number; boardId:string; entityTypeId:string;
  enabled:boolean; executor:{agentId:string|null;admitted:boolean;reason:string|null}; decisions:LeadIntakeDecision[]; excluded:Array<{emailMessageId:string;reason:string}> }
const baseDecision = (mail:MailInquiryCandidate) => ({mailId:mail.emailMessageId,threadId:mail.threadId,
  sourceRef:mail.sourceRef,receivedAt:mail.receivedAt,sender:mail.sender,subject:mail.subject,inquiryConfidence:mail.inquiryConfidence})

/** Same existing single form; technical keys come from the actual tenant schema, never guesses. */
export function mailInquiryLeadPayload(plan:LeadBoardPlan, mail:MailInquiryCandidate,
  identity:MailInquiryIdentity) {
  // Use resolved identities or literal mail fields; never infer names from domains.
  const companyId=!identity.reason?identity.companyId:null
  const companyName=companyId?identity.companyName?.trim():null
  const contactName=!identity.reason&&identity.contactId?identity.displayName?.trim():null
  const sender=companyName||contactName||mail.senderName?.trim()||mail.sender
  const subject=mail.subject?.trim()
  const fields:Record<string,unknown>={entity_type_id:plan.entityTypeId,title:subject?`${sender} - ${subject}`:sender,
    [plan.fields.status.key]:plan.statusValue,[plan.fields.source.key]:plan.sourceValue,
    [plan.fields.origin.key]:plan.originValue}
  if(!identity.reason&&identity.contactId)fields[plan.fields.contact.key]=`contact:${identity.contactId}`
  if(plan.fields.company&&companyId) {
    if(plan.fields.company.field_type==='relation')fields[plan.fields.company.key]=`company:${companyId}`
    else if(companyName)fields[plan.fields.company.key]=companyName
  }
  const field_provenance=Object.fromEntries(Object.keys(fields).filter(k=>k!=='entity_type_id').map(key=>[key,{
    source_ref:mail.sourceRef,quote_or_reason:'aus Mail erkannt',
  }]))
  return {operation:'data.change' as const,arguments:{entity:'custom_entity_record',fields,field_provenance}}
}

/** No setting, contact, company, session, lead or audit mutation in the DRY-RUN. */
export async function dryRunMailInquiryLeads(
  db: Kysely<Database>,
  scope: LeadIntakeScope,
  options: { emailMessageIds?: readonly string[] } = {},
): Promise<LeadIntakeDryRun> {
  const selection = options.emailMessageIds
    ? await listMailInquiryCandidatesForMessages(db, { ...scope, emailMessageIds: options.emailMessageIds })
    : await listMailInquiryCandidates(db, scope)
  const plan = await resolveLeadBoard(db, scope)
  const enabled=await readMailInquiryLeadSetting(db,scope.tenantId),decisions:LeadIntakeDecision[]=[]
  for(const mail of selection.candidates){
    const exact=await findExistingInquiryLead(db,plan,{...scope,mailId:mail.emailMessageId,threadId:mail.threadId})
    if(exact){decisions.push({...baseDecision(mail),decision:'duplicate',reason:exact.reason,recordId:exact.recordId});continue}
    const identity=await resolveMailInquiryIdentity(db,scope,mail,{create:false,agentId:null})
    const duplicate=identity.contactId?await findExistingInquiryLead(db,plan,{...scope,mailId:mail.emailMessageId,threadId:mail.threadId,contactId:identity.contactId}):null
    decisions.push({...baseDecision(mail),decision:duplicate?'duplicate':'would_create',reason:duplicate?.reason??(identity.reason?`recognized_inquiry_contact_unresolved:${identity.reason}`:'recognized_recent_unanswered_inquiry'),
      contactId:identity.contactId,wouldCreateContact:identity.wouldCreateContact,companyName:identity.companyName,recordId:duplicate?.recordId})
  }
  const agentId=await selectAgentForRoute(scope.tenantId,'email.default')
  const executor={agentId,admitted:false,reason:null as string|null}
  try {
    if(!agentId)throw new Error('LEAD_INTAKE_AGENT_UNAVAILABLE')
    await preflightMailInquiryActor(db,scope,agentId)
    executor.admitted=true
  }catch{executor.reason='LEAD_INTAKE_AGENT_POLICY_REQUIRED'}
  return {...selection,boardId:plan.boardId,entityTypeId:plan.entityTypeId,enabled,executor,decisions,excluded:selection.excluded}
}

/** Fixed mail pipeline step, outside the classification transaction. Never starts B or MAIN. */
export async function intakeMailInquiries(db:Kysely<Database>, scope:LeadIntakeScope,
  options:{workerId:string;signal?:AbortSignal}):Promise<{enabled:boolean;created:number;proposed:number;duplicate:number;deferred:number;remaining:number;codes:string[]}> {
  const actor=getDatabaseTenantContext()
  if(actor?.tenantId!==scope.tenantId||actor.userId!==scope.userId||actor.isPlatformAdmin)throw new Error('LEAD_INTAKE_OWNER_CONTEXT_REQUIRED')
  const result={enabled:await readMailInquiryLeadSetting(db,scope.tenantId),created:0,proposed:0,duplicate:0,deferred:0,remaining:0,codes:[] as string[]}
  if(!result.enabled)return result
  const selected=await listMailInquiryCandidates(db,scope),plan=await resolveLeadBoard(db,scope)
  let attempted=0
  for(const mail of selected.candidates){
    options.signal?.throwIfAborted()
    if(attempted>=5){result.remaining++;continue}
    const duplicate=await findExistingInquiryLead(db,plan,{...scope,mailId:mail.emailMessageId,threadId:mail.threadId})
    if(duplicate){result.duplicate++;continue}
    const preview=await resolveMailInquiryIdentity(db,scope,mail,{create:false,agentId:null})
    const open=preview.contactId?await findExistingInquiryLead(db,plan,{...scope,mailId:mail.emailMessageId,threadId:mail.threadId,contactId:preview.contactId}):null
    if(open){result.duplicate++;continue}
    try {
      const proposed = await db.transaction().execute(async trx=>{
        const acquired=(await sql<{locked:boolean}>`SELECT pg_try_advisory_xact_lock(hashtextextended(${`lead-intake:${scope.tenantId}`},0)) AS locked`.execute(trx)).rows[0]?.locked
        if(!acquired){result.deferred++;result.codes.push('LEAD_INTAKE_BUSY');return}
        if(!await admitMailInquiryLeadCreation(trx,scope.tenantId)){result.enabled=false;return}
        const exists=(await sql<{id:string}>`SELECT id FROM public.mail_inquiry_proposal
          WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid
            AND (email_message_id=${mail.emailMessageId}::uuid OR thread_id=${mail.threadId}::uuid)`.execute(trx)).rows[0]
        if(exists){result.duplicate++;return}
        const daily=(await sql<{n:string}>`SELECT count(*)::text AS n FROM public.mail_inquiry_proposal
          WHERE tenant_id=${scope.tenantId}::uuid AND created_at >= (date_trunc('day',clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC')`.execute(trx)).rows[0]
        if(Number(daily?.n??0)>=20){result.remaining++;result.codes.push('LEAD_INTAKE_DAILY_LIMIT');return}
        const fresh=await readMailInquiryCandidate(trx,{...scope,emailMessageId:mail.emailMessageId})
        if(!fresh||fresh.sourceHash!==mail.sourceHash){result.deferred++;result.codes.push('LEAD_INTAKE_SOURCE_CHANGED');return}
        const already=await findExistingInquiryLead(trx,plan,{...scope,mailId:mail.emailMessageId,threadId:mail.threadId,contactId:preview.contactId})
        if(already){result.duplicate++;return}
        attempted++
        if(await createMailInquiryProposal(trx,scope,fresh))return true
        result.duplicate++
        return false
      })
      if(proposed)result.proposed++
    } catch(error) {
      const code=error instanceof Error?error.message:'LEAD_INTAKE_FAILED'
      result.deferred++;result.codes.push(/^[A-Za-z0-9_]{1,96}$/.test(code)?code:'LEAD_INTAKE_FAILED')
    }
    if(!result.enabled)break
  }
  return result
}
