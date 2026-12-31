import { sql, type Kysely, type RawBuilder } from 'kysely'
import type { Database } from '../../config/database'
import { DEFAULT_PAGE_SIZE } from '../../db/paging'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { createSemanticSourceAdmissionService } from '../semantic-memory/admission/SemanticSourceAdmissionService'
import { stripHtml } from '../EmailMessageNormalizationService'
import { mailboxProcessingSourcePredicate } from '../MailboxReadAccess'
import { emailHost } from '../senderDomainClassification'
import { resolveBackgroundProcessingCutoff } from '../../workers/processingCutoff'
import { EMAIL_VERDICT_INQUIRY_VERSION, type IndexVerdict } from './EmailIndexClassifier'
import { CERTAIN_KIND, decideMachineMailWithoutJudgment, isCertainPayment, machineMailReason } from './MachineMailRule'
import {
  EMAIL_INDEX_REFRESH_EGRESS_BLOCKED, emailIndexAiUsable, emailIndexKnownAddresses, emailIndexSources,
  type EmailIndexScope, type EmailIndexSource,
} from './EmailIndexSource'

const admittedMail = ['relevant', 'unclear'] as const

/** The sole relevance rule for a stored mail verdict, in Core and in set-based queries. */
export function mailAdmitted(admission: string | null | undefined): boolean
export function mailAdmitted(admission: RawBuilder<string | null>): RawBuilder<boolean>
export function mailAdmitted(admission: string | null | undefined | RawBuilder<string | null>) {
  if (typeof admission === 'string' || admission == null) {
    return admittedMail.some(value => value === admission)
  }
  return sql<boolean>`COALESCE(${admission} IN (${sql.join(admittedMail)}), FALSE)`
}

/** Sent relevance follows direction. Inbound decisions follow the source revision judged by S10. */
export function mailVerdictMatchesMessage(verdictAlias: string, mailAlias: string) {
  const verdict = (column: string) => sql.ref(`${verdictAlias}.${column}`)
  const mail = (column: string) => sql.ref(`${mailAlias}.${column}`)
  return sql<boolean>`${verdict('tenant_id')} = ${mail('tenant_id')}
    AND ${verdict('user_id')} = ${mail('user_id')}
    AND ${verdict('email_message_id')} = ${mail('id')}
    AND (${mail('direction')} = 'outbound'
      OR (${verdict('source_revision')} IS NOT DISTINCT FROM ${mail('email_index_source_revision')}
        AND ${verdict('stage_facts')}->'ready_for_work' IS DISTINCT FROM 'false'::jsonb))`
}

/** Semantic answers belong to the exact source revision, including sent mail. */
export function mailVerdictMatchesCurrentRevision(verdictAlias: string, mailAlias: string) {
  return sql<boolean>`${mailVerdictMatchesMessage(verdictAlias, mailAlias)}
    AND ${sql.ref(`${verdictAlias}.source_revision`)} IS NOT DISTINCT FROM
      ${sql.ref(`${mailAlias}.email_index_source_revision`)}`
}

export function mailVerdictIsOffer(verdictAlias: string) {
  return sql<boolean>`COALESCE(${sql.ref(`${verdictAlias}.offer_label`)} IN ('offer', 'fraud')
    AND ${sql.ref(`${verdictAlias}.offer_confidence`)} >= 0.6, FALSE)`
}

export interface MailVerdictIntent {
  kind: IndexVerdict['kind'] | null
  deal_direction: IndexVerdict['deal_direction'] | null
  is_inquiry: boolean | null
  inquiry_confidence: number | null
  intent: 'wants_to_buy_from_us' | 'wants_to_sell_to_us' | 'spam' | 'automated' | 'newsletter' | 'payment' | 'other' | null
  probability: number | null
  importance_override: 'low' | null
  status: 'complete' | 'unclear' | 'unavailable' | 'unknown'
}

