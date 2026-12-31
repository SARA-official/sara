import { createHash } from 'node:crypto'
import { sql, type Generated, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../config/database'
import { isEmailMessageCorrespondence, effectiveEmailMessageKind } from './MailIdentityService'
import { OperationError } from '../utils/errors'

export interface EmailReplyJudgmentTable {
  id: Generated<string>
  tenant_id: string
  user_id: string
  email_id: string
  source_hash: string
  state: 'required' | 'resolved' | 'unassessed'
  reason: 'thanks' | 'absence' | 'bulk' | null
  source: 'model' | 'provider_header'
  evidence: unknown
  created_at: Generated<Date>
  revoked_at: Date | null
  revoked_by_user_id: string | null
}
type JudgmentDatabase = Database & { email_reply_judgment: EmailReplyJudgmentTable }
interface JudgmentMessage {
  id: string
  tenant_id: string
  user_id: string
  subject: string | null
  body_clean_text: string | null
  body_text: string | null
  raw_headers: unknown
  flags: Record<string, any> | null
  raw: unknown
  source_provider: string
  folder_role?: string | null
  provider_state?: string | null
  direction: string | null
  message_kind?: string | null
  deleted_at?: unknown
  superseded_by_message_id?: unknown
}

/** Same content-only fingerprint as the SQL evidence reader; flags never invalidate themselves. */
export function emailReplyJudgmentSourceHash(message: Pick<JudgmentMessage, 'subject' | 'body_clean_text' | 'body_text'>): string {
  return createHash('md5').update(`${message.body_clean_text || message.body_text || ''}\n${message.subject ?? ''}`).digest('hex')
}

/** SQL equivalent of the content-only fingerprint; callers never need to fetch bodies. */
export function emailReplyJudgmentSourceHashSql(alias: string) {
  return sql<string>`md5(COALESCE(NULLIF(${sql.ref(`${alias}.body_clean_text`)},''),${sql.ref(`${alias}.body_text`)},'') || chr(10) || COALESCE(${sql.ref(`${alias}.subject`)},''))`
}

function headers(raw: unknown): Map<string, string> {
  const entries: Array<[string, string]> = []
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item && typeof item === 'object' && typeof item.name === 'string' && typeof item.value === 'string')
        entries.push([item.name.toLowerCase(), item.value.trim()])
    }
  } else if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) {
      if (typeof value === 'string') entries.push([key.toLowerCase(), value.trim()])
      else if (Array.isArray(value) && value.every(item => typeof item === 'string'))
        entries.push([key.toLowerCase(), value.join(', ').trim()])
    }
  }
  return new Map(entries)
}

export class EmailReplyJudgmentService {
  private readonly db: Kysely<JudgmentDatabase>
  constructor(db: Kysely<Database> = getDatabase()) {
    this.db = db as Kysely<JudgmentDatabase>
  }

