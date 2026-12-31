import { enqueueSavedMailRoutine } from '../MailRoutineService'
import { AUTHORITY_DELIVERY_SETTINGS_KEY, normalizeAuthorityDeliverySettings, isAuthorityDeliverySender, assessAuthorityDelivery } from '../AuthorityDeliveryPolicyService'
import { loadCanonicalPromptPreferences } from '../../ai-employees/canonical/promptContext'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { SARA_OWNER_TENANT_ID } from '../../config/ownerTenant'
import { NotificationService } from '../NotificationService'
import { parseEmailPaymentFact, type EmailMessageAssessmentResult, type EmailPaymentExtraction } from './EmailAtomicUnitSemanticEnvelope'
import { emailPaymentKey, emailPaymentText } from './EmailPaymentFact'
import { BResultService } from '../BResultService'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import type { PreparedAtomicUnitEmailMaterializationClaim } from './PreparedAtomicUnitEmailMaterializationPipelineService'
import authorityCopy from './authority-delivery-copy.json'

const emailTextTools = require('@postalsys/email-text-tools') as { htmlToText: (html: string) => string }

// The owner mailbox discovery outage, through the S15 Demo publish.
const mailInfoOutageStartedAt = Date.parse('2026-12-03T01:59:00+01:00')
const mailInfoDiscoveryFixedAt = Date.parse('2026-12-10T02:10:40.246+01:00')

type SourceGeneration = PreparedAtomicUnitEmailMaterializationClaim['sourceGeneration']
export type AssessmentClaim = {
  tenantId: string
  preparedJobId: string
  sourceGeneration: Pick<Extract<SourceGeneration, { sourceFamily: 'email_message' }>,
    'sourceFamily' | 'sourceObjectId' | 'sourceHash' | 'objectRefId' | 'sourceAccountId' | 'ownerUserId'>
    | Exclude<SourceGeneration, { sourceFamily: 'email_message' }>
}

interface MailAssessmentSource {
  user_id: string
  subject: string | null
  from_name: string | null
  from_email_norm: string | null
  direction: string
  received_at: Date | null
  no_ai_usage: boolean
  deleted: boolean
  gate_decision: string | null
  account_status: string
  first_sync_mode: string | null
  first_sync_trigger: string | null
  notify_preference: string | null
  mail_routine_settings?: { enabled?: boolean } | null
  authority_settings?: unknown
  body_clean_text?: string | null
  body_text?: string | null
  body_html?: string | null
  owner_language?: string | null
}

export interface PreparedMailAssessmentSource {
  readonly identity: string
  readonly source: MailAssessmentSource | null
}

function assessmentSourceIdentity(claim: AssessmentClaim): string {
  return JSON.stringify([claim.tenantId, claim.preparedJobId, claim.sourceGeneration])
}