/** Project the stored answers into the intent vocabulary used by existing mail consumers. */
export function mailVerdictIntentSql(verdictAlias: string) {
  const field = (column: string) => sql.ref(`${verdictAlias}.${column}`)
  return sql<MailVerdictIntent>`jsonb_build_object(
    'kind', ${field('kind')},
    'deal_direction', ${field('deal_direction')},
    'is_inquiry', ${field('is_inquiry')},
    'inquiry_confidence', ${field('inquiry_confidence')},
    'intent', CASE
      WHEN ${field('deal_direction')} = 'fraud' THEN 'spam'
      WHEN ${field('kind')} = 'payment_or_invoice' THEN 'payment'
      WHEN ${field('deal_direction')} = 'owner_gets_paid' THEN 'wants_to_buy_from_us'
      WHEN ${field('kind')} = 'automated' AND ${field('deal_direction')} = 'owner_would_pay'
        AND NOT ${mailVerdictIsOffer(verdictAlias)} THEN 'automated'
      WHEN ${field('deal_direction')} = 'owner_would_pay' THEN 'wants_to_sell_to_us'
      WHEN ${field('kind')} = 'automated' THEN 'automated'
      WHEN ${field('kind')} = 'newsletter_marketing' THEN 'newsletter'
      WHEN ${field('kind')} IS NOT NULL THEN 'other'
    END,
    'probability', CASE WHEN ${field('kind')} IS NOT NULL THEN ${field('confidence')} END,
    'importance_override', CASE WHEN ${mailVerdictIsOffer(verdictAlias)} THEN 'low' END,
    'status', CASE
      WHEN ${field('last_error_code')} IS NOT NULL THEN 'unavailable'
      WHEN ${field('kind')} IS NULL THEN 'unknown'
      WHEN ${field('confidence')} >= 0.6 THEN 'complete'
      ELSE 'unclear'
    END)`
}

/** Callers supply identities from already authorized mail rows. */
export async function readMailVerdictIntents(
  db: Kysely<Database>, tenantId: string, messageIds: readonly string[]
) {
  if (!messageIds.length) return []
  return (await sql<{ id: string; user_id: string; verdict: MailVerdictIntent }>`
    SELECT m.id, m.user_id, ${mailVerdictIntentSql('v')} AS verdict
    FROM public.email_message m
    JOIN public.email_index_classification v ON ${mailVerdictMatchesCurrentRevision('v', 'm')}
    WHERE m.tenant_id = ${tenantId}::uuid AND m.id = ANY(${messageIds}::uuid[])
      AND m.deleted_at IS NULL
  `.execute(db)).rows
}

/** Null is a verdict still outstanding, including a recorded retry or a stale inbound revision. */
export function storedMailAdmission(mailAlias: string) {
  return sql<string | null>`(SELECT mail_verdict.admission
    FROM public.email_index_classification AS mail_verdict
    WHERE ${mailVerdictMatchesMessage('mail_verdict', mailAlias)})`
}

export function inboundMailVerdictLock(scope: EmailIndexScope, messageId: string) {
  return sql`hashtext('email.index_classification.message'),hashtext(${scope.tenantId + ':' + messageId})`
}

/** The two admission refusals the index sweep remembers per mail. */
export type MailRefusalReason = 'default_exclude' | 'not_registered'

export async function readAllowedInboundVerdictSource(
  db: Kysely<Database>, scope: EmailIndexScope, messageId: string, cutoff: Date | null,
  options: { pendingOnly?: boolean; refreshAdmission?: boolean
    onRefused?: (mail: EmailIndexSource, reason: MailRefusalReason) => Promise<void> } = {},
) {
  const { onRefused, ...sourceOptions } = options
  const [mail] = (await emailIndexSources(scope, cutoff, {
    ids: [messageId], limit: 1, verdict: true, ...sourceOptions,
  }).execute(db)).rows
  if (mail?.direction !== 'inbound' || !mail.verdict_facts) return
  const admission = createSemanticSourceAdmissionService(db)
  const objectRefId = mail.verdict_facts.object_ref_id
  if (objectRefId) {
    const policy = await admission.read({ ...scope, objectRefId })
    if (policy?.admitted) return mail
    if (policy?.decision?.reason === 'default_exclude') await onRefused?.(mail, 'default_exclude')
  } else {
    if (await admission.admitsUnregisteredEmailMessage({ tenantId: scope.tenantId, messageId })) return mail
    await onRefused?.(mail, 'not_registered')
  }
}

/** A classified mail no longer carries a refusal. The row policy limits this to the owner's worker. */
async function forgetWithheldMail(db: Kysely<Database>, tenantId: string, messageId: string) {
  await sql`DELETE FROM public.email_index_withheld
    WHERE tenant_id=${tenantId}::uuid AND email_message_id=${messageId}::uuid`.execute(db)
}

