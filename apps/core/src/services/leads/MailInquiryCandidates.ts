import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { emailIndexSources, type EmailIndexScope, type EmailIndexSource } from '../email-index/EmailIndexSource'
import { emailMessageCorrespondencePredicate, emailMessageDirectionSql } from '../MailIdentityService'
import { mailboxProcessingSourcePredicate } from '../MailboxReadAccess'

export type MailInquiryExclusionReason = 'message_unavailable' | 'not_inbound' | 'missing_received_at'
  | 'no_verdict' | 'not_customer_inquiry' | 'not_owner_gets_paid' | 'below_confidence'
  | 'older_than_90_days' | 'future_received_at' | 'thread_unavailable' | 'already_replied'
  | 'spam_or_quarantine' | 'source_unavailable_or_policy' | 'source_changed' | 'own_sender' | 'sender_unavailable'

export interface MailInquiryCandidate {
  emailMessageId: string
  sourceRef: string
  sourceHash: string
  sourceAccountId: string
  threadId: string
  receivedAt: string
  sender: string
  senderName: string | null
  subject: string | null
  inquiryConfidence: number | null
  classificationReason: string | null
  classificationUpdatedAt: string
  classificationModel: string | null
}

export interface MailInquiryCandidateReport {
  asOf: string
  windowStartedAt: string
  examined: number
  candidates: MailInquiryCandidate[]
  excluded: Array<{ emailMessageId: string; reason: MailInquiryExclusionReason }>
}

export interface IndexedMailInquiry {
  id: string
  message_id: string | null
  source_hash: string | null
  admission: string | null
  source_account_id: string | null
  thread_id: string | null
  received_at: Date | string | null
  direction: string | null
  replied: boolean
  spam_or_quarantine: boolean
  kind: string | null
  deal_direction: string | null
  inquiry_confidence: number | null
  relay_sender: string | null
  relay_name: string | null
  classification_reason: string | null
  classification_updated_at: Date | string | null
  classification_model: string | null
}

const DAY_MS = 24 * 60 * 60 * 1000
// Query batching only: every index row is examined, with no semantic result cap.
const SOURCE_BATCH_SIZE = 100
const instant = (value: Date | string): Date => value instanceof Date ? value : new Date(value)

/** Metadata only. Keep rejected inquiries visible in the admission report. */
export function indexedMailInquiryQuery(scope: EmailIndexScope, asOf: Date, options: {ids?: readonly string[]} = {}) {
  return sql<IndexedMailInquiry>`/* lead_intake_indexed_inquiries_v1 */
    SELECT m.id AS id,m.id AS message_id,c.source_hash,c.admission,m.source_account_id,m.thread_id,
      m.received_at,${emailMessageDirectionSql('m')} AS direction,
      c.kind,c.deal_direction,c.inquiry_confidence,c.relay_sender,c.relay_name,
      c.reason AS classification_reason,c.updated_at::text AS classification_updated_at,
      c.model AS classification_model,
      COALESCE(qualification.gate_decision IN ('drop','quarantine')
        OR lower(m.flags->'triage_step_a'->>'route')='spam',false) AS spam_or_quarantine,
      EXISTS (SELECT 1 FROM public.email_message sent
        WHERE sent.tenant_id=m.tenant_id AND sent.user_id=m.user_id
          AND m.thread_id IS NOT NULL AND sent.thread_id=m.thread_id
          AND sent.sent_at>m.received_at AND sent.sent_at<=${asOf} AND ${emailMessageCorrespondencePredicate('sent')}
          AND ${emailMessageDirectionSql('sent')}='outbound'
          AND ${mailboxProcessingSourcePredicate({tenantId:'sent.tenant_id',ownerUserId:'sent.user_id',sourceAccountId:'sent.source_account_id'}, scope.userId, false)}) AS replied
    FROM public.email_message m
    LEFT JOIN public.email_index_classification c ON c.tenant_id=m.tenant_id AND c.email_message_id=m.id AND c.user_id=m.user_id
    LEFT JOIN LATERAL (SELECT q.gate_decision FROM public.email_qualification q
      WHERE q.tenant_id=m.tenant_id AND q.email_id=m.id
      ORDER BY q.processed_at DESC,q.id DESC LIMIT 1) qualification ON true
    WHERE m.tenant_id=${scope.tenantId}::uuid AND m.user_id=${scope.userId}::uuid
      AND m.deleted_at IS NULL AND ${emailMessageCorrespondencePredicate('m')}
      AND ${mailboxProcessingSourcePredicate({tenantId:'m.tenant_id',ownerUserId:'m.user_id',sourceAccountId:'m.source_account_id'}, scope.userId, false)}
      AND (c.kind='customer_inquiry' OR c.admission IS NULL)
      ${options.ids ? options.ids.length ? sql`AND m.id IN (${sql.join(options.ids.map(id=>sql`${id}::uuid`))})`
        : sql`AND false` : sql``}
    ORDER BY m.received_at,m.id`
}