/** Persist beside the fenced extraction; deliver through the existing recipient/source dedupe. */
/** Plain German text for a mail info: sender name, Vienna weekday date time, reason, due date. No ISO stamp, no raw address. */
function viennaStamp(value: unknown, locale = 'de-AT', includeYear = false): string | null {
  const date = new Date(String(value))
  if (!value || Number.isNaN(date.getTime())) return null
  const parts = Object.fromEntries(new Intl.DateTimeFormat(locale, { weekday: 'short', day: '2-digit', month: '2-digit',
    ...(includeYear ? { year: 'numeric' as const } : {}),
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'Europe/Vienna' })
    .formatToParts(date).map((part) => [part.type, part.value]))
  return `${String(parts.weekday).replace(/\.$/, '')} ${parts.day}.${parts.month}.${includeYear ? parts.year : ''} ${parts.hour}:${parts.minute}`
}
function plainMailInfoText(input: { fromName: string | null; fromAddress: string | null; receivedAt: unknown
  subject: string | null; reason: string | null; dueAt: unknown; authorityDelivery?: boolean; language?: string | null }): string {
  const domain = (input.fromAddress ?? '').split('@')[1]
  if (input.authorityDelivery) {
    const locale = input.language?.toLowerCase().startsWith('de') ? 'de' : 'en'
    const copy = authorityCopy[locale]
    const authority = input.fromName?.trim() || domain || copy.unknown
    const received = viennaStamp(input.receivedAt, locale, true)
    const due = viennaStamp(input.dueAt, locale, true)
    return [`${copy.newMail} ${authority}${received ? ` (${received})` : ''}: ${input.subject?.trim() || copy.noSubject}.`,
      input.reason?.trim(), `${copy.deadline}: ${due ?? copy.unknown}.`, `${copy.authority}: ${authority}.`,
      `${copy.documentKind}: ${input.subject?.trim() || copy.unknown}.`].filter(Boolean).join(' ')
  }
  const sender = input.fromName?.trim() || (domain ? `Absender bei ${domain}` : 'einem unbekannten Absender')
  const received = viennaStamp(input.receivedAt)
  const due = viennaStamp(input.dueAt)
  const head = `Neue Mail von ${sender}${received ? ` (${received})` : ''}: ${input.subject?.trim() || 'ohne Betreff'}`
  return [head + '.', input.reason?.trim(), due ? `Frist: ${due}.` : null].filter(Boolean).join(' ')
}

