import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { ContactReadGatewayService, externalContactSourceVisibilityPredicate } from '../retrieval/ContactReadGatewayService'
import { CompanyReadGatewayService } from '../retrieval/CompanyReadGatewayService'
import { autoContactCreator } from '../contacts/auto-create/AutoContactCreator'
import { autoContactCreationEnabled, AUTO_CONTACT_CREATION_SETTING } from '../contacts/auto-create/AutoContactCreationSetting'
import { TenantSettingsService } from '../TenantSettingsService'
import { readMailInquiryCandidate, type MailInquiryCandidate } from './MailInquiryCandidates'
import type { EmailIndexScope } from '../email-index/EmailIndexSource'
import { createSemanticSourceAdmissionService } from '../semantic-memory/admission/SemanticSourceAdmissionService'
import { structuredMailCandidateTitles, structuredMailCandidateCompanyWebsite,
  checkAutoContactExternalSource, type AutoContactExternalSource } from '../contacts/auto-create/AutoContactSourcePolicy'
import { createAutomaticCompany } from '../companies/auto-create/AutoCompanyCreator'
import { getContactRelationWriteService } from '../contacts/relations/ContactRelationWriteService'
import { TenantAccessService } from '../TenantAccessService'
import { randomUUID } from 'node:crypto'
import { emailIndexSources } from '../email-index/EmailIndexSource'

export interface MailInquiryIdentity {
  contactId: string | null
  displayName: string | null
  companyName: string | null
  companyId?: string | null
  wouldCreateContact?: boolean
  wouldCreateCompany?: boolean
  reason?: string
}
interface ExternalIdentity {
  id: string; allowed: boolean; given_name: string | null; family_name: string | null
  org_name: string | null; google_names: unknown; version: string | null
  google_urls?:unknown;microsoft_business_homepage?:string|null
}
const normalized = (value: string) => value.normalize('NFKC').trim().replace(/\s+/gu,' ').toLocaleLowerCase()
const refId = (value: string) => value.replace(/^(?:person|contact|company):/,'')
const absent = (reason: string): MailInquiryIdentity => ({contactId:null,displayName:null,companyName:null,reason})

async function objectAiVisible(db:Kysely<Database>,scope:EmailIndexScope,type:'contact'|'company',id:string):Promise<boolean> {
  const refs=(await sql<{id:string}>`SELECT id FROM public.object_ref WHERE tenant_id=${scope.tenantId}::uuid
    AND object_type=${type} AND object_id=${id}::uuid`.execute(db)).rows
  const admission=createSemanticSourceAdmissionService(db)
  for(const ref of refs) if(!(await admission.read({tenantId:scope.tenantId,objectRefId:ref.id}))?.admitted) return false
  return true
}

/** Titles are copied only from Google's structured honorific fields on the exact same name.
 * A display name, mailbox local-part or job title is never parsed into a person's name. */
export function structuredInquiryTitles(identity: Pick<ExternalIdentity,'given_name'|'family_name'|'google_names'>): {
  titleBefore?:string;titleAfter?:string
} {
  return structuredMailCandidateTitles({...identity,org_name:null})
}