/** A sent message is the first deterministic admission rule and needs no model call. */
export async function recordOutboundMailVerdict(db: Kysely<Database>, input: {
  tenantId: string; userId: string; messageId: string
}, options: { refreshThread?: boolean; allowUnregistered?: boolean
  onRefused?: (reason: MailRefusalReason) => Promise<void> } = {}): Promise<boolean> {
  const actor = getDatabaseTenantContext()
  if (actor?.tenantId !== input.tenantId || actor.userId !== input.userId || actor.isPlatformAdmin) {
    throw new Error('EMAIL_VERDICT_OWNER_CONTEXT_REQUIRED')
  }
  const readObject = () => db.selectFrom('object_ref').select('id')
    .where('tenant_id', '=', input.tenantId).where('object_type', '=', 'email_message')
    .where('object_id', '=', input.messageId).executeTakeFirst()
  let object = await readObject()
  if (!object && options.refreshThread) {
    // A provider can finalize a draft under the existing row ID.
    const { ensurePreparedRetrievalArrival } = await import('../prepared-work/PreparedRetrievalPipelineService')
    await ensurePreparedRetrievalArrival({ ...input, objectType: 'email_message', objectId: input.messageId })
    object = await readObject()
  }
  const admission = createSemanticSourceAdmissionService(db)
  if (object) {
    const policy = await admission.read({ tenantId: input.tenantId, objectRefId: object.id })
    if (!policy) throw new Error('EMAIL_VERDICT_POLICY_UNAVAILABLE')
    if (!policy.admitted) {
      if (policy.decision?.reason === 'default_exclude') await options.onRefused?.('default_exclude')
      return false
    }
  } else {
    if (!options.allowUnregistered) throw new Error('EMAIL_VERDICT_SOURCE_NOT_REGISTERED')
    if (!await admission.admitsUnregisteredEmailMessage({ tenantId: input.tenantId, messageId: input.messageId })) return false
  }
  const result = await sql`INSERT INTO public.email_index_classification
    (tenant_id, email_message_id, user_id, sender_kind, source_hash, source_revision,
     admission, admission_reason, decided_stage, stage_facts)
    SELECT m.tenant_id, m.id, m.user_id, 'own_address',
      encode(sha256(convert_to(jsonb_build_array('outbound-verdict-v1', m.id, m.email_index_source_revision)::text, 'UTF8')), 'hex'),
      m.email_index_source_revision, 'relevant', 'outbound', 1,
      jsonb_build_object('direction', m.direction)
    FROM public.email_message m
    WHERE m.tenant_id=${input.tenantId}::uuid AND m.user_id=${input.userId}::uuid
      AND m.id=${input.messageId}::uuid AND m.direction='outbound' AND m.deleted_at IS NULL
      ${options.allowUnregistered ? sql`AND ${emailIndexAiUsable('m')}` : sql``}
    ON CONFLICT (tenant_id, email_message_id) DO UPDATE SET
      admission=EXCLUDED.admission, admission_reason=EXCLUDED.admission_reason,
      decided_stage=EXCLUDED.decided_stage, stage_facts=EXCLUDED.stage_facts,
      updated_at=clock_timestamp()
    WHERE email_index_classification.user_id=EXCLUDED.user_id
      AND email_index_classification.admission IS NULL
    RETURNING email_message_id`.execute(db)
  if (result.rows.length) await forgetWithheldMail(db, input.tenantId, input.messageId)
  if (options.refreshThread) await refreshInboundMailAdmissions(db, input, { sentMessageId: input.messageId })
  return result.rows.length === 1
}

type Admission = 'relevant' | 'noise' | 'unclear'
type Decided = { admission: Admission; reason: string; stage: 1 | 2 | 3 }
type Relay = { email: string; name: string | null }

function readReplyTo(value: unknown): Relay[] {
  if (!Array.isArray(value)) return []
  return value.flatMap((entry) => {
    const address = typeof entry === 'string' ? entry : entry?.email ?? entry?.address
    const email = typeof address === 'string' ? address.trim().toLowerCase() : null
    if (!email || !/^[^\s@<>]+@[^\s@<>]+$/u.test(email)) return []
    const name = typeof entry?.name === 'string' ? entry.name.trim() || null : null
    return [{ email, name }]
  })
}

export function readInboundStageOne(mail: EmailIndexSource) {
  const stored = mail.verdict_facts!
  const replyTo = readReplyTo(stored.reply_to)
  const replyToDiffers = replyTo.some(({ email }) => email !== mail.sender?.trim().toLowerCase())
  const ownerCarrier = stored.dmarc_aligned && (stored.carrier_owned || stored.carrier_domain_owned)
  const hasBody = mail.body_source === 'body_html'
    ? Boolean(stripHtml(mail.body_head).trim())
    : Boolean(mail.body_head.trim()) && mail.body_source !== 'snippet'
  const relay = mail.is_auto_generated && hasBody && replyToDiffers && replyTo.length === 1
    ? replyTo[0] : null
  return {
    relay,
    facts: {
      direction: 'inbound',
      reply_to_differs: replyToDiffers,
      has_list_id: mail.has_list_id,
      auto_generated: mail.is_auto_generated,
      sender_hidden: stored.sender_hidden,
      answered: stored.answered,
      bulk_band: stored.bulk_band,
      owner_form_with_message: relay !== null && ownerCarrier,
      dkim_pass: stored.dkim_pass,
      dmarc_aligned: stored.dmarc_aligned,
      rspamd_score: stored.rspamd_score,
      rspamd_action: stored.rspamd_action,
      ready_for_work: stored.ready_for_work ?? true,
      importance_correction: stored.importance_correction ?? null,
      urgency_correction: stored.urgency_correction ?? null,
    },
  }
}