export class EmailAssessmentInfoBridge {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly dependencies: {
      notify?: Pick<NotificationService, 'notifySaraInfo'>
      now?: () => Date
      preparedSource?: PreparedMailAssessmentSource
      afterCommit?: (work: () => Promise<void>) => void
    } = {}
  ) {}

  /** Read before the first materialization write: the sync-history lookup must not hold Epoch. */
  async prepareSource(claim: AssessmentClaim): Promise<PreparedMailAssessmentSource> {
    const generation = claim.sourceGeneration
    const source = generation.sourceFamily === 'email_message' ? (await sql<MailAssessmentSource>`
      SELECT m.user_id,m.subject,m.from_name,m.from_email_norm,m.direction,m.received_at,
        o.no_ai_usage,(m.deleted_at IS NOT NULL OR o.deleted_at IS NOT NULL) AS deleted,
        q.gate_decision,a.status AS account_status,
        first_sync.mode::text AS first_sync_mode,first_sync.run_trigger AS first_sync_trigger,
        settings.value->>'notify' AS notify_preference,
        authority_settings.value AS authority_settings,mail_routine_settings.value AS mail_routine_settings,
        m.body_clean_text,m.body_text,m.body_html
      FROM email_message m
      JOIN object_ref o ON o.tenant_id=m.tenant_id AND o.object_type='email_message' AND o.object_id=m.id
      JOIN integration_account a ON a.tenant_id=m.tenant_id AND a.id=m.source_account_id AND a.user_id=m.user_id
      LEFT JOIN LATERAL (
        SELECT gate_decision FROM email_qualification qualification
        WHERE qualification.tenant_id=m.tenant_id AND qualification.email_id=m.id
        ORDER BY qualification.processed_at DESC,qualification.created_at DESC LIMIT 1
      ) q ON true
      LEFT JOIN user_settings settings ON settings.tenant_id=m.tenant_id AND settings.user_id=m.user_id
        AND settings.key='sara.proactive'
      LEFT JOIN user_settings mail_routine_settings ON mail_routine_settings.tenant_id=m.tenant_id
        AND mail_routine_settings.user_id=m.user_id AND mail_routine_settings.key='mail_routine'
      LEFT JOIN user_settings authority_settings ON authority_settings.tenant_id=m.tenant_id
        AND authority_settings.user_id=m.user_id AND authority_settings.key=${AUTHORITY_DELIVERY_SETTINGS_KEY}
      LEFT JOIN LATERAL (
        SELECT sr.mode,sr.run_trigger
        FROM sync_item si JOIN sync_run sr ON sr.id=si.sync_run_id
        WHERE sr.tenant_id=m.tenant_id AND sr.integration_account_id=m.source_account_id
          AND sr.product='mail' AND si.entity_type='email_message'
          AND si.source_object_id=m.source_object_id AND si.action='upsert'
        ORDER BY si.created_at,si.id LIMIT 1
      ) first_sync ON true
      WHERE m.tenant_id=${claim.tenantId}::uuid AND m.id=${generation.sourceObjectId}::uuid
        AND o.id=${generation.objectRefId}::uuid AND o.source_hash=${generation.sourceHash}
        AND m.source_account_id=${generation.sourceAccountId}::uuid AND a.deleted_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM object_ref thread_policy
          WHERE thread_policy.tenant_id=m.tenant_id AND thread_policy.object_type='email_thread'
            AND thread_policy.object_id=m.thread_id AND (thread_policy.no_ai_usage OR thread_policy.deleted_at IS NOT NULL))
        AND (${generation.ownerUserId}::uuid IS NULL OR m.user_id=${generation.ownerUserId}::uuid)
    `.execute(this.db)).rows[0] ?? null : null
    if (source && isAuthorityDeliverySender(source.from_email_norm, normalizeAuthorityDeliverySettings(source.authority_settings))) {
      const preferences = await loadCanonicalPromptPreferences(this.db, claim.tenantId, source.user_id)
      source.owner_language = preferences?.user_language.primary_language ?? preferences?.user_language.ui_locale ?? null
    }
    return { identity: assessmentSourceIdentity(claim), source }
  }

  async saveAndNotify(input: { claim: AssessmentClaim; assessment: EmailMessageAssessmentResult; payment?: EmailPaymentExtraction; authorityDeliveryBackfill?: true }) {
    if (input.claim.sourceGeneration.sourceFamily !== 'email_message') return { status: 'not_applicable' as const }
    const prepared = this.dependencies.preparedSource ?? await this.prepareSource(input.claim)
    if (prepared.identity !== assessmentSourceIdentity(input.claim)) throw new Error('EMAIL_ASSESSMENT_SOURCE_SCOPE_MISMATCH')
    const run = async (db: Kysely<Database>) => {
      const generation = input.claim.sourceGeneration
      const source = prepared.source
      if (!source) return { status: 'source_unavailable' as const }
      const now = this.dependencies.now?.() ?? new Date()
      const authoritySettings = normalizeAuthorityDeliverySettings(source.authority_settings)
      const authoritySender = isAuthorityDeliverySender(source.from_email_norm, authoritySettings)
      const text = authoritySender ? (source.body_clean_text?.trim() || source.body_text?.trim()
        || (source.body_html ? emailTextTools.htmlToText(source.body_html) : '')) : ''
      const assessment = assessAuthorityDelivery({ sender: source.from_email_norm, settings: authoritySettings,
        text, language: source.owner_language ?? null, assessment: input.assessment, now })
      const value = assessment.status === 'complete' ? assessment.value : null
      const historicalAuthorityDelivery = input.authorityDeliveryBackfill === true && authoritySender
        && value?.due_at !== null && value?.due_at !== undefined && new Date(value.due_at).getTime() > now.getTime()
      await sql`
        INSERT INTO email_message_assessment
          (tenant_id,email_message_id,user_id,important,urgent,reason,needs_decision,decision_question,
           due_at,provider,model,source_hash,assessed_at,status)
        VALUES (${input.claim.tenantId}::uuid,${generation.sourceObjectId}::uuid,${source.user_id}::uuid,
          ${value?.important ?? null},${value?.urgent ?? null},${value?.reason ?? null},
          ${value?.needs_decision ?? null},${value?.decision_question ?? null},${value?.due_at ?? null}::timestamptz,
          ${assessment.provider},${assessment.model},${generation.sourceHash},${now},${assessment.status})
        ON CONFLICT (tenant_id,email_message_id,source_hash) DO UPDATE SET
          user_id=EXCLUDED.user_id,important=EXCLUDED.important,urgent=EXCLUDED.urgent,reason=EXCLUDED.reason,
          needs_decision=EXCLUDED.needs_decision,decision_question=EXCLUDED.decision_question,due_at=EXCLUDED.due_at,
          provider=EXCLUDED.provider,model=EXCLUDED.model,assessed_at=EXCLUDED.assessed_at,status=EXCLUDED.status
      `.execute(db)
      const gateAllowsInfo = source.gate_decision?.startsWith('keep_')
        || (source.direction === 'outbound' && source.gate_decision === null)
      if (authoritySender && source.direction === 'inbound' && !source.deleted && !source.no_ai_usage
        && gateAllowsInfo && source.account_status === 'active') {
        const fields = [
          { key: 'deadline.authority', label: 'Authority', text: source.from_name?.trim() || source.from_email_norm?.split('@')[1] || null, date: null, path: 'from' },
          { key: 'deadline.document_kind', label: 'Document kind', text: source.subject, date: null, path: 'subject' },
          { key: 'deadline.status', label: 'Deadline status', text: value?.due_at ? 'stated' : 'not_stated', date: null, path: 'body' },
          ...(value?.due_at ? [{ key: 'deadline.due_at', label: 'Deadline', text: null, date: value.due_at, path: 'body' }] : []),
        ]
        await sql`INSERT INTO public.prepared_object_field
          (tenant_id,object_ref_id,field_key,field_label,value_text,value_datetime,source_method,confidence,
            source_path,evidence_refs,updated_at)
          VALUES ${sql.join(fields.map(field => sql`(${input.claim.tenantId}::uuid,${generation.objectRefId}::uuid,
            ${field.key},${field.label},${field.text},${field.date}::timestamptz,'authority_delivery','high',
            ${field.path},${JSON.stringify([{ source_ref: `email_message:${generation.sourceObjectId}`, source_hash: generation.sourceHash }])}::jsonb,${now})`))}
          ON CONFLICT (tenant_id,object_ref_id,field_key,source_method) DO UPDATE SET
            value_text=EXCLUDED.value_text,value_datetime=EXCLUDED.value_datetime,
            source_path=EXCLUDED.source_path,evidence_refs=EXCLUDED.evidence_refs,updated_at=EXCLUDED.updated_at
        `.execute(db)
        if (!value?.due_at) await sql`DELETE FROM public.prepared_object_field
          WHERE tenant_id=${input.claim.tenantId}::uuid AND object_ref_id=${generation.objectRefId}::uuid
            AND field_key='deadline.due_at' AND source_method='authority_delivery'`.execute(db)
      }
      const paymentFact = parseEmailPaymentFact(input.payment?.fact)
      const payment = paymentFact.kind !== 'none' && !source.deleted && !source.no_ai_usage
        && gateAllowsInfo && source.account_status === 'active' ? paymentFact : null
      const paymentKey = payment ? emailPaymentKey(payment, generation.sourceObjectId) : null
      const paymentText = payment ? emailPaymentText(payment, input.payment?.language ?? null) : null
      let paymentResultId: string | null = null
      // Derive the narrower result owner from the fenced mailbox source, never from the model.
      const caller = getDatabaseTenantContext()
      const asOwner = <T>(work: () => Promise<T>) => {
        if (caller?.tenantId !== input.claim.tenantId && !caller?.isPlatformAdmin)
          throw new Error('EMAIL_PAYMENT_RESULT_SCOPE_REQUIRED')
        return runWithDatabaseTenantContext({ tenantId: input.claim.tenantId, userId: source.user_id,
          tenantRole: 'user', isPlatformAdmin: false }, work)
      }
      if (input.payment) {
        const fact = payment ?? parseEmailPaymentFact(undefined)
        await sql`INSERT INTO public.email_payment_fact
          (tenant_id,email_message_id,user_id,source_hash,kind,amount_minor,currency,due_at,counterparty,
            reference,payment_key,provider,model,assessed_at)
          VALUES (${input.claim.tenantId}::uuid,${generation.sourceObjectId}::uuid,${source.user_id}::uuid,
            ${generation.sourceHash},${fact.kind},${fact.amount_minor},${fact.currency},${fact.due_at}::date,
            ${fact.counterparty},${fact.reference},${paymentKey},${input.assessment.provider},${input.assessment.model},${now})
          ON CONFLICT (tenant_id,email_message_id,source_hash) DO UPDATE SET kind=EXCLUDED.kind,
            amount_minor=EXCLUDED.amount_minor,currency=EXCLUDED.currency,due_at=EXCLUDED.due_at,
            counterparty=EXCLUDED.counterparty,reference=EXCLUDED.reference,payment_key=EXCLUDED.payment_key,
            provider=EXCLUDED.provider,model=EXCLUDED.model,assessed_at=EXCLUDED.assessed_at,
            result_id=CASE WHEN email_payment_fact.payment_key=EXCLUDED.payment_key THEN email_payment_fact.result_id ELSE NULL END,
            info_notification_id=CASE WHEN email_payment_fact.payment_key=EXCLUDED.payment_key THEN email_payment_fact.info_notification_id ELSE NULL END
        `.execute(db)
      }
      if (payment && paymentKey && paymentText) {
        const quote = input.payment?.quote
        if (!quote?.trim()) throw new Error('EMAIL_PAYMENT_EVIDENCE_REQUIRED')
        const result = await asOwner(() => new BResultService(db).storeEnvelope({
          tenantId: input.claim.tenantId, userId: source.user_id, producerKind: 'mail_processing', resultKind: 'finding',
          sourceRef: `sara.info:payment:${paymentKey}`, sourceLabel: paymentText.sourceLabel,
          subjects: [{ type: 'email_message', ref: generation.sourceObjectId }],
          title: paymentText.title, originalSentence: paymentText.message,
          statements: [{ originalSentence: paymentText.message,
            evidence: [{ sourceRef: `email_message:${generation.sourceObjectId}`, quote }] }],
          lineage: { payment_key: paymentKey, payment_fact: payment, source_hash: generation.sourceHash },
          urgency: value?.urgent ? 'time_critical' : 'normal', needsDecision: value?.needs_decision ?? false,
          ...(value?.decision_question ? { decisionQuestion: value.decision_question } : {}),
          provenance: { actor: 'mail_processing', requested_by_user_id: source.user_id, operation_id: input.claim.preparedJobId },
        }))
        paymentResultId = result.id
        await sql`UPDATE public.email_payment_fact SET result_id=${result.id}::uuid
          WHERE tenant_id=${input.claim.tenantId}::uuid AND email_message_id=${generation.sourceObjectId}::uuid
            AND source_hash=${generation.sourceHash}`.execute(db)
        if (result.created || result.revised) await sql`UPDATE public.lagebild_section
          SET stale_since=coalesce(stale_since,now()),dirty_version=dirty_version+1
          WHERE tenant_id=${input.claim.tenantId}::uuid AND user_id=${source.user_id}::uuid AND section='today'`.execute(db)
      }
      const receivedAt = source.received_at ? new Date(source.received_at) : null
      const receivedTime = receivedAt?.getTime() ?? NaN
      const historicalMailDate = input.claim.tenantId === SARA_OWNER_TENANT_ID && source.direction === 'inbound'
        && receivedTime >= mailInfoOutageStartedAt && receivedTime < mailInfoDiscoveryFixedAt ? receivedAt : null
      const recentEnoughForInfo = historicalMailDate !== null || receivedTime >= now.getTime() - 24 * 60 * 60 * 1000
      const shouldInform = source.direction === 'inbound'
        ? value?.important && (authoritySender || value.urgent)
        : source.direction === 'outbound' && value?.needs_decision
      // Outbound has no inbound qualification. Preserve explicit deny verdicts in either
      // direction, while allowing its normal absent verdict for a concrete owner decision.
      if ((!payment && (!value || !shouldInform)) || source.deleted
        || source.no_ai_usage || !gateAllowsInfo || source.account_status !== 'active'
        || !Number.isFinite(receivedTime)
        || (!historicalAuthorityDelivery && (!recentEnoughForInfo
          || source.first_sync_mode !== 'delta' || source.first_sync_trigger === 'initial_connect'))
        || source.notify_preference === 'never') {
        return { status: assessment.status, notificationId: null }
      }
      const notifier = this.dependencies.notify ?? new NotificationService(db)
      const notifyInfo = () => notifier.notifySaraInfo({
        tenantId: input.claim.tenantId, userId: source.user_id,
        title: paymentText?.title ?? source.subject ?? 'E-Mail',
        message: paymentText?.message ?? plainMailInfoText({ fromName: source.from_name, fromAddress: source.from_email_norm,
          receivedAt: source.received_at, subject: source.subject, reason: value?.reason ?? null, dueAt: value?.due_at,
          authorityDelivery: authoritySender, language: source.owner_language }),
        sourceKey: paymentKey ? `sara.info:payment:${paymentKey}` : `sara.info:email_message:${generation.sourceObjectId}`,
        sourceLabel: paymentText?.sourceLabel ?? (authoritySender
          ? authorityCopy[source.owner_language?.toLowerCase().startsWith('de') ? 'de' : 'en'].source : 'Mail-Verarbeitung'),
        ...(paymentResultId ? { bResultId: paymentResultId } : {}),
        entityType: 'email_message', entityId: generation.sourceObjectId,
        href: `/emails?message=${generation.sourceObjectId}&timeframe=all`,
        urgency: value?.urgent ? 'time_critical' : 'normal', needsDecision: value?.needs_decision ?? false,
        ...(value?.decision_question ? { decisionQuestion: value.decision_question } : {}),
        ...(historicalMailDate ? { historicalMailDate } : {}),
        provenance: { actor: 'mail_processing', requested_by_user_id: source.user_id,
          operation_id: input.claim.preparedJobId },
      })
      const receipt = payment ? await asOwner(notifyInfo) : await notifyInfo()
      if (receipt.id) await sql`
        UPDATE email_message_assessment SET info_notification_id=${receipt.id}::uuid
        WHERE tenant_id=${input.claim.tenantId}::uuid AND email_message_id=${generation.sourceObjectId}::uuid
          AND source_hash=${generation.sourceHash}
      `.execute(db)
      if (receipt.id && paymentKey) await sql`UPDATE public.email_payment_fact
        SET info_notification_id=${receipt.id}::uuid WHERE tenant_id=${input.claim.tenantId}::uuid
          AND email_message_id=${generation.sourceObjectId}::uuid AND source_hash=${generation.sourceHash}`.execute(db)
      return { status: assessment.status, notificationId: receipt.id, created: receipt.created }
    }
    const result = this.db.isTransaction ? await run(this.db) : await this.db.transaction().execute(run)
    if (result.status === 'complete' && prepared.source?.direction === 'inbound'
      && prepared.source.mail_routine_settings?.enabled === true) {
      const dispatch = async () => {
        // The enclosing materialization transaction is owned by the production factory.
        const { getDatabase } = await import('../../config/database')
        await enqueueSavedMailRoutine(this.db.isTransaction ? getDatabase() : this.db, {
          tenantId: input.claim.tenantId, messageId: input.claim.sourceGeneration.sourceObjectId,
        })
      }
      if (this.db.isTransaction) {
        if (!this.dependencies.afterCommit) throw new Error('MAIL_ROUTINE_AFTER_COMMIT_REQUIRED')
        this.dependencies.afterCommit(dispatch)
      } else await dispatch()
    }
    return result
  }
}