async function externalIdentities(db:Kysely<Database>,scope:EmailIndexScope,email:string):Promise<ExternalIdentity[]> {
  const visible = externalContactSourceVisibilityPredicate(scope.userId, 'processing')
  return (await sql<ExternalIdentity>`/* lead_intake_external_identity_v1 */
    SELECT e.id,${visible} AS allowed,
      CASE WHEN ${visible} THEN e.given_name END AS given_name,
      CASE WHEN ${visible} THEN e.family_name END AS family_name,
      CASE WHEN ${visible} THEN e.org_name END AS org_name,
      CASE WHEN ${visible} AND e.source_provider='google' THEN e.raw->'names' END AS google_names,
      CASE WHEN ${visible} AND e.source_provider='google' THEN e.raw->'urls' END AS google_urls,
      CASE WHEN ${visible} AND e.source_provider='microsoft' THEN e.raw->>'businessHomePage' END AS microsoft_business_homepage,
      CASE WHEN ${visible} THEN COALESCE(e.source_etag,e.updated_at::text) END AS version
    FROM public.external_contact e LEFT JOIN public.integration_account account
      ON account.tenant_id=e.tenant_id AND account.id=e.source_account_id
        AND account.user_id=e.user_id AND account.provider=e.source_provider::text
    WHERE e.tenant_id=${scope.tenantId}::uuid AND e.user_id=${scope.userId}::uuid AND e.deleted_at IS NULL
      AND (EXISTS (SELECT 1 FROM jsonb_array_elements(
        CASE WHEN jsonb_typeof(e.emails)='array' THEN e.emails ELSE '[]'::jsonb END) entry(value)
        WHERE lower(btrim(CASE WHEN jsonb_typeof(entry.value)='object'
          THEN COALESCE(entry.value->>'value',entry.value->>'address',entry.value->>'email')
          ELSE entry.value#>>'{}' END))=${email})
        OR EXISTS (SELECT 1 FROM public.external_contact_point_link link JOIN public.contact_point point
          ON point.id=link.contact_point_id AND point.tenant_id=e.tenant_id
          WHERE link.external_contact_id=e.id AND point.type='email' AND point.value_norm=${email}))
    ORDER BY e.id`.execute(db)).rows
}

async function exactCompany(db:Kysely<Database>,scope:EmailIndexScope,name:string):Promise<{
  companyId:string|null;companyName:string;reason?:string
}> {
  const gateway = new CompanyReadGatewayService(db)
  const found = new Map<string,string>()
  let cursor:string|undefined
  const seen = new Set<string>()
  do {
    const page = await gateway.list({...scope,name,count:100,...(cursor?{cursor}:{})})
    if (!page.coverage.negative_claims_allowed && !cursor)
      return {companyId:null,companyName:name,reason:'company_identity_policy_withheld'}
    for(const company of page.companies) if(normalized(company.name)===normalized(name)) found.set(refId(company.ref),company.name)
    const next = page.continuation.token
    if(page.coverage.has_more && (!next || seen.has(next)))
      return {companyId:null,companyName:name,reason:'company_identity_coverage_incomplete'}
    if(next) seen.add(next)
    cursor = page.coverage.has_more ? next ?? undefined : undefined
  } while(cursor)
  if(found.size>1) return {companyId:null,companyName:name,reason:'company_identity_ambiguous'}
  const match=[...found][0]
  if(match && !await objectAiVisible(db,scope,'company',match[0]))
    return {companyId:null,companyName:name,reason:'company_identity_policy_withheld'}
  return match ? {companyId:match[0],companyName:match[1]}
    : {companyId:null,companyName:name,reason:'company_creation_source_not_supported'}
}

async function contactCompany(db:Kysely<Database>,scope:EmailIndexScope,contactId:string):Promise<{
  companyId:string|null;companyName:string|null;reason?:string
}> {
  const rows=(await sql<{company_id:string}>`/* lead_intake_current_company_v1 */
    SELECT company_id FROM public.contact_company WHERE tenant_id=${scope.tenantId}::uuid
      AND contact_id=${contactId}::uuid AND is_primary=true AND is_current=true AND ended_at IS NULL
    ORDER BY company_id`.execute(db)).rows
  if(rows.length>1) return {companyId:null,companyName:null,reason:'company_identity_ambiguous'}
  if(!rows.length) return {companyId:null,companyName:null}
  if(!await objectAiVisible(db,scope,'company',rows[0].company_id)) return {companyId:null,companyName:null,reason:'company_identity_policy_withheld'}
  const detail=await new CompanyReadGatewayService(db).detail({tenantId:scope.tenantId,companyId:rows[0].company_id})
  if(detail.status!=='success'||detail.companies.length!==1) return {companyId:null,companyName:null,reason:'company_identity_policy_withheld'}
  return {companyId:rows[0].company_id,companyName:detail.companies[0].name}
}

/** Consume the existing frozen 1.78 candidate. Its domain-derived company_name is deliberately
 * never selected; there is no new parsing, extraction or inference in this fallback. */