async function readInboundRelationship(
  db: Kysely<Database>, scope: EmailIndexScope, mail: EmailIndexSource, relay: Relay | null
) {
  const sender = relay?.email ?? mail.sender
  const domain = emailHost(sender)
  const thread = mail.verdict_facts?.thread_id ?? null
  const occurredAt = mail.message_at
  const prior = sql`COALESCE(previous.received_at,previous.sent_at)<${occurredAt}::timestamptz`
  const currentMailbox = mailboxProcessingSourcePredicate({
    tenantId: 'previous.tenant_id', ownerUserId: 'previous.user_id', sourceAccountId: 'previous.source_account_id',
  }, scope.userId, false)
  const priorMail = sql`previous.tenant_id=${scope.tenantId}::uuid AND previous.user_id=${scope.userId}::uuid
    AND previous.id<>${mail.id}::uuid AND previous.deleted_at IS NULL
    AND ${emailIndexAiUsable('previous')} AND ${currentMailbox}`
  const linkScope = sql`link.tenant_id=${scope.tenantId}::uuid AND link.user_id=${scope.userId}::uuid`
  const facts = await sql<{
    owner_in_thread: boolean; prior_address_both_ways: boolean; prior_company_domain_both_ways: boolean
    sender_contact: boolean; calendar_with_sender: boolean
  }>`/* email_inbound_relationship_v1 */ WITH company_domain AS (
    SELECT ${domain}::text AS domain
    WHERE EXISTS (SELECT 1 FROM public.company company
      WHERE company.tenant_id=${scope.tenantId}::uuid AND company.is_active AND company.deleted_at IS NULL
        AND regexp_replace(lower(split_part(regexp_replace(company.website, '^[[:alpha:]][[:alnum:]+.-]*://', ''), '/', 1)),
          '^www\\.', '')=${domain})
  ), relationship AS (
    SELECT
      EXISTS (SELECT 1 FROM public.email_message previous
        WHERE ${priorMail}
          AND previous.direction='outbound' AND previous.thread_id=${thread}::uuid) AS owner_in_thread,
      EXISTS (SELECT 1 FROM public.email_message previous
        JOIN public.email_message_correspondent_v1 link ON link.message_id=previous.id AND ${linkScope}
        WHERE ${priorMail}
          AND link.role='from' AND link.address=${sender}
          AND previous.direction='inbound' AND ${prior}) AS inbound_address,
      EXISTS (SELECT 1 FROM public.email_message previous
        JOIN public.email_message_correspondent_v1 link ON link.message_id=previous.id AND ${linkScope}
        WHERE ${priorMail}
          AND link.role IN ('to','cc','bcc') AND link.address=${sender}
          AND previous.direction='outbound' AND ${prior}) AS outbound_address,
      EXISTS (SELECT 1 FROM public.email_message previous
        JOIN public.email_message_correspondent_v1 link ON link.message_id=previous.id AND ${linkScope}
        CROSS JOIN company_domain
        WHERE ${priorMail}
          AND link.role='from' AND link.domain=company_domain.domain
          AND previous.direction='inbound' AND ${prior}) AS inbound_company,
      EXISTS (SELECT 1 FROM public.email_message previous
        JOIN public.email_message_correspondent_v1 link ON link.message_id=previous.id AND ${linkScope}
        CROSS JOIN company_domain
        WHERE ${priorMail}
          AND link.role IN ('to','cc','bcc') AND link.domain=company_domain.domain
          AND previous.direction='outbound' AND ${prior}) AS outbound_company
  )
  SELECT COALESCE(owner_in_thread,false) AS owner_in_thread,
    COALESCE(inbound_address AND outbound_address,false) AS prior_address_both_ways,
    COALESCE(inbound_company AND outbound_company,false) AS prior_company_domain_both_ways,
    (${!relay && mail.sender_kind === 'known_contact'} OR EXISTS (
      SELECT 1 FROM (${emailIndexKnownAddresses(scope.tenantId)}) known
      WHERE known.address=${sender}
    )) AS sender_contact,
    EXISTS (SELECT 1 FROM public.calendar_attendee attendee
      JOIN public.calendar_event event ON event.id=attendee.calendar_event_id
      JOIN public.integration_account account ON account.tenant_id=event.tenant_id AND account.id=event.source_account_id
      WHERE event.tenant_id=${scope.tenantId}::uuid AND event.user_id=${scope.userId}::uuid
        AND event.deleted_at IS NULL AND event.status<>'cancelled' AND NOT event.is_cancelled_instance
        AND event.visibility NOT IN ('private','confidential') AND NOT attendee.is_self
        AND account.deleted_at IS NULL AND account.status='active'
        AND attendee.email_norm=${sender}
        AND NOT EXISTS (SELECT 1 FROM public.object_ref r WHERE r.tenant_id=event.tenant_id
          AND r.object_type='calendar_event' AND r.object_id=event.id
          AND (r.no_ai_usage OR r.deleted_at IS NOT NULL OR r.visibility_scope NOT IN ('tenant','scope')))
    ) AS calendar_with_sender
  FROM relationship`.execute(db)
  return facts.rows[0]
}