  /** Reuses the message already read by enrichment; never reads the mail a second time. */
  async recordObserved(input: { message: JudgmentMessage; modelOutput?: Record<string, unknown> | null; model?: string | null }) {
    const message = input.message
    if (!isEmailMessageCorrespondence(message) || effectiveEmailMessageKind(message) !== 'received') return null
    const h = headers(message.raw_headers)
    let state: EmailReplyJudgmentTable['state'] = 'unassessed'
    let reason: EmailReplyJudgmentTable['reason'] = null
    let source: EmailReplyJudgmentTable['source'] = 'model'
    let evidence: Record<string, unknown>
    // Exact provider headers are evidence; mail words and subjects never classify courtesy.
    const autoSubmitted = h.get('auto-submitted')?.toLowerCase()
    if (h.get('list-unsubscribe') || h.get('list-id')) {
      state = 'resolved'
      reason = 'bulk'
      source = 'provider_header'
      evidence = { list_unsubscribe: h.has('list-unsubscribe'), list_id: h.get('list-id') ?? null,
        auto_submitted: autoSubmitted ?? null, content_hash: emailReplyJudgmentSourceHash(message), raw_headers: message.raw_headers ?? null }
    } else if (autoSubmitted === 'auto-replied' || autoSubmitted === 'auto-generated') {
      state = 'resolved'
      reason = autoSubmitted === 'auto-replied' ? 'absence' : 'bulk'
      source = 'provider_header'
      evidence = { auto_submitted: autoSubmitted, content_hash: emailReplyJudgmentSourceHash(message),
        raw_headers: message.raw_headers ?? null }
    } else {
      const candidate = input.modelOutput?.reply_obligation
      if (!candidate || typeof candidate !== 'object') return null
      const decision = candidate as Record<string, unknown>
      if (!['required', 'resolved', 'unassessed'].includes(String(decision.state))) return null
      const confident = typeof decision.confidence === 'number' && decision.confidence >= 0.8 && decision.confidence <= 1
      if (confident && decision.state === 'required') state = 'required'
      if (confident && decision.state === 'resolved' && ['thanks', 'absence', 'bulk'].includes(String(decision.reason))) {
        state = 'resolved'
        reason = decision.reason as NonNullable<EmailReplyJudgmentTable['reason']>
      }
      evidence = { model: input.model ?? null, confidence: decision.confidence ?? null,
        rationale: typeof decision.rationale === 'string' ? decision.rationale : null }
    }
    return this.db.insertInto('email_reply_judgment').values({
      tenant_id: message.tenant_id, user_id: message.user_id, email_id: message.id,
      source_hash: source === 'provider_header'
        ? emailReplyJudgmentSourceHash(message) + ':' + createHash('md5').update(JSON.stringify(message.raw_headers ?? null)).digest('hex')
        : emailReplyJudgmentSourceHash(message), state, reason, source,
      evidence: sql`CAST(${JSON.stringify(evidence)} AS jsonb)`, revoked_at: null, revoked_by_user_id: null,
    }).onConflict(oc => oc.columns(['tenant_id', 'email_id', 'source_hash', 'source']).doNothing())
      .returningAll().executeTakeFirst()
  }

  async latest(input: { tenantId: string; userId: string; emailId: string }) {
    const { findAuthorizedJudgmentMessage } = await import('../db/repositories/emailMessage')
    const message = await findAuthorizedJudgmentMessage({ ...input, trx: this.db })
    if (!message) throw new OperationError('Die Mail ist nicht verfügbar.', 'NOT_FOUND', 404)
    const row = await this.db.selectFrom('email_reply_judgment as judgment')
      .innerJoin('email_message as message', 'message.id', 'judgment.email_id')
      .selectAll('judgment').where('judgment.tenant_id', '=', input.tenantId)
      .where('judgment.user_id', '=', input.userId).where('judgment.email_id', '=', input.emailId)
      .where(sql<boolean>`((judgment.source='model' AND judgment.source_hash = ${emailReplyJudgmentSourceHashSql('message')}) OR (judgment.source='provider_header' AND judgment.evidence->>'content_hash'=${emailReplyJudgmentSourceHashSql('message')} AND judgment.evidence->'raw_headers' IS NOT DISTINCT FROM COALESCE(message.raw_headers,'null'::jsonb)))`)
      .orderBy('judgment.created_at', 'desc').orderBy('judgment.id', 'desc').limit(1).executeTakeFirst()
    return row ?? null
  }

  async revoke(input: { tenantId: string; userId: string; emailId: string; judgmentId: string }) {
    const { findAuthorizedJudgmentMessage } = await import('../db/repositories/emailMessage')
    const message = await findAuthorizedJudgmentMessage({ ...input, trx: this.db })
    if (!message) throw new OperationError('Die Mail ist nicht verfügbar.', 'NOT_FOUND', 404)
    const row = await this.db.updateTable('email_reply_judgment')
      .set({ revoked_at: sql`COALESCE(revoked_at, now())`, revoked_by_user_id: input.userId })
      .where('tenant_id', '=', input.tenantId).where('user_id', '=', input.userId)
      .where('email_id', '=', input.emailId).where('id', '=', input.judgmentId)
      .returningAll().executeTakeFirst()
    if (!row) throw new OperationError('Das Urteil ist nicht verfügbar.', 'NOT_FOUND', 404)
    return row
  }
}