async function storedMailCandidateIdentity(db:Kysely<Database>,scope:EmailIndexScope,mail:MailInquiryCandidate,
  options:{create:boolean;agentId:string|null;runId?:string}):Promise<MailInquiryIdentity> {
  const rows=(await sql<{id:string;first_name:string|null;last_name:string|null;title_before:string|null;title_after:string|null;
    version:string;status:string;parse:Record<string,unknown>|null;evidence_mail_id:string|null;allowed:boolean}>`
    /* lead_intake_stored_mail_candidate_v1 */ SELECT c.id,c.first_name,c.last_name,c.title_before,c.title_after,
      c.updated_at::text AS version,c.status,c.source_json->'name_parse' AS parse,
      c.source_json->>'email_message_id' AS evidence_mail_id,
      (evidence.id IS NOT NULL AND(lower(btrim(evidence.from_email_norm))=c.email_norm OR EXISTS(
        SELECT 1 FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(evidence.to_addrs)='array' THEN evidence.to_addrs ELSE '[]'::jsonb END
          ||CASE WHEN jsonb_typeof(evidence.cc_addrs)='array' THEN evidence.cc_addrs ELSE '[]'::jsonb END
          ||CASE WHEN jsonb_typeof(evidence.bcc_addrs)='array' THEN evidence.bcc_addrs ELSE '[]'::jsonb END) entry(value)
        WHERE lower(btrim(COALESCE(entry.value->>'email',entry.value->>'address',entry.value->>'value')))=c.email_norm))
      AND NOT EXISTS(SELECT 1 FROM public.object_ref blocked WHERE blocked.tenant_id=c.tenant_id
        AND blocked.object_type='contact_email_import_candidate' AND blocked.object_id=c.id
        AND(blocked.no_ai_usage OR blocked.deleted_at IS NOT NULL OR blocked.visibility_scope IN('restricted','audit_only')
          OR(blocked.owner_user_id IS NOT NULL AND blocked.owner_user_id<>${scope.userId}::uuid)))
      AND NOT EXISTS(SELECT 1 FROM public.contact_candidate_review review WHERE review.tenant_id=c.tenant_id
        AND review.candidate_id=c.id AND(review.disposition='ignored'
          OR(review.disposition='classified' AND review.classification<>'person')))
      AND NOT EXISTS(SELECT 1 FROM public.contact_candidate_suppression suppression WHERE suppression.tenant_id=c.tenant_id
        AND suppression.user_id=c.user_id AND suppression.email_norm=c.email_norm AND suppression.active)) AS allowed
    FROM public.contact_email_import_candidate c LEFT JOIN public.email_message evidence
      ON evidence.tenant_id=c.tenant_id AND evidence.user_id=c.user_id
        AND evidence.id::text=c.source_json->>'email_message_id'
    WHERE c.tenant_id=${scope.tenantId}::uuid
      AND c.user_id=${scope.userId}::uuid AND c.email_norm=${mail.sender.trim().toLowerCase()}
    ORDER BY c.id`.execute(db)).rows
  if(rows.length!==1)return absent(rows.length?'stored_mail_candidate_ambiguous':'contact_identity_unavailable')
  const candidate=rows[0]
  if(!candidate.allowed)return absent('stored_mail_candidate_policy_withheld')
  if(!['pending','accepted'].includes(candidate.status)||!candidate.first_name?.trim()||!candidate.last_name?.trim()
    ||!['display_name','manual'].includes(String(candidate.parse?.source))||candidate.parse?.requires_review!==false
    ||candidate.parse.first_name!==candidate.first_name||candidate.parse.last_name!==candidate.last_name
    ||(candidate.parse.title_before??null)!==(candidate.title_before??null)
    ||(candidate.parse.title_after??null)!==(candidate.title_after??null)
    ||!candidate.evidence_mail_id||!/^[0-9a-f-]{36}$/i.test(candidate.evidence_mail_id))
    return absent('stored_mail_candidate_not_admitted')
  const evidence=(await emailIndexSources(scope,new Date(),{ids:[candidate.evidence_mail_id],limit:1,pendingOnly:false}).execute(db)).rows[0]
  if(!evidence)return absent('stored_mail_candidate_source_denied')
  const enabled=autoContactCreationEnabled(await new TenantSettingsService(db).getSetting(scope.tenantId,AUTO_CONTACT_CREATION_SETTING))
  if(!enabled)return absent('contact_auto_creation_disabled')
  const displayName=[candidate.first_name.trim(),candidate.last_name.trim()].join(' ')
  if(!options.create)return {contactId:null,displayName,companyName:null,wouldCreateContact:true}
  const current=await readMailInquiryCandidate(db,{...scope,emailMessageId:mail.emailMessageId})
  if(!current||current.sourceHash!==mail.sourceHash||current.sender!==mail.sender)return absent('mail_source_changed_or_unavailable')
  const result=await autoContactCreator.create({...scope,agentId:options.agentId,
    source:{kind:'mail_candidate',id:candidate.id,sourceRef:`contact_email_import_candidate:${candidate.id}`,
      sourceVersion:candidate.version,emailMessageId:candidate.evidence_mail_id,mailSourceHash:evidence.source_hash,runId:options.runId},
    firstName:candidate.first_name.trim(),lastName:candidate.last_name.trim(),
    titleBefore:candidate.title_before,titleAfter:candidate.title_after,email:mail.sender,active:false})
  return result.contactId?{contactId:result.contactId,displayName,companyName:null}:absent(
    ('reason' in result?result.reason:undefined)??`contact_${result.status}`)
}