export async function readInboundVerdictFacts(db: Kysely<Database>, scope: EmailIndexScope, mail: EmailIndexSource) {
  const { facts, relay } = readInboundStageOne(mail)
  let decision: Decided | null = null
  if (facts.sender_hidden) decision = { admission: 'noise', reason: 'sender_hidden', stage: 1 }
  else if (facts.importance_correction === 'high') decision = { admission: 'relevant', reason: 'user_correction', stage: 1 }
  else if (facts.answered) decision = { admission: 'relevant', reason: 'answered', stage: 1 }
  else if (facts.owner_form_with_message) decision = { admission: 'relevant', reason: 'owner_form_message', stage: 1 }
  const machineReason = machineMailReason({ bulkBand: facts.bulk_band, automatic: facts.auto_generated && !relay })
  if (decision) return { facts, relay, decision, machineReason }

  const relationship = await readInboundRelationship(db, scope, mail, relay)
  const relevant = (
    ['owner_in_thread', 'sender_contact', 'prior_address_both_ways', 'prior_company_domain_both_ways', 'calendar_with_sender'] as const
  ).find((fact) => relationship[fact])
  if (relevant) decision = { admission: 'relevant', reason: relevant, stage: 2 }
  else if (machineReason) decision = decideMachineMailWithoutJudgment(machineReason, {
    distributionList: mail.verdict_facts?.distribution_list, judgmentAllowed: mail.verdict_facts?.machine_judgment_allowed,
  })
  else if (facts.rspamd_action === 'reject') decision = { admission: 'noise', reason: 'rspamd_reject', stage: 1 }
  return { facts: { ...facts, ...relationship }, relay, decision, machineReason }
}

/** The relationship and correction stages can change without invalidating the model's mail evidence. */
export async function readPriorInboundMailVerdict(db: Kysely<Database>, scope: EmailIndexScope, mail: EmailIndexSource) {
  const prior = (await sql<{
    admission: Admission | null
    admission_reason: string | null
    judgment: IndexVerdict | null
  }>`SELECT admission, admission_reason,
    CASE WHEN inquiry_version=${EMAIL_VERDICT_INQUIRY_VERSION}
      AND source_owner_address IS NOT DISTINCT FROM ${mail.owner_address}
      AND kind IS NOT NULL AND deal_direction IS NOT NULL AND individual IS NOT NULL
      AND model IS NOT NULL AND reason IS NOT NULL AND confidence IS NOT NULL
      AND is_inquiry IS NOT NULL AND inquiry_confidence IS NOT NULL THEN
        jsonb_build_object('kind',kind,'deal_direction',deal_direction,'individual',individual,
          'model',model,'reason',reason,'confidence',confidence,'is_inquiry',is_inquiry,'inquiry_confidence',inquiry_confidence)
    END AS judgment
    FROM public.email_index_classification
    WHERE tenant_id=${scope.tenantId}::uuid AND user_id=${scope.userId}::uuid AND email_message_id=${mail.id}::uuid
      AND CASE WHEN ${mail.source_revision ?? null}::uuid IS NULL THEN source_hash=${mail.source_hash}
        ELSE source_revision=${mail.source_revision ?? null}::uuid END
  `.execute(db)).rows[0]
  return prior
}

export function decideJevVerdict(jev: IndexVerdict): Decided {
  const kind = jev.kind
  const relevant = kind === 'customer_inquiry' || kind === 'existing_business' ||
    kind === 'partner_or_peer' || kind === 'personal_other' || isCertainPayment(jev)
  const noise = (kind === 'newsletter_marketing' || kind === 'automated') && jev.confidence >= CERTAIN_KIND
  return { admission: relevant ? 'relevant' : noise ? 'noise' : 'unclear', reason: kind, stage: 3 }
}

