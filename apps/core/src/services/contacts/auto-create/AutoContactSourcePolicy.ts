import { normalizeLegacyToolName } from '@sara/contracts'
import { readAutoContactWebStep, agentSessionScope } from '../../../db/repositories/agentSession'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { readResearchContactSourceSnapshot } from './ResearchContactSourceBinding'
import { readStoredResearchContactObservations } from './ResearchContactObservation'
import { publicResearchSourceRecords } from './PublicResearchSourceRecords'
import { emailIndexSources } from '../../email-index/EmailIndexSource'
import { externalContactSourceVisibilityPredicate } from '../../retrieval/ContactReadGatewayService'
import { normalizeChannel } from '../channels/normalize'

export interface AutoContactExternalSource {
  kind: 'research' | 'document' | 'mail_candidate'
  id: string
  runId?: string
  sourceRef?: string
  sourceUrl?: string
  sourceVersion?: string
  sourceHash?: string
  /** Server-only admission proof; creators never persist this quote in CRM metadata. */
  evidenceQuote?: string
  assetId?: string
  emailMessageId?: string
  mailSourceHash?: string
}

export interface StructuredMailCandidateIdentity {
  given_name:string|null;family_name:string|null;org_name:string|null;google_names?:unknown
  google_urls?:unknown;microsoft_business_homepage?:string|null
}
export function structuredMailCandidateTitles(identity:StructuredMailCandidateIdentity):{titleBefore?:string;titleAfter?:string} {
  const name=(value:string)=>value.normalize('NFKC').trim().replace(/\s+/gu,' ').toLocaleLowerCase()
  const names=Array.isArray(identity.google_names)?identity.google_names:[]
  const values=names.filter(item=>item&&typeof item==='object'&&typeof item.givenName==='string'
    &&name(item.givenName)===name(identity.given_name??'')&&typeof item.familyName==='string'
    &&name(item.familyName)===name(identity.family_name??'')).map(item=>({
      ...(typeof item.honorificPrefix==='string'&&item.honorificPrefix.trim()?{titleBefore:item.honorificPrefix.trim()}:{}),
      ...(typeof item.honorificSuffix==='string'&&item.honorificSuffix.trim()?{titleAfter:item.honorificSuffix.trim()}:{}),
    }))
  return new Set(values.map(value=>JSON.stringify(value))).size===1?values[0]!:{}
}
/** Explicit provider work/business URL only; never manufacture a company from a mail domain. */
export function structuredMailCandidateCompanyWebsite(identity:StructuredMailCandidateIdentity):string|null {
  if(!identity.org_name?.trim())return null
  const raw=[...(identity.microsoft_business_homepage?[identity.microsoft_business_homepage]:[]),
    ...(Array.isArray(identity.google_urls)?identity.google_urls.filter(item=>item&&typeof item==='object'
      &&item.type==='work'&&typeof item.value==='string').map(item=>item.value):[])]
  const urls=[...new Set(raw.filter(value=>!value.includes('://')||/^https?:\/\//i.test(value.trim()))
    .map(value=>normalizeChannel('url',/^https?:\/\//i.test(value.trim())
    ?value.trim():`https://${value.trim()}`)).filter((value):value is string=>Boolean(value)))]
  return urls.length===1?urls[0]:null
}

async function checkMailCandidateSource(db:Kysely<Database>,input:{tenantId:string;userId:string;source:AutoContactExternalSource;
  person?:{firstName:string;lastName:string;email?:string;titleBefore?:string|null;titleAfter?:string|null};
  company?:{name:string;website?:string}}):Promise<{allowed:boolean;reason?:string}> {
  const {source}=input
  const externalId=/^external_contact:([0-9a-f-]{36})$/i.exec(source.sourceRef??'')?.[1]
  const candidateId=/^contact_email_import_candidate:([0-9a-f-]{36})$/i.exec(source.sourceRef??'')?.[1]
  if((!externalId&&!candidateId)||!source.sourceVersion||!source.emailMessageId||!source.mailSourceHash||(!input.person&&!input.company))
    return {allowed:false,reason:'mail_identity_source_pins_required'}
  const { lockContactCandidateSourceMessage } = await import('../../../db/repositories/emailMessage')
  const locked=await lockContactCandidateSourceMessage(db, {
    tenantId: input.tenantId, userId: input.userId, messageId: source.emailMessageId,
  })
  if(!locked)return {allowed:false,reason:'mail_source_changed_or_denied'}
  const mail=(await emailIndexSources({tenantId:input.tenantId,userId:input.userId},new Date(),
    {ids:[source.emailMessageId],limit:1,pendingOnly:false}).execute(db)).rows[0]
  if(!mail||mail.source_hash!==source.mailSourceHash||(Boolean(externalId)&&mail.sender_kind==='own_address')||!mail.sender)
    return {allowed:false,reason:'mail_source_changed_or_denied'}
  if(candidateId) {
    if(!input.person||input.company)return {allowed:false,reason:'mail_candidate_person_binding_required'}
    const candidate=(await sql<{first_name:string;last_name:string;title_before:string|null;title_after:string|null;email_norm:string}>`
      /* automatic_stored_mail_candidate_v1 */ SELECT c.first_name,c.last_name,c.title_before,c.title_after,c.email_norm
      FROM public.contact_email_import_candidate c JOIN public.email_message evidence
        ON evidence.tenant_id=c.tenant_id AND evidence.user_id=c.user_id AND evidence.id=${source.emailMessageId}::uuid
      WHERE c.tenant_id=${input.tenantId}::uuid AND c.user_id=${input.userId}::uuid AND c.id=${candidateId}::uuid
        AND c.id=${source.id}::uuid AND c.updated_at::text=${source.sourceVersion}
        AND c.status IN('pending','accepted') AND c.source_json->>'email_message_id'=${source.emailMessageId}
        AND c.source_json->'name_parse'->>'source' IN('display_name','manual')
        AND c.source_json->'name_parse'->'requires_review'='false'::jsonb
        AND length(btrim(c.first_name))>0 AND length(btrim(c.last_name))>0
        AND c.source_json->'name_parse'->>'first_name'=c.first_name
        AND c.source_json->'name_parse'->>'last_name'=c.last_name
        AND COALESCE(c.source_json->'name_parse'->>'title_before','')=COALESCE(c.title_before,'')
        AND COALESCE(c.source_json->'name_parse'->>'title_after','')=COALESCE(c.title_after,'')
        AND NOT EXISTS(SELECT 1 FROM public.object_ref blocked WHERE blocked.tenant_id=c.tenant_id
          AND blocked.object_type='contact_email_import_candidate' AND blocked.object_id=c.id
          AND(blocked.no_ai_usage OR blocked.deleted_at IS NOT NULL OR blocked.visibility_scope IN('restricted','audit_only')
            OR(blocked.owner_user_id IS NOT NULL AND blocked.owner_user_id<>${input.userId}::uuid)))
        AND(lower(btrim(evidence.from_email_norm))=c.email_norm OR EXISTS(
          SELECT 1 FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(evidence.to_addrs)='array' THEN evidence.to_addrs ELSE '[]'::jsonb END
            ||CASE WHEN jsonb_typeof(evidence.cc_addrs)='array' THEN evidence.cc_addrs ELSE '[]'::jsonb END
            ||CASE WHEN jsonb_typeof(evidence.bcc_addrs)='array' THEN evidence.bcc_addrs ELSE '[]'::jsonb END) entry(value)
          WHERE lower(btrim(COALESCE(entry.value->>'email',entry.value->>'address',entry.value->>'value')))=c.email_norm))
      FOR SHARE OF c`.execute(db)).rows[0]
    if(!candidate)return {allowed:false,reason:'stored_mail_candidate_changed_or_denied'}
    if(input.person.firstName!==candidate.first_name.trim()||input.person.lastName!==candidate.last_name.trim()
      ||(input.person.titleBefore?.trim()??'')!==(candidate.title_before?.trim()??'')
      ||(input.person.titleAfter?.trim()??'')!==(candidate.title_after?.trim()??'')
      ||input.person.email?.trim().toLowerCase()!==candidate.email_norm)
      return {allowed:false,reason:'stored_mail_candidate_fields_not_grounded'}
    return {allowed:true}
  }
  const identity=(await sql<StructuredMailCandidateIdentity>`/* automatic_mail_identity_source_v1 */
    SELECT e.given_name,e.family_name,e.org_name,
      CASE WHEN e.source_provider='google' THEN e.raw->'names' END AS google_names,
      CASE WHEN e.source_provider='google' THEN e.raw->'urls' END AS google_urls,
      CASE WHEN e.source_provider='microsoft' THEN e.raw->>'businessHomePage' END AS microsoft_business_homepage
    FROM public.external_contact e JOIN public.integration_account account
      ON account.tenant_id=e.tenant_id AND account.id=e.source_account_id AND account.user_id=e.user_id
        AND account.provider=e.source_provider::text
    WHERE e.tenant_id=${input.tenantId}::uuid AND e.user_id=${input.userId}::uuid
      AND e.id=${externalId!}::uuid AND e.deleted_at IS NULL
      AND COALESCE(e.source_etag,e.updated_at::text)=${source.sourceVersion}
      AND ${externalContactSourceVisibilityPredicate(input.userId, 'processing')}
      AND(EXISTS(SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(e.emails)='array' THEN e.emails ELSE '[]'::jsonb END) entry(value)
        WHERE lower(btrim(CASE WHEN jsonb_typeof(entry.value)='object'
          THEN COALESCE(entry.value->>'value',entry.value->>'address',entry.value->>'email') ELSE entry.value#>>'{}' END))=${mail.sender.trim().toLowerCase()})
        OR EXISTS(SELECT 1 FROM public.external_contact_point_link link JOIN public.contact_point point
          ON point.id=link.contact_point_id AND point.tenant_id=e.tenant_id WHERE link.external_contact_id=e.id
            AND point.type='email' AND point.value_norm=${mail.sender.trim().toLowerCase()}))
    FOR SHARE OF e,account`.execute(db)).rows[0]
  if(!identity)return {allowed:false,reason:'external_identity_changed_or_denied'}
  const titles=structuredMailCandidateTitles(identity)
  if(input.person&&(input.person.firstName!==identity.given_name?.trim()
    ||input.person.lastName!==(identity.family_name?.trim()??'')
    ||(input.person.titleBefore?.trim()??'')!==(titles.titleBefore??'')
    ||(input.person.titleAfter?.trim()??'')!==(titles.titleAfter??'')))
    return {allowed:false,reason:'external_person_fields_not_grounded'}
  if(input.person?.email!==undefined&&input.person.email.trim().toLowerCase()!==mail.sender.trim().toLowerCase())
    return {allowed:false,reason:'external_person_email_not_grounded'}
  if(input.company&&(input.company.name!==identity.org_name?.trim()
    ||input.company.website!==undefined&&normalizeChannel('url',input.company.website)!==structuredMailCandidateCompanyWebsite(identity)))
    return {allowed:false,reason:'external_company_fields_not_grounded'}
  return {allowed:true}
}

/** Recheck source ownership, revision and present read policy inside the governed create.
 * A model's URL or a completed report alone never grants authority to create from its prose.
 */
export async function checkAutoContactExternalSource(
  db: Kysely<Database>,
  input: { tenantId: string; userId: string; source: AutoContactExternalSource;
    person?:{firstName:string;lastName:string;email?:string;titleBefore?:string|null;titleAfter?:string|null};
    company?:{name:string;website?:string} }
): Promise<{ allowed: boolean; reason?: string }> {
  const { source } = input
  if(source.kind==='mail_candidate')return checkMailCandidateSource(db,input)
  if (!source.sourceRef) return { allowed: false, reason: 'source_reference_required' }
  if (source.kind === 'research' && source.sourceRef === `agent_session_step:${source.id}`) {
    if (!source.runId || !source.sourceUrl) return { allowed: false, reason: 'web_source_identity_required' }
    const step = (await readAutoContactWebStep(agentSessionScope(input.tenantId, db), { userId: input.userId, stepId: source.id, runId: source.runId })).rows[0]
    const payload = step?.input_json ?? {}
    const args = payload.arguments && typeof payload.arguments === 'object' ? payload.arguments : payload
    const webRead = step && (['web_search','web_browse','web_fetch','fetch_url'].includes(step.tool_key) ||
      ['workspace_read','read_source','connected_system_read','connected_result_read'].includes(normalizeLegacyToolName(step.tool_key)) &&
      (args.domain === 'web' || args.capability_id === 'sara.web.research'))
    if (!webRead || !publicResearchSourceRecords(step!.result_json).some(record => record.url === source.sourceUrl))
      return { allowed: false, reason: 'web_source_unavailable_or_denied' }
    return { allowed: true }
  }
  if (source.kind === 'research') {
    if (!source.runId) return { allowed: false, reason: 'research_run_required' }
    const found = (await sql<{ finding_metadata: Record<string, unknown>; run_input: Record<string, unknown> }>`
      SELECT f.metadata_json AS finding_metadata, r.input_json AS run_input
      FROM public.evidence_research_finding f
      JOIN public.evidence_research_run r ON r.tenant_id = f.tenant_id AND r.id = f.run_id
      WHERE f.tenant_id = ${input.tenantId}::uuid AND f.id = ${source.id}::uuid
        AND r.id = ${source.runId}::uuid AND r.user_id = ${input.userId}::uuid
        AND r.status IN ('running', 'completed', 'completed_with_warnings')
        AND r.cancelled_at IS NULL
        AND f.claim_status IN ('supported', 'partially_supported')
        AND f.source_refs_json @> ${JSON.stringify([source.sourceRef])}::jsonb
      FOR SHARE OF r, f
    `.execute(db)).rows[0]
    if (!found) return { allowed: false, reason: 'research_finding_unavailable' }
    const observation = readStoredResearchContactObservations(found.finding_metadata.crm_entities)
      .find(entity => entity.source_ref === source.sourceRef && entity.source_url === source.sourceUrl)
    if (found.finding_metadata?.crm_observation_contract !== 'sara.research-contact-observation.v1' || !observation)
      return { allowed: false, reason: 'research_observation_not_admitted' }
    const snapshot = await readResearchContactSourceSnapshot(db, { tenantId: input.tenantId,
      userId: input.userId, sourceRef: source.sourceRef, quote: observation.source_quote })
    if (!snapshot || snapshot.sourceVersion !== observation.source_version || snapshot.sourceHash !== observation.source_hash)
      return { allowed: false, reason: 'research_source_changed' }
    const current = found.run_input?._scope_revision ?? 0
    const revision = found.finding_metadata?._scope_revision ?? 0
    if (current !== revision) return { allowed: false, reason: 'research_scope_changed' }
    return { allowed: true }
  } else if (!/^(asset_version|asset_text_segment):[0-9a-f-]{36}$/iu.test(source.sourceRef)) {
    return { allowed: false, reason: 'document_version_required' }
  }
  if (!source.sourceVersion || !source.sourceHash || !source.evidenceQuote)
    return { allowed: false, reason: 'document_source_pins_required' }
  const snapshot = await readResearchContactSourceSnapshot(db, {
    tenantId: input.tenantId, userId: input.userId,
    sourceRef: source.sourceRef, quote: source.evidenceQuote,
  })
  if (!snapshot || snapshot.sourceVersion !== source.sourceVersion || snapshot.sourceHash !== source.sourceHash)
    return { allowed: false, reason: 'document_source_changed_or_denied' }
  return { allowed: true }
}