/** Resolve only recorded identity. DRY-RUN is read-only; creation stays in AutoContactCreator. */
export async function resolveMailInquiryIdentity(db:Kysely<Database>,scope:EmailIndexScope,mail:MailInquiryCandidate,
  options:{create:boolean;agentId:string|null;runId?:string}):Promise<MailInquiryIdentity> {
  if(options.create&&!options.agentId)return absent('creation_agent_required')
  let existingIdentity:{contactId:string;displayName:string}|null=null
  const contacts=await new ContactReadGatewayService(db).byEmail({...scope,email:mail.sender,count:100})
  if(contacts.resolution.outcome==='unresolved'||!contacts.coverage.negative_claims_allowed)
    return absent('contact_identity_policy_withheld')
  if(contacts.coverage.has_more||contacts.resolution.matched_person_count>1||contacts.contacts.length>1)
    return absent('contact_identity_ambiguous')
  if(contacts.contacts.length===1) {
    const existing=contacts.contacts[0],contactId=refId(existing.ref)
    if(!await objectAiVisible(db,scope,'contact',contactId)) return absent('contact_identity_policy_withheld')
    const company=await contactCompany(db,scope,contactId)
    if(company.reason)return {contactId:null,displayName:existing.display_name,...company}
    if(company.companyId)return {contactId,displayName:existing.display_name,...company}
    existingIdentity={contactId,displayName:existing.display_name}
  }
  const external=await externalIdentities(db,scope,mail.sender.trim().toLowerCase())
  if(external.some(identity=>!identity.allowed)) return absent('external_identity_policy_withheld')
  const usable=existingIdentity?external:external.filter(identity=>identity.given_name?.trim())
  if(!usable.length)return existingIdentity?{...existingIdentity,companyId:null,companyName:null}:
    storedMailCandidateIdentity(db,scope,mail,options)
  const signatures=new Set(usable.map(identity=>JSON.stringify([
    normalized(identity.given_name??''),normalized(identity.family_name??''),normalized(identity.org_name??''),structuredInquiryTitles(identity),
  ])))
  if(signatures.size!==1) return absent('external_identity_ambiguous')
  const identity=usable[0]
  const displayName=existingIdentity?.displayName??[identity.given_name?.trim(),identity.family_name?.trim()].filter(Boolean).join(' ')
  const company:{companyId:string|null;companyName:string|null;reason?:string}=identity.org_name?.trim()
    ? await exactCompany(db,scope,identity.org_name.trim()) : {companyId:null,companyName:null}
  if(company.reason && company.reason!=='company_creation_source_not_supported') return {contactId:null,displayName,...company}
  if(existingIdentity&&!identity.org_name?.trim())return {...existingIdentity,companyId:null,companyName:null}
  const enabled=autoContactCreationEnabled(await new TenantSettingsService(db).getSetting(scope.tenantId,AUTO_CONTACT_CREATION_SETTING))
  if(!enabled) return {contactId:null,displayName,...company,wouldCreateContact:false,reason:'contact_auto_creation_disabled'}
  const needsCompany=Boolean(identity.org_name?.trim()&&!company.companyId)
  const companyWebsite=needsCompany?structuredMailCandidateCompanyWebsite(identity):null
  if(needsCompany&&!companyWebsite)return {contactId:null,displayName,...company,reason:'company_website_unavailable'}
  if(needsCompany)delete company.reason
  if(!options.create)return {contactId:existingIdentity?.contactId??null,displayName,...company,
    wouldCreateContact:!existingIdentity,wouldCreateCompany:needsCompany}
  const current=await readMailInquiryCandidate(db,{...scope,emailMessageId:mail.emailMessageId})
  if(!current||current.sourceHash!==mail.sourceHash||current.sender!==mail.sender) return absent('mail_source_changed_or_unavailable')
  const latest=await externalIdentities(db,scope,mail.sender.trim().toLowerCase())
  const same=latest.find(row=>row.id===identity.id)
  if(latest.some(row=>!row.allowed)||!same||JSON.stringify(same)!==JSON.stringify(identity))
    return absent('external_identity_changed_or_unavailable')
  const source:AutoContactExternalSource={kind:'mail_candidate',id:mail.emailMessageId,emailMessageId:mail.emailMessageId,
    mailSourceHash:mail.sourceHash,sourceRef:`external_contact:${identity.id}`,sourceVersion:identity.version??undefined,runId:options.runId}
  if(needsCompany) {
    const created=await createAutomaticCompany({...scope,agentId:options.agentId,source,
      name:identity.org_name!.trim(),website:companyWebsite!})
    if(!created.companyId)return {contactId:null,displayName,...company,
      reason:('reason' in created?created.reason:undefined)??`company_${created.status}`}
    company.companyId=created.companyId
  }
  let contactId=existingIdentity?.contactId??null
  if(!contactId) {
    const result=await autoContactCreator.create({...scope,agentId:options.agentId,
      source,firstName:identity.given_name!.trim(),lastName:identity.family_name?.trim()??'',
      ...structuredInquiryTitles(identity),email:mail.sender,active:false})
    if(!result.contactId)return {contactId:null,displayName,...company,
      reason:('reason' in result?result.reason:undefined)??`contact_${result.status}`}
    contactId=result.contactId
  }
  if(company.companyId) {
    const admitted=await checkAutoContactExternalSource(db,{...scope,source,company:{name:identity.org_name!.trim()}})
    if(!admitted.allowed)return {contactId:null,displayName,...company,reason:admitted.reason??'company_source_denied'}
    if(!await objectAiVisible(db,scope,'contact',contactId)||!await objectAiVisible(db,scope,'company',company.companyId))
      return {contactId:null,displayName,...company,reason:'company_link_source_policy_withheld'}
    const tenant=await new TenantAccessService({db}).resolveTenantContext({userId:scope.userId,requestedTenantId:scope.tenantId})
    if(tenant.tenantId!==scope.tenantId)return absent('company_link_tenant_mismatch')
    await getContactRelationWriteService().ensureCompanyForPrincipal({tenantId:scope.tenantId,principalId:scope.userId,
      tenantRole:tenant.tenantRole,actorContext:{traceId:options.runId??randomUUID(),actorType:'ai_employee',
        actorId:options.agentId!,principalUserId:scope.userId,source:'leads.mail-inquiry',tenantId:scope.tenantId}},
      contactId,{company_id:company.companyId,is_primary:true},{preserveOtherPrimary:true})
  }
  return {contactId,displayName,...company}
}