export async function writeInboundMailVerdict(
  db: Kysely<Database>, scope: EmailIndexScope, mail: EmailIndexSource, cutoff: Date | null,
  stages: Awaited<ReturnType<typeof readInboundVerdictFacts>>, jev: IndexVerdict | null,
  failure?: { code: string; retrySeconds: number },
  options: { refreshAdmission?: boolean; readmitted?: boolean } = {},
) {
  const decision = stages.decision ?? (jev && decideJevVerdict(jev))
  const dealDirection =
    (mail.verdict_facts?.carrier_owned || mail.verdict_facts?.carrier_domain_owned)
    && jev?.kind === 'automated'
    && jev.deal_direction === 'owner_would_pay'
      ? 'no_deal'
      : jev?.deal_direction ?? null
  const offer = jev && jev.confidence >= 0.6
    ? jev.kind === 'vendor_pitch' ? 'offer' : jev.kind === 'scam_phishing' ? 'fraud' : null
    : null
  const legacyNoise = jev?.kind === 'automated' || jev?.kind === 'newsletter_marketing' || jev?.kind === 'scam_phishing'
  const legacyClass = jev ? (legacyNoise ? 'noise' : 'signal') : null
  // Keep model answers when only the relationship or correction changes on this source revision.
  const sameRevision = sql`email_index_classification.source_revision IS NOT DISTINCT FROM EXCLUDED.source_revision`
  const currentStageFacts = sql`EXCLUDED.stage_facts || CASE WHEN ${sameRevision}
    THEN jsonb_strip_nulls(jsonb_build_object(
      'readmitted', COALESCE(EXCLUDED.stage_facts->'readmitted', email_index_classification.stage_facts->'readmitted'),
      'machine_judgment', COALESCE(EXCLUDED.stage_facts->'machine_judgment', email_index_classification.stage_facts->'machine_judgment'),
      'retrieval_readmission_revision', email_index_classification.stage_facts->'retrieval_readmission_revision'))
    ELSE '{}'::jsonb END`
  const revokedCorrection = options.refreshAdmission
    ? sql`(EXCLUDED.last_error_code IS NOT NULL AND email_index_classification.admission_reason='user_correction')`
    : sql`FALSE`
  const keepJudgment = sql`(EXCLUDED.decided_stage IN (1,2) OR ${revokedCorrection})
    AND EXCLUDED.class IS NULL AND email_index_classification.class IS NOT NULL
    AND email_index_classification.inquiry_version IS NOT DISTINCT FROM EXCLUDED.inquiry_version
    AND email_index_classification.source_owner_address IS NOT DISTINCT FROM EXCLUDED.source_owner_address
    AND (email_index_classification.source_hash=EXCLUDED.source_hash OR (
      email_index_classification.source_revision IS NOT NULL AND ${sameRevision}
    ))`
  const stageFacts = {
    ...stages.facts,
    ...(options.readmitted ? { readmitted: true } : {}),
    ...(failure?.code === EMAIL_INDEX_REFRESH_EGRESS_BLOCKED ? { refresh_egress_blocked: true } : {}),
  }
  const stored = await sql<{ revision: string }>`INSERT INTO public.email_index_classification
    (tenant_id,email_message_id,user_id,class,sender_kind,reason,provider,model,confidence,is_inquiry,inquiry_confidence,
     source_hash,last_error_code,next_retry_at,source_revision,inquiry_version,source_owner_address,
     admission,admission_reason,decided_stage,stage_facts,kind,deal_direction,individual,offer_label,offer_confidence,relay_sender,relay_name)
    SELECT ${scope.tenantId}::uuid,${mail.id}::uuid,${scope.userId}::uuid,${legacyClass},current_source.sender_kind,
      ${jev?.reason??null},'typesafe',${jev?.model??null},${jev?.confidence??null},${jev?.is_inquiry??null}::boolean,
      ${jev?.inquiry_confidence??null},current_source.source_hash,
      ${decision ? null : failure?.code ?? null},${decision ? sql`NULL` : sql`clock_timestamp()+(${failure?.retrySeconds ?? null}::int*interval '1 second')`},
      current_source.source_revision,${EMAIL_VERDICT_INQUIRY_VERSION},current_source.owner_address,
      ${decision?.admission??null},${decision?.reason??null},${decision?.stage??null},
      ${JSON.stringify(stageFacts)}::jsonb,${jev?.kind??null},${dealDirection},${jev?.individual??null},
      ${offer},${offer ? jev!.confidence : null},${stages.relay?.email??null},${stages.relay?.name??null}
    FROM (${emailIndexSources(scope,cutoff,{ids:[mail.id],limit:1,verdict:true,refreshAdmission:options.refreshAdmission})}) current_source
    WHERE current_source.direction='inbound' AND current_source.source_hash=${mail.source_hash}
      AND current_source.verdict_facts=${JSON.stringify(mail.verdict_facts)}::jsonb
    ON CONFLICT (tenant_id,email_message_id) DO UPDATE SET
      sender_kind=EXCLUDED.sender_kind,
      class=CASE WHEN ${keepJudgment} THEN email_index_classification.class ELSE EXCLUDED.class END,
      reason=CASE WHEN ${keepJudgment} THEN email_index_classification.reason ELSE EXCLUDED.reason END,
      model=CASE WHEN ${keepJudgment} THEN email_index_classification.model ELSE EXCLUDED.model END,
      confidence=CASE WHEN ${keepJudgment} THEN email_index_classification.confidence ELSE EXCLUDED.confidence END,
      is_inquiry=CASE WHEN ${keepJudgment} THEN email_index_classification.is_inquiry ELSE EXCLUDED.is_inquiry END,
      inquiry_confidence=CASE WHEN ${keepJudgment} THEN email_index_classification.inquiry_confidence ELSE EXCLUDED.inquiry_confidence END,
      source_hash=EXCLUDED.source_hash,
      last_error_code=CASE WHEN ${keepJudgment} THEN NULL ELSE EXCLUDED.last_error_code END,
      next_retry_at=CASE WHEN ${keepJudgment} THEN NULL ELSE EXCLUDED.next_retry_at END,
      source_revision=EXCLUDED.source_revision,inquiry_version=EXCLUDED.inquiry_version,source_owner_address=EXCLUDED.source_owner_address,
      admission=EXCLUDED.admission,admission_reason=EXCLUDED.admission_reason,decided_stage=EXCLUDED.decided_stage,
      stage_facts=${currentStageFacts},
      kind=CASE WHEN ${keepJudgment} THEN email_index_classification.kind ELSE EXCLUDED.kind END,
      deal_direction=CASE WHEN ${keepJudgment} THEN email_index_classification.deal_direction ELSE EXCLUDED.deal_direction END,
      individual=CASE WHEN ${keepJudgment} THEN email_index_classification.individual ELSE EXCLUDED.individual END,
      offer_label=CASE WHEN ${keepJudgment} THEN email_index_classification.offer_label ELSE EXCLUDED.offer_label END,
      offer_confidence=CASE WHEN ${keepJudgment} THEN email_index_classification.offer_confidence ELSE EXCLUDED.offer_confidence END,
      relay_sender=EXCLUDED.relay_sender,relay_name=EXCLUDED.relay_name,
      updated_at=clock_timestamp(),
      attempts=CASE WHEN email_index_classification.source_hash=EXCLUDED.source_hash
        THEN email_index_classification.attempts+1 ELSE 1 END
    WHERE email_index_classification.user_id=EXCLUDED.user_id
      AND NOT (EXCLUDED.last_error_code IS NOT NULL AND email_index_classification.class IS NOT NULL
        AND email_index_classification.source_hash=EXCLUDED.source_hash AND ${revokedCorrection} IS NOT TRUE)
      ${options.refreshAdmission ? sql`AND (
        NOT ${sameRevision}
        OR email_index_classification.source_hash IS DISTINCT FROM EXCLUDED.source_hash
        OR email_index_classification.admission IS DISTINCT FROM EXCLUDED.admission
        OR email_index_classification.admission_reason IS DISTINCT FROM EXCLUDED.admission_reason
        OR email_index_classification.stage_facts IS DISTINCT FROM ${currentStageFacts}
      )` : sql``}
    RETURNING extract(epoch FROM updated_at)::text AS revision`.execute(db)
  if (stored.rows[0]) await forgetWithheldMail(db, scope.tenantId, mail.id)
  return stored.rows[0]
}