/** Pure admission over the current, authoritative source read; never expose its body_head. */
export function selectMailInquiryCandidates(rows: readonly IndexedMailInquiry[], sources: ReadonlyMap<string, EmailIndexSource>,
  asOf: Date): MailInquiryCandidateReport {
  const windowStart = new Date(asOf.getTime() - 90 * DAY_MS)
  const report: MailInquiryCandidateReport = {asOf:asOf.toISOString(),windowStartedAt:windowStart.toISOString(),
    examined:rows.length,candidates:[],excluded:[]}
  for (const row of rows) {
    const source = sources.get(row.id)
    const receivedAt = row.received_at === null ? null : instant(row.received_at)
    let reason: MailInquiryExclusionReason | null = null
    if (row.admission === null) reason = 'no_verdict'
    else if (row.kind !== 'customer_inquiry') reason = 'not_customer_inquiry'
    else if (row.deal_direction !== 'owner_gets_paid') reason = 'not_owner_gets_paid'
    else if (row.inquiry_confidence === null || !(row.inquiry_confidence >= 0.5)) reason = 'below_confidence'
    else if (!row.message_id) reason = 'message_unavailable'
    else if (row.direction !== 'inbound') reason = 'not_inbound'
    else if (!receivedAt || !Number.isFinite(receivedAt.getTime())) reason = 'missing_received_at'
    else if (receivedAt < windowStart) reason = 'older_than_90_days'
    else if (receivedAt > asOf) reason = 'future_received_at'
    else if (!row.thread_id) reason = 'thread_unavailable'
    else if (row.spam_or_quarantine) reason = 'spam_or_quarantine'
    else if (row.replied) reason = 'already_replied'
    else if (!source || !row.source_account_id) reason = 'source_unavailable_or_policy'
    else if (!row.source_hash || !row.classification_updated_at || source.source_hash !== row.source_hash) reason = 'source_changed'
    else if (source.sender_kind === 'own_address') reason = 'own_sender'
    else if (!source.sender?.trim()) reason = 'sender_unavailable'
    if (reason) { report.excluded.push({emailMessageId:row.id,reason}); continue }
    report.candidates.push({emailMessageId:row.id,sourceRef:`email_message:${row.id}`,sourceHash:row.source_hash!,
      sourceAccountId:row.source_account_id!,threadId:row.thread_id!,receivedAt:receivedAt!.toISOString(),
      sender:row.relay_sender ?? source!.sender!,
      senderName:row.relay_sender === null ? source!.sender_name : row.relay_name,
      subject:source!.subject,
      inquiryConfidence:row.inquiry_confidence,classificationReason:row.classification_reason,
      classificationUpdatedAt:typeof row.classification_updated_at==='string'?row.classification_updated_at:row.classification_updated_at!.toISOString(),classificationModel:row.classification_model})
  }
  return report
}

/** Read-only DRY-RUN and intake share this exact selection. A repeatable snapshot keeps index,
 * source hashes and later-Sent existence consistent. Every withheld id has a reason. */
export async function listMailInquiryCandidates(db: Kysely<Database>,
  input: EmailIndexScope & { asOf?: Date }): Promise<MailInquiryCandidateReport> {
  return queryMailInquiryCandidates(db,input)
}

/** Read only the supplied scan IDs, keeping the same current index and source checks. */
export async function listMailInquiryCandidatesForMessages(
  db: Kysely<Database>,
  input: EmailIndexScope & { asOf?: Date; emailMessageIds: readonly string[] },
): Promise<MailInquiryCandidateReport> {
  return queryMailInquiryCandidates(db, input, input.emailMessageIds)
}

/** Exact effect-bound recheck. The index predicate is narrowed before any correlated source
 * work, and the source reader receives only this id. Never scans the owner's other inquiries. */
export async function readMailInquiryCandidate(db: Kysely<Database>,
  input: EmailIndexScope & {emailMessageId:string;asOf?:Date}): Promise<MailInquiryCandidate | null> {
  const report = await queryMailInquiryCandidates(db,input,[input.emailMessageId])
  return report.candidates[0] ?? null
}

async function queryMailInquiryCandidates(db: Kysely<Database>,
  input: EmailIndexScope & {asOf?:Date}, ids?: readonly string[]): Promise<MailInquiryCandidateReport> {
  const asOf = input.asOf ?? new Date()
  if (!Number.isFinite(asOf.getTime())) throw new Error('LEAD_INTAKE_AS_OF_INVALID')
  const readSnapshot = async (trx: Kysely<Database>): Promise<MailInquiryCandidateReport> => {
    const rows = (await indexedMailInquiryQuery(input,asOf,{ids}).execute(trx)).rows
    const sources = new Map<string, EmailIndexSource>()
    const windowStart = asOf.getTime() - 90 * DAY_MS
    const sourceIds = rows.filter(row => row.admission !== null && row.message_id && row.direction === 'inbound' && row.received_at
      && instant(row.received_at).getTime() >= windowStart && instant(row.received_at).getTime() <= asOf.getTime()
      && row.thread_id && !row.replied && !row.spam_or_quarantine).map(row => row.id)
    for (let offset = 0; offset < sourceIds.length; offset += SOURCE_BATCH_SIZE) {
      const batch = sourceIds.slice(offset, offset + SOURCE_BATCH_SIZE)
      // Exact existing source predicate: own active mailbox, correspondence, current content
      // hash, privacy/NoAI/deletion and sender policy. No weaker parallel source gate.
      const fresh = await emailIndexSources(input,new Date(asOf.getTime()+1),
        {ids:batch,limit:batch.length,pendingOnly:false}).execute(trx)
      for (const source of fresh.rows) sources.set(source.id,source)
    }
    return selectMailInquiryCandidates(rows,sources,asOf)
  }
  // A final source recheck may already be inside the normal product write transaction.
  // Reuse that transaction; never open a nested transaction or change its access mode.
  if (db.isTransaction) return readSnapshot(db)
  return db.transaction().setIsolationLevel('repeatable read').execute(async trx => {
    await sql`SET TRANSACTION READ ONLY`.execute(trx)
    return readSnapshot(trx)
  })
}