type InboundAdmissionChange =
  | { correctionOn: string }
  | { sentMessageId: string }

export async function refreshInboundMailAdmissions(
  db: Kysely<Database>, scope: EmailIndexScope, change: InboundAdmissionChange,
) {
  const actor = getDatabaseTenantContext()
  if (actor?.tenantId !== scope.tenantId || actor.isPlatformAdmin ||
      (actor.userId ? actor.userId !== scope.userId : !['worker', 'platform_worker'].includes(actor.tenantRole ?? ''))) {
    throw new Error('EMAIL_VERDICT_OWNER_CONTEXT_REQUIRED')
  }
  return runWithDatabaseTenantContext({ ...actor, userId: scope.userId, isPlatformAdmin: false },
    () => refreshOwnedInboundMailAdmissions(db, scope, change))
}

async function refreshOwnedInboundMailAdmissions(
  db: Kysely<Database>, scope: EmailIndexScope, change: InboundAdmissionChange,
) {
  const cutoff = resolveBackgroundProcessingCutoff({ cutoff: process.env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC }) ?? null
  const { classifyNewInboundMail, emailIndexErrorCode } = await import('./EmailIndexSweeper')
  const refresh = async (messageId: string) => {
    try {
      await classifyNewInboundMail(db, scope, messageId, cutoff, { refreshAdmission: true })
    } catch (error) {
      console.warn('Mail admission recalculation failed', {
        tenant_id: scope.tenantId, message_id: messageId, code: emailIndexErrorCode(error),
      })
    }
  }
  if ('correctionOn' in change) {
    await refresh(change.correctionOn)
    return
  }
  // The persisted sent row supplies the thread and the mailbox owner.
  const sentMailbox = mailboxProcessingSourcePredicate({
    tenantId: 'sent.tenant_id', ownerUserId: 'sent.user_id', sourceAccountId: 'sent.source_account_id',
  }, scope.userId, false)
  const matches = sql`EXISTS (SELECT 1 FROM public.email_message sent
    WHERE sent.tenant_id=m.tenant_id AND sent.user_id=m.user_id AND sent.id=${change.sentMessageId}::uuid
      AND sent.thread_id=m.thread_id AND sent.direction='outbound' AND sent.deleted_at IS NULL
      AND ${emailIndexAiUsable('sent')} AND ${sentMailbox}
      AND ${mailAdmitted(storedMailAdmission('sent'))})`
  const mailbox = mailboxProcessingSourcePredicate({
    tenantId: 'm.tenant_id', ownerUserId: 'm.user_id', sourceAccountId: 'm.source_account_id',
  }, scope.userId, false)
  let afterId: string | undefined
  for (;;) {
    const result = await sql<{ id: string }>`SELECT m.id FROM public.email_message m
      WHERE m.tenant_id=${scope.tenantId}::uuid AND m.user_id=${scope.userId}::uuid
        AND m.direction='inbound' AND m.deleted_at IS NULL
        AND ${emailIndexAiUsable('m')} AND ${mailbox} AND ${matches}
        ${afterId ? sql`AND m.id > ${afterId}::uuid` : sql``}
      ORDER BY m.id LIMIT ${DEFAULT_PAGE_SIZE}`.execute(db)
    for (const { id } of result.rows) await refresh(id)
    if (result.rows.length < DEFAULT_PAGE_SIZE) return
    afterId = result.rows.at(-1)!.id
  }
}

/** Rebuild retired retrieval artifacts through their usual generations and queues. */
export async function markRetiredMailRetrievalForReadmission(
  db: Kysely<Database>, scope: EmailIndexScope, id: string, revision: string,
) {
  await sql`UPDATE public.email_index_classification verdict
    SET stage_facts=jsonb_set(verdict.stage_facts, '{retrieval_readmission_revision}', to_jsonb(${revision}::text))
    WHERE verdict.tenant_id=${scope.tenantId}::uuid AND verdict.user_id=${scope.userId}::uuid
      AND verdict.email_message_id=${id}::uuid AND EXISTS (
        SELECT 1 FROM public.object_ref ref
        WHERE ref.tenant_id=verdict.tenant_id AND ref.object_type='email_message'
          AND ref.object_id=verdict.email_message_id AND ref.deleted_at IS NULL AND NOT ref.no_ai_usage
          AND EXISTS (SELECT 1 FROM public.rag_chunk chunk
            WHERE chunk.tenant_id=ref.tenant_id AND chunk.object_ref_id=ref.id
              AND chunk.owner_kind='source' AND chunk.source_hash=ref.source_hash AND NOT chunk.is_current)
          AND NOT EXISTS (SELECT 1 FROM public.rag_chunk chunk
            WHERE chunk.tenant_id=ref.tenant_id AND chunk.object_ref_id=ref.id
              AND chunk.owner_kind='source' AND chunk.source_hash=ref.source_hash AND chunk.is_current)
      )`.execute(db)
}

export async function readMailRetrievalReadmissionRevision(
  db: Kysely<Database>, tenantId: string, id: string,
) {
  const [row] = (await sql<{ revision: string | null }>`
    SELECT verdict.stage_facts->>'retrieval_readmission_revision' AS revision
    FROM public.email_message mail
    JOIN public.email_index_classification verdict ON ${mailVerdictMatchesCurrentRevision('verdict', 'mail')}
    WHERE mail.tenant_id=${tenantId}::uuid AND mail.id=${id}::uuid AND mail.deleted_at IS NULL
  `.execute(db)).rows
  return row?.revision ?? null
}

/** Knowledge discovery advances on the saved verdict timestamp. Retrieval uses its normal arrival. */
export async function resumeAdmittedMailRetrieval(
  db: Kysely<Database>, scope: EmailIndexScope, mail: EmailIndexSource, cutoff: Date | null, revision: string,
) {
  if (cutoff && (!mail.message_at || new Date(mail.message_at).getTime() <= cutoff.getTime())) {
    const { emailIndexExecutionMailAllowed } = await import('../../db/repositories/emailMessage')
    if (!await emailIndexExecutionMailAllowed(db, scope.tenantId, scope.userId, mail.id, cutoff)) return
  }
  await markRetiredMailRetrievalForReadmission(db, scope, mail.id, revision)
  const { PreparedRetrievalPipelineService } = await import('../prepared-work/PreparedRetrievalPipelineService')
  await new PreparedRetrievalPipelineService(db).ensureArrival({
    ...scope, objectType: 'email_message', objectId: mail.id, reactivateCancelled: true,
  })
}
