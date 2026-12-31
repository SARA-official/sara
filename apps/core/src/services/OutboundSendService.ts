import { buildRfc822, quoteHeader, ownReplyHtml, escapeHtml, type Address, type BuildRfc822Input, type QuotedOriginal } from './mail/mime/buildRfc822'
import { syncOutboundSendNotification } from './outbound/delivery/OutboundSendNotification'
import { renderForwardBody } from './outbound/drafts/messageForward'
import { normalizeOutgoingEmailBody, sanitizeEmailHtml, textToEmailHtml } from './outbound/emailHtml'
import { google } from 'googleapis'
import { Client, RetryHandlerOptions } from '@microsoft/microsoft-graph-client'
import { createHash, randomUUID } from 'crypto'
import { sql, type Transaction } from 'kysely'
import { simpleParser } from 'mailparser'
import type { OutboundDeliveryErrorCode, OutboundDraftContent } from '@sara/contracts'
import { getDatabase, type Database } from '../config/database'
import { getSupabaseServiceClient } from '../lib/auth'
import { internalToolBrokerResultExclusionPredicate } from '../toolbroker/ToolBrokerPersistenceBudget'
import { IntegrationAccountRecord, integrationAccountService } from './IntegrationAccountService'
import {
  classifyProviderError,
  DeliveryPreflightError,
  ProviderDispatchError,
} from './outbound/delivery/providerErrors'
import { getOutboundDeliverySchema } from './outbound/schema/outboundDeliverySchema'
import { evaluateOutboundGateForSender } from './outbound/delivery/OutboundHardGateSettingService'
import { outboundMailHardOff, OutboundGateBlockedError } from './outbound/delivery/OutboundHardGate'
import {
  OUTBOUND_MAX_TOTAL_ATTEMPTS,
  resolveOutboundRetryPolicy,
  type OutboundRetryPolicy,
} from './outbound/delivery/retryPolicy'

export {
  DEFAULT_OUTBOUND_RETRY_DELAYS_MINUTES,
  OUTBOUND_MAX_TOTAL_ATTEMPTS,
  resolveOutboundRetryPolicy,
  type OutboundRetryPolicy,
} from './outbound/delivery/retryPolicy'

/** The provider may have accepted the message. Never retried without a human decision. */
export class DeliveryUnknownError extends Error {
  constructor(
    cause: unknown,
    readonly code: OutboundDeliveryErrorCode = 'PROVIDER_OUTCOME_UNKNOWN',
    readonly httpStatus: number | null = null
  ) {
    super('Provider delivery outcome is unknown', { cause })
    this.name = 'DeliveryUnknownError'
  }
}

/** A human command on a send that Core refuses, with the HTTP status the route answers. */
export class OutboundSendCommandError extends Error {
  constructor(
    readonly code: string,
    readonly statusCode: number,
    message: string,
    readonly details: Record<string, unknown> = {}
  ) {
    super(message)
    this.name = 'OutboundSendCommandError'
  }
}

const FAILURE_MESSAGES: Record<OutboundDeliveryErrorCode, string> = {
  OUTBOUND_BLOCKED: 'Outgoing mail is blocked by the outbound setting',
  PREFLIGHT_FAILED: 'Delivery preparation failed',
  SENDER_REAUTH_REQUIRED: 'The sender account must be reconnected',
  SENDER_NOT_PERMITTED: 'The sender account may not send this message',
  ATTACHMENT_UNAVAILABLE: 'An attachment is no longer available',
  REPLY_TARGET_UNAVAILABLE: 'The message this replies to is no longer available',
  TRANSPORT_UNAVAILABLE: 'No mail transport is configured for this sender',
  PROVIDER_RATE_LIMITED: 'The mail provider asked to wait before sending more',
  PROVIDER_INVALID_RECIPIENT: 'The mail provider rejected a recipient address',
  PROVIDER_REJECTED: 'The mail provider rejected the message',
  PROVIDER_SERVER_ERROR: 'The mail provider failed while sending; delivery requires reconciliation',
  PROVIDER_OUTCOME_UNKNOWN: 'Delivery outcome requires reconciliation',
  LEASE_EXPIRED: 'Delivery outcome requires reconciliation',
  RECONCILED_NOT_SENT: 'Confirmed as not sent',
  MANUAL_RETRY_AFTER_UNKNOWN: 'Sent again after an uncertain delivery, on explicit request',
}

function normalizeAddress(input: any): Address {
  const email = String(input?.email || '')
    .trim()
    .toLowerCase()
  if (!/^[^\s@<>\r\n]+@[^\s@<>\r\n]+\.[^\s@<>\r\n]+$/.test(email)) {
    throw new Error('Valid address email is required')
  }
  return {
    name: input?.name ? String(input.name) : null,
    email,
  }
}

function normalizeAddressArray(input: any): Address[] {
  if (!Array.isArray(input)) return []
  return input.map(normalizeAddress)
}

function toBase64Url(value: string): string {
  return Buffer.from(value, 'utf-8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '')
}

/** True when two subjects differ only by reply/forward prefixes ("RE:", "AW:", ...) or case. */
function sameReplySubject(left: unknown, right: unknown): boolean {
  const core = (value: unknown) =>
    String(value ?? '')
      .replace(/^(\s*(re|aw|antw|wg|fw|fwd|sv|vs)\s*:\s*)+/i, '')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase()
  return core(left) === core(right)
}

function quoteAttribution(date: Date | null, sender: Address | null): string {
  const when = date
    ? new Intl.DateTimeFormat('de-AT', {
        weekday: 'short',
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        timeZone: 'Europe/Vienna',
      }).format(date)
    : null
  const who = sender
    ? sender.name
      ? `${quoteHeader(sender.name)} <${sender.email}>`
      : `<${sender.email}>`
    : null
  const verb = when ? `Am ${when} schrieb` : 'Es schrieb'
  return who ? `${verb} ${who}:` : `${verb}:`
}

/** `<id@host>` form for In-Reply-To/References; null for anything that cannot be a Message-ID. */
function messageIdToken(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const trimmed = quoteHeader(value)
  if (!trimmed || /[\s<>]/.test(trimmed.replace(/^<|>$/g, ''))) return null
  return trimmed.startsWith('<') ? trimmed : `<${trimmed}>`
}

export function outboundAttemptKey(row: {
  tenant_id: string
  user_id: string
  request_id?: string | null
  provider: string
  from_addr: Address
  to_addrs: Address[]
  cc_addrs?: Address[]
  bcc_addrs?: Address[]
  subject: string
  body_text?: string | null
  body_html?: string | null
  attachments?: Array<{ asset_id: string; version?: number; filename?: string }>
}): string {
  if (!row.request_id) throw new Error('Caller request ID is required for provider delivery')
  const recipients = (addresses: Address[] = []) =>
    normalizeAddressArray(addresses)
      .map(({ email, name }) => ({ email, name: name || null }))
      .sort((a, b) => a.email.localeCompare(b.email) || (a.name || '').localeCompare(b.name || ''))
  const intent = {
    tenant_id: row.tenant_id,
    caller_id: row.user_id,
    request_id: row.request_id,
    provider: row.provider,
    from: normalizeAddress(row.from_addr),
    to: recipients(row.to_addrs),
    cc: recipients(row.cc_addrs),
    bcc: recipients(row.bcc_addrs),
    subject: row.subject,
    body_text: row.body_text || null,
    body_html: row.body_html || null,
    attachments: (row.attachments || []).map((attachment) => ({
      asset_id: attachment.asset_id,
      version: attachment.version || null,
      filename: attachment.filename || null,
    })),
  }
  return createHash('sha256').update(JSON.stringify(intent)).digest('hex')
}

interface ClaimedSend {
  initiated_by?: 'human_click' | 'ai_or_system' | null
  approval_hash?: string | null
  id: string
  tenant_id: string
  user_id: string
  request_id: string
  retry_count: number
  attempt_id: string
  lease_owner: string
  lease_until: Date
  provider: string
  from_addr: Address
  to_addrs: Address[]
  cc_addrs: Address[]
  bcc_addrs: Address[]
  subject: string
  body_text: string | null
  body_html: string | null
  attachments: Array<{ asset_id: string; version?: number; filename?: string }>
  source_account_id: string
  reply_message_id?: string | null
  forward_message_id?: string | null
  thread_id?: string | null
  draft_id?: string | null
  draft_version?: number | null
}

export type MailboxDraftProvider = 'google' | 'microsoft'

export interface CreateMailboxDraftInput {
  tenantId: string
  userId: string
  requestId: string
  account: { id: string; provider: MailboxDraftProvider }
  draft: OutboundDraftContent
}

export interface MailboxDraftProviderReference {
  provider: MailboxDraftProvider
  id: string
  /** Exact provider version of the SARA-created copy; a later edit must be preserved. */
  provider_version?: string
  provider_etag?: string
}

export interface DeleteMailboxDraftInput {
  tenantId: string
  userId: string
  draft: Pick<MailboxDraftProviderReference, 'provider' | 'id'> & {
    account_id: string
    account_email: string
  }
}

interface ProviderResult {
  provider_reference: string | null
  /** RFC Message-ID, deliberately separate from the provider's API object id. */
  message_id_header: string | null
  provider_result: {
    accepted: true
    provider: 'google' | 'microsoft'
    message_id_evidence?: 'mime' | 'sent_item_header' | 'pending'
    message_id_header?: string | null
    mailbox_draft_cleanup?: { state: string; provider_draft_id?: string }
    warnings?: string[]
  }
}

interface ReplyContext {
  inReplyTo: string | null
  references: string[]
  providerThreadId: string | null
  providerMessageId: string | null
  sourceProvider: string | null
}

export interface FailureDecision {
  status: 'failed' | 'delivery_unknown' | 'blocked'
  retryEligible: boolean
  nextRetryAt: Date | null
  attemptOutcome: 'not_accepted' | 'delivery_unknown'
  lastError: {
    code: OutboundDeliveryErrorCode
    message: string
    retry_after_seconds: number | null
    http_status: number | null
    /** The same frozen message can succeed later; a human may re-queue it once the policy ends. */
    retryable: boolean
    reason_code?: string
    offending?: string[]
  }
  /** Stop claiming more sends for this sender in the current drain pass. */
  stopActor: 'rate_limited' | 'reauth_required' | null
}

/**
 * Maps one failed attempt to its persisted state. Only an answer in which the provider did not
 * take the message (or a failure before any provider contact) may become retry-eligible; an
 * answer that may hide an acceptance becomes `delivery_unknown` and is never retried here.
 */
export function decideDeliveryFailure(
  error: unknown,
  row: Pick<ClaimedSend, 'retry_count'>,
  retryPolicy: OutboundRetryPolicy,
  now: number = Date.now()
): FailureDecision {
  if (error instanceof OutboundGateBlockedError) {
    return {
      status: 'blocked', retryEligible: false, nextRetryAt: null, attemptOutcome: 'not_accepted',
      lastError: { code: 'OUTBOUND_BLOCKED', message: error.message,
        reason_code: error.decision.reason_code, offending: error.decision.offending,
        retry_after_seconds: null, http_status: null, retryable: false },
      stopActor: null,
    }
  }
  const policyDelayMs = (retryPolicy.delaysMinutes[row.retry_count - 1] ?? 0) * 60_000
  const underPolicy = row.retry_count < retryPolicy.maxAttempts
  const failed = (
    code: OutboundDeliveryErrorCode,
    retryable: boolean,
    retryAfterSeconds: number | null = null,
    httpStatus: number | null = null
  ): FailureDecision => {
    const retryEligible = retryable && underPolicy
    const delayMs = Math.max(policyDelayMs, (retryAfterSeconds ?? 0) * 1000)
    return {
      status: 'failed',
      retryEligible,
      nextRetryAt: retryEligible ? new Date(now + delayMs) : null,
      attemptOutcome: 'not_accepted',
      lastError: {
        code,
        message: FAILURE_MESSAGES[code],
        retry_after_seconds: retryAfterSeconds,
        http_status: httpStatus,
        retryable,
      },
      stopActor:
        code === 'PROVIDER_RATE_LIMITED'
          ? 'rate_limited'
          : code === 'SENDER_REAUTH_REQUIRED'
            ? 'reauth_required'
            : null,
    }
  }
  if (error instanceof DeliveryUnknownError) {
    return {
      status: 'delivery_unknown',
      retryEligible: false,
      nextRetryAt: null,
      attemptOutcome: 'delivery_unknown',
      lastError: {
        code: error.code,
        message: FAILURE_MESSAGES[error.code] ?? FAILURE_MESSAGES.PROVIDER_OUTCOME_UNKNOWN,
        retry_after_seconds: null,
        http_status: error.httpStatus,
        retryable: false,
      },
      stopActor: null,
    }
  }
  if (error instanceof ProviderDispatchError) {
    return failed(
      error.outcome.code,
      error.outcome.retryable,
      error.outcome.retryAfterSeconds,
      error.outcome.httpStatus
    )
  }
  if (error instanceof DeliveryPreflightError) return failed(error.code, error.retryable)
  // Unclassified failure before provider contact (e.g. storage download): bounded retry.
  return failed('PREFLIGHT_FAILED', true)
}

function toDispatchError(provider: 'google' | 'microsoft', error: unknown): Error {
  const outcome = classifyProviderError(provider, error)
  if (outcome.mayHaveBeenAccepted) {
    return new DeliveryUnknownError(error, outcome.code, outcome.httpStatus)
  }
  return new ProviderDispatchError(outcome, error)
}

const REAUTH_TOKEN_FAILURE =
  /invalid_grant|reconnect|no oauth secret|refresh token|revoked|unauthorized|client config is missing/i

export class OutboundSendService {
  private db = getDatabase()

  async list(tenantId: string, userId: string, limit: number = 100): Promise<any[]> {
    return this.db
      .selectFrom('outbound_send')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('user_id', '=', userId)
      .orderBy('created_at', 'desc')
      .limit(Math.max(1, Math.min(limit, 200)))
      .execute()
  }

  async processQueued(input: {
    tenant_id?: string
    user_id?: string
    limit?: number
    maxAttempts?: number
    retryDelaysMinutes?: number[]
  }): Promise<{
    processed: number
    failed: number
    stopped_reason?: 'rate_limited' | 'reauth_required'
  }> {
    const limit = Math.max(1, Math.min(input.limit || 10, 100))
    const retryPolicy = resolveOutboundRetryPolicy(input)
    await this.expireAbandonedLeases()
    let processed = 0
    let failed = 0
    for (let index = 0; index < limit; index += 1) {
      const row = await this.claimNext(input, retryPolicy.maxAttempts)
      if (!row) break
      await syncOutboundSendNotification({ tenantId: row.tenant_id, userId: row.user_id, sendId: row.id })
      try {
        const providerResult = await this.deliverOutbound(row)
        // The terminal sent read must keep polling until subordinate copy handling is recorded.
        providerResult.provider_result.mailbox_draft_cleanup = {
          state: row.draft_id ? 'pending' : 'not_applicable',
        }
        if (await this.completeClaim(row, providerResult)) {
          await syncOutboundSendNotification({ tenantId: row.tenant_id, userId: row.user_id, sendId: row.id })
          processed += 1
          await this.cleanupMailboxDraftAfterSend(row, providerResult)
        } else failed += 1
      } catch (error: any) {
        failed += 1
        const decision = await this.failClaim(row, error, retryPolicy)
        await syncOutboundSendNotification({ tenantId: row.tenant_id, userId: row.user_id, sendId: row.id })
        // A provider limit or a dead credential applies to every further send of this sender:
        // stop this pass instead of hammering it (the drain scopes a pass to one sender).
        if (decision.stopActor && input.user_id) {
          return { processed, failed, stopped_reason: decision.stopActor }
        }
      }
    }
    return { processed, failed }
  }

  /** Sweeps expired `sending` leases to `delivery_unknown`; they are never selected again. */
  async expireAbandonedLeases(): Promise<void> {
    const expiredRows = await this.db.transaction().execute(async (tx) => {
      const expired = await sql<{ id: string; retry_count: number; tenant_id: string; user_id: string }>`
        UPDATE public.outbound_send
        SET send_status = 'delivery_unknown', lease_owner = NULL, lease_until = NULL,
            next_retry_at = NULL, retry_eligible = false,
            last_error = '{"code":"LEASE_EXPIRED","message":"Delivery outcome requires reconciliation"}'::jsonb,
            updated_at = now()
        WHERE send_status = 'sending' AND (lease_until IS NULL OR lease_until <= now())
        RETURNING id, retry_count, tenant_id, user_id
      `.execute(tx)
      for (const row of expired.rows) {
        await sql`
          UPDATE public.outbound_send_attempt
          SET outcome = 'delivery_unknown', completed_at = now()
          WHERE send_id = ${row.id}::uuid AND attempt_number = ${row.retry_count}
            AND outcome = 'claimed'
        `.execute(tx)
      }
      return expired.rows
    })
    for (const row of expiredRows)
      await syncOutboundSendNotification({ tenantId: row.tenant_id, userId: row.user_id, sendId: row.id })
  }

  private async claimNext(
    input: { tenant_id?: string; user_id?: string },
    maxAttempts: number
  ): Promise<ClaimedSend | null> {
    return this.db.transaction().execute(async (tx) => {
      // A queued row is either new or explicitly re-queued by a human (bounded by the hard
      // ceiling); a failed row is retried automatically only within the retry policy.
      const candidate = await sql<ClaimedSend>`
        SELECT * FROM public.outbound_send
        WHERE request_id IS NOT NULL
          AND ((send_status = 'queued' AND retry_count < ${OUTBOUND_MAX_TOTAL_ATTEMPTS}
              AND (next_retry_at IS NULL OR next_retry_at <= clock_timestamp()))
            OR (send_status = 'failed' AND retry_eligible = true
              AND next_retry_at IS NOT NULL AND next_retry_at <= now()
              AND retry_count < ${maxAttempts}))
          AND (${input.tenant_id || null}::uuid IS NULL OR tenant_id = ${input.tenant_id || null}::uuid)
          AND (${input.user_id || null}::uuid IS NULL OR user_id = ${input.user_id || null}::uuid)
        ORDER BY created_at, id FOR UPDATE SKIP LOCKED LIMIT 1
      `.execute(tx)
      const row = candidate.rows[0]
      if (!row) return null
      const attemptId = outboundAttemptKey(row)
      const leaseOwner = randomUUID()
      const claimed = await sql<ClaimedSend>`
        UPDATE public.outbound_send
        SET send_status = 'sending', lease_owner = ${leaseOwner},
            lease_until = now() + interval '2 minutes', attempt_id = ${attemptId},
            retry_count = retry_count + 1, next_retry_at = NULL,
            retry_eligible = false, last_error = NULL,
            updated_at = now()
        WHERE id = ${row.id}::uuid AND send_status IN ('queued', 'failed')
        RETURNING *
      `.execute(tx)
      const send = claimed.rows[0]
      if (!send) return null
      await sql`
        INSERT INTO public.outbound_send_attempt
          (send_id, attempt_number, attempt_id, outcome, started_at)
        VALUES (${send.id}::uuid, ${send.retry_count}, ${attemptId}, 'claimed', now())
      `.execute(tx)
      return send
    })
  }

  private async completeClaim(row: ClaimedSend, result: ProviderResult): Promise<boolean> {
    return this.db.transaction().execute(async (tx) => {
      const completed = await sql<{ id: string }>`
        UPDATE public.outbound_send
        SET send_status = 'sent', sent_at = now(), lease_owner = NULL, lease_until = NULL,
            provider_reference = ${result.provider_reference},
            provider_result = ${JSON.stringify(result.provider_result)}::jsonb,
            message_id_header = ${result.message_id_header}, last_error = NULL,
            next_retry_at = NULL, retry_eligible = false, updated_at = now()
        WHERE id = ${row.id}::uuid AND send_status = 'sending'
          AND lease_owner = ${row.lease_owner} AND lease_until > now()
          AND attempt_id = ${row.attempt_id}
        RETURNING id
      `.execute(tx)
      await sql`
        UPDATE public.outbound_send_attempt
        SET outcome = ${completed.rows.length ? 'accepted' : 'accepted_late'},
            provider_reference = ${result.provider_reference},
            provider_result = ${JSON.stringify(result.provider_result)}::jsonb,
            completed_at = now()
        WHERE send_id = ${row.id}::uuid AND attempt_number = ${row.retry_count}
          AND attempt_id = ${row.attempt_id}
      `.execute(tx)
      if (!completed.rows.length) await this.expireOneLease(tx, row.id)
      return completed.rows.length === 1
    })
  }

  private async expireOneLease(tx: Transaction<Database>, id: string): Promise<void> {
    await sql`
      UPDATE public.outbound_send
      SET send_status = 'delivery_unknown', lease_owner = NULL, lease_until = NULL,
          next_retry_at = NULL, retry_eligible = false, updated_at = now(),
          last_error = '{"code":"LEASE_EXPIRED","message":"Delivery outcome requires reconciliation"}'::jsonb
      WHERE id = ${id}::uuid AND send_status = 'sending' AND lease_until <= now()
    `.execute(tx)
  }

  private async failClaim(
    row: ClaimedSend,
    error: unknown,
    retryPolicy: OutboundRetryPolicy
  ): Promise<FailureDecision> {
    const decision = decideDeliveryFailure(error, row, retryPolicy)
    await this.db.transaction().execute(async (tx) => {
      const failed = await sql<{ id: string }>`
        UPDATE public.outbound_send
        SET send_status = ${decision.status}::public.outbound_send_status_enum,
            lease_owner = NULL, lease_until = NULL,
            next_retry_at = ${decision.nextRetryAt},
            retry_eligible = ${decision.retryEligible},
            last_error = ${JSON.stringify(decision.lastError)}::jsonb,
            updated_at = now()
        WHERE id = ${row.id}::uuid AND send_status = 'sending'
          AND lease_owner = ${row.lease_owner} AND lease_until > now()
          AND attempt_id = ${row.attempt_id}
        RETURNING id
      `.execute(tx)
      if (failed.rows.length) {
        await sql`
          UPDATE public.outbound_send_attempt
          SET outcome = ${decision.attemptOutcome}, completed_at = now(),
              reason_code = ${decision.lastError.reason_code ?? null}
          WHERE send_id = ${row.id}::uuid AND attempt_number = ${row.retry_count}
            AND attempt_id = ${row.attempt_id}
        `.execute(tx)
        if (decision.status === 'blocked' && row.draft_id) {
          await sql`
            UPDATE public.outbound_draft
            SET state = 'draft', version = version + 1,
                blocked_reason = ${decision.lastError.message}, updated_at = now()
            WHERE id = ${row.draft_id}::uuid AND tenant_id = ${row.tenant_id}::uuid
              AND user_id = ${row.user_id}::uuid AND state = 'queued'
              AND version = ${row.draft_version! + 1}
          `.execute(tx)
        }
      } else {
        await this.expireOneLease(tx, row.id)
      }
    })
    return decision
  }

  async reconcileUnknown(input: {
    tenant_id: string
    user_id: string
    actor_id: string
    send_id: string
    resolution: 'sent' | 'not_sent'
    evidence: {
      source: 'provider_sent_item' | 'provider_rejection' | 'human_investigation'
      reference: string
      detail: string
      observed_at: string
    }
  }): Promise<{ id: string; status: 'sent' | 'failed' }> {
    const invalid = (message: string) =>
      new OutboundSendCommandError('RECONCILIATION_EVIDENCE_INVALID', 422, message)
    if (input.actor_id !== input.user_id) {
      throw new OutboundSendCommandError(
        'RECONCILIATION_FORBIDDEN',
        403,
        'Human actor must own the send'
      )
    }
    if (!input.evidence.reference.trim() || !input.evidence.detail.trim()) {
      throw invalid('Reconciliation requires a reference and investigation detail')
    }
    if (Number.isNaN(Date.parse(input.evidence.observed_at))) {
      throw invalid('Reconciliation evidence needs an observation time')
    }
    if (input.resolution === 'sent' && input.evidence.source === 'provider_rejection') {
      throw invalid('Provider rejection cannot prove delivery')
    }
    if (input.resolution === 'not_sent' && input.evidence.source === 'provider_sent_item') {
      throw invalid('A sent item cannot prove non-delivery')
    }
    // The evidence column exists only once migration M2 is applied. Writing it earlier failed at
    // runtime; the resolution is refused honestly instead.
    const schema = await getOutboundDeliverySchema(this.db)
    if (!schema.reconciliationEvidence) {
      throw new OutboundSendCommandError(
        'RECONCILIATION_NOT_AVAILABLE',
        409,
        'Recording a reconciliation is not available until the outbound schema update is applied',
        { reason_code: 'schema_pending' }
      )
    }
    return this.db.transaction().execute(async (tx) => {
      const status = input.resolution === 'sent' ? 'sent' : 'failed'
      const evidence = {
        ...input.evidence,
        resolution: input.resolution,
        resolved_by: input.actor_id,
        resolved_at: new Date().toISOString(),
      }
      const lastError =
        status === 'failed'
          ? {
              code: 'RECONCILED_NOT_SENT',
              message: FAILURE_MESSAGES.RECONCILED_NOT_SENT,
              retry_after_seconds: null,
              http_status: null,
              retryable: true,
            }
          : null
      const changed = await sql<{ id: string; retry_count: number }>`
        UPDATE public.outbound_send
        SET send_status = ${status}::public.outbound_send_status_enum,
            sent_at = CASE WHEN ${status} = 'sent' THEN now() ELSE NULL END,
            provider_reference = CASE WHEN ${status} = 'sent' THEN ${input.evidence.reference}
              ELSE provider_reference END,
            reconciliation_evidence = ${JSON.stringify(evidence)}::jsonb,
            last_error = ${lastError ? JSON.stringify(lastError) : null}::jsonb,
            retry_eligible = false, next_retry_at = NULL,
            updated_at = now()
        WHERE id = ${input.send_id}::uuid AND tenant_id = ${input.tenant_id}::uuid
          AND user_id = ${input.user_id}::uuid AND send_status = 'delivery_unknown'
        RETURNING id, retry_count
      `.execute(tx)
      const row = changed.rows[0]
      if (!row) {
        throw new OutboundSendCommandError(
          'SEND_NOT_UNKNOWN',
          409,
          'Unknown delivery was not found for this actor',
          { reason_code: 'not_unknown' }
        )
      }
      await sql`
        UPDATE public.outbound_send_attempt
        SET outcome = ${input.resolution === 'sent' ? 'accepted' : 'not_accepted'},
            provider_reference = CASE WHEN ${input.resolution === 'sent'}
              THEN ${input.evidence.reference} ELSE provider_reference END,
            completed_at = now()
        WHERE send_id = ${row.id}::uuid AND attempt_number = ${row.retry_count}
      `.execute(tx)
      return { id: row.id, status }
    })
  }

  private async deliverOutbound(row: ClaimedSend): Promise<ProviderResult> {
    await this.assertOutboundAllowed(row)
    const preflight = <T>(work: () => T): T => {
      try {
        return work()
      } catch (error) {
        throw new DeliveryPreflightError(
          'PREFLIGHT_FAILED',
          error instanceof Error ? error.message : 'Invalid frozen message',
          false,
          error
        )
      }
    }
    if (!preflight(() => normalizeAddressArray(row.to_addrs)).length) {
      throw new DeliveryPreflightError(
        'PREFLIGHT_FAILED',
        'At least one recipient is required',
        false
      )
    }
    preflight(() => normalizeAddressArray(row.cc_addrs))
    preflight(() => normalizeAddressArray(row.bcc_addrs))
    if (row.provider === 'google') {
      return this.sendViaGoogle(row)
    }
    if (row.provider === 'microsoft') {
      return this.sendViaMicrosoft(row)
    }
    if (row.provider === 'smtp') {
      throw new DeliveryPreflightError(
        'TRANSPORT_UNAVAILABLE',
        'SMTP provider queue is enabled but SMTP transport is not configured',
        false
      )
    }
    throw new DeliveryPreflightError(
      'TRANSPORT_UNAVAILABLE',
      `Unsupported outbound provider: ${row.provider}`,
      false
    )
  }

  private async assertOutboundAllowed(row: ClaimedSend): Promise<void> {
    // Both process routes, the drain, and every provider call arrive here. Re-read the
    // persisted approval and live draft, not only the object previously claimed by a worker.
    // The persisted approval must come from a human click, including for own addresses.
    if (outboundMailHardOff()) {
      throw new OutboundGateBlockedError({ allowed: false, reason_code: 'hard_off', offending: [] })
    }
    let approvalMatches = false
    if (row.approval_hash && row.initiated_by === 'human_click' && row.draft_id && row.draft_version != null) {
      const { rows } = await sql<{ matches: boolean }>`
        SELECT (message.approval_hash = ${row.approval_hash}
          AND message.initiated_by = ${row.initiated_by}
          AND message.approval_hash = public.outbound_send_approval_hash(message)
          AND message.approval_hash = public.outbound_send_approval_hash(
            jsonb_populate_record(NULL::public.outbound_send, ${JSON.stringify(row)}::jsonb))
          AND EXISTS (
            SELECT 1 FROM public.outbound_draft AS draft
            WHERE draft.id = message.draft_id AND draft.tenant_id = message.tenant_id
              AND draft.user_id = message.user_id AND draft.state = 'queued'
              AND draft.version = message.draft_version + 1
              AND draft.source_account_id = message.source_account_id
              AND draft.to_addrs = message.to_addrs AND draft.cc_addrs = message.cc_addrs
              AND draft.bcc_addrs = message.bcc_addrs AND draft.subject = message.subject
              AND draft.body_text IS NOT DISTINCT FROM message.body_text
              AND draft.body_html IS NOT DISTINCT FROM message.body_html
              AND draft.attachments = message.attachments
              AND draft.reply_message_id IS NOT DISTINCT FROM message.reply_message_id::text
              AND draft.thread_id IS NOT DISTINCT FROM message.thread_id::text
              AND draft.forward_message_id IS NOT DISTINCT FROM message.forward_message_id
          )) AS matches
        FROM public.outbound_send AS message
        WHERE message.id = ${row.id}::uuid AND message.tenant_id = ${row.tenant_id}::uuid
          AND message.user_id = ${row.user_id}::uuid AND message.send_status = 'sending'
          AND message.lease_owner = ${row.lease_owner} AND message.attempt_id = ${row.attempt_id}
          AND message.lease_until > clock_timestamp()
      `.execute(this.db)
      approvalMatches = rows[0]?.matches === true
    }
    const decision = !approvalMatches
      ? { allowed: false as const, reason_code: 'approval_hash_mismatch' as const, offending: [] }
      : await evaluateOutboundGateForSender(this.db, {
        tenantId: row.tenant_id, userId: row.user_id,
        recipients: { to: row.to_addrs, cc: row.cc_addrs, bcc: row.bcc_addrs },
        initiatedBy: row.initiated_by, approvalMatches,
      })
    if (!decision.allowed) {
      console.warn(JSON.stringify({ event: 'outbound.blocked', send_id: row.id,
        tenant_id: row.tenant_id, reason_code: decision.reason_code,
        at_vienna: new Date().toLocaleString('de-AT', { timeZone: 'Europe/Vienna' }) }))
      throw new OutboundGateBlockedError(decision)
    }
  }

  private async beforeProviderCall(row: ClaimedSend): Promise<void> {
    await this.assertOutboundAllowed(row)
    console.info(JSON.stringify({ event: 'outbound.provider_call', send_id: row.id,
      tenant_id: row.tenant_id, provider: row.provider,
      at_vienna: new Date().toLocaleString('de-AT', { timeZone: 'Europe/Vienna' }) }))
  }

  private async accessToken(account: IntegrationAccountRecord): Promise<string> {
    try {
      return await integrationAccountService.getValidAccessToken(account)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      const status = (error as { response?: { status?: number } })?.response?.status
      const reauth = status === 400 || status === 401 || REAUTH_TOKEN_FAILURE.test(message)
      throw new DeliveryPreflightError(
        reauth ? 'SENDER_REAUTH_REQUIRED' : 'PREFLIGHT_FAILED',
        `Sender credential is unavailable: ${message}`,
        !reauth,
        error
      )
    }
  }

  private async replyContext(
    row: Pick<ClaimedSend, 'reply_message_id' | 'tenant_id' | 'user_id' | 'source_account_id' | 'draft_id' | 'initiated_by'>
  ): Promise<ReplyContext | null> {
    if (!row.reply_message_id) return null
    const result = await sql<{
      message_id_header: string | null
      internet_message_id: string | null
      references: string[] | null
      provider_thread_id: string | null
      provider_message_id: string | null
      source_provider: string | null
    }>`
      SELECT message_id_header, internet_message_id, "references", provider_thread_id,
             provider_message_id, source_provider::text AS source_provider
      FROM public.email_message
      WHERE id = ${row.reply_message_id}::uuid AND tenant_id = ${row.tenant_id}::uuid
        AND user_id = ${row.user_id}::uuid AND source_account_id = ${row.source_account_id}::uuid
        AND deleted_at IS NULL
    `.execute(this.db)
    const message = result.rows[0]
    if (!message) {
      // The owner was shown that an unsendable receiving account requires a NEW message.
      // Only the canonical human draft receipt can authorize leaving provider threading;
      // local reply_message_id stays an authorized compose source, never a provider ID here.
      const fallback = row.draft_id && row.initiated_by === 'human_click' ? (await sql<{ allowed: boolean }>`SELECT EXISTS (
        SELECT 1 FROM public.email_message original
        JOIN public.integration_account receiving ON receiving.id=original.source_account_id
          AND receiving.tenant_id=original.tenant_id AND receiving.user_id=original.user_id AND receiving.deleted_at IS NULL
        JOIN public.integration_account selected ON selected.id=${row.source_account_id}::uuid
          AND selected.tenant_id=original.tenant_id AND selected.user_id=original.user_id AND selected.deleted_at IS NULL
        JOIN public.outbound_draft_request receipt ON receipt.tenant_id=original.tenant_id AND receipt.user_id=original.user_id
          AND receipt.draft_id=${row.draft_id}::uuid
        WHERE original.id=${row.reply_message_id}::uuid AND original.tenant_id=${row.tenant_id}::uuid
          AND original.user_id=${row.user_id}::uuid AND original.deleted_at IS NULL
          AND original.source_account_id<>selected.id
          AND NOT (receipt.result_snapshot ? 'sara_operation')
          AND receipt.result_snapshot->>'reply_message_id'=original.id::text
          AND receipt.result_snapshot->>'source_account_id'=selected.id::text
          AND receipt.result_snapshot->'reply_sender_choice'->>'schema'='sara.owner-reply-sender.v1'
          AND receipt.result_snapshot->'reply_sender_choice'->>'receiving_account_id'=receiving.id::text
          AND receipt.result_snapshot->'reply_sender_choice'->>'source_account_id'=selected.id::text
          AND receipt.result_snapshot->'reply_sender_choice'->>'reason'='receiving_account_cannot_send'
        ) AS allowed`.execute(this.db)).rows[0]?.allowed === true : false
      if (fallback) return null
      throw new DeliveryPreflightError(
        'REPLY_TARGET_UNAVAILABLE',
        'Reply target is unavailable',
        false
      )
    }
    const parent = messageIdToken(message.internet_message_id) ?? messageIdToken(message.message_id_header)
    if (!parent) throw new DeliveryPreflightError('REPLY_TARGET_UNAVAILABLE', 'Original RFC Message-ID is unavailable', false)
    const references = [
      ...(Array.isArray(message.references) ? message.references : [])
        .map(messageIdToken)
        .filter((value): value is string => value !== null),
      ...(parent ? [parent] : []),
    ]
    return {
      inReplyTo: parent,
      references: [...new Set(references)],
      providerThreadId: message.provider_thread_id,
      providerMessageId: message.provider_message_id,
      sourceProvider: message.source_provider,
    }
  }

  private async forwardContext(row: ClaimedSend) {
    if (!row.forward_message_id) return null
    if (row.reply_message_id || row.thread_id)
      throw new DeliveryPreflightError('REPLY_TARGET_UNAVAILABLE', 'A forward cannot also be a reply', false)
    const result = await sql<{
      source_provider: string; provider_message_id: string | null; provider_state: string | null;
      from_addr: Address; to_addrs: Address[]; subject: string;
      sent_at: Date | null; received_at: Date | null; body_text: string | null; body_html: string | null
    }>`SELECT source_provider::text, provider_message_id, provider_state, from_addr, to_addrs,
        subject, sent_at, received_at, body_text, body_html
      FROM public.email_message WHERE id = ${row.forward_message_id}::uuid
        AND tenant_id = ${row.tenant_id}::uuid AND user_id = ${row.user_id}::uuid
        AND source_account_id = ${row.source_account_id}::uuid AND deleted_at IS NULL
    `.execute(this.db)
    const original = result.rows[0]
    if (!original || original.source_provider !== row.provider || ['draft', 'deleted'].includes(original.provider_state ?? '')
        || row.provider === 'microsoft' && !original.provider_message_id)
      throw new DeliveryPreflightError('REPLY_TARGET_UNAVAILABLE', 'Original forward message is unavailable', false)
    return original
  }

  private async sendViaGoogle(row: ClaimedSend): Promise<ProviderResult> {
    row = normalizeOutgoingEmailBody(row)
    const attemptKey = outboundAttemptKey(row)
    const account = await this.getAccountRecord({
      accountId: row.source_account_id,
      tenantId: row.tenant_id,
      userId: row.user_id,
      provider: 'google',
    })
    this.assertSender(account, normalizeAddress(row.from_addr))
    const token = await this.accessToken(account)
    const reply = await this.replyContext(row)
    const forward = await this.forwardContext(row)
    if (reply && (reply.sourceProvider !== 'google' || !reply.providerThreadId))
      throw new DeliveryPreflightError('REPLY_TARGET_UNAVAILABLE', 'Original Gmail thread is unavailable', false)

    const gmail = google.gmail({
      version: 'v1',
      auth: (() => {
        const auth = new google.auth.OAuth2()
        auth.setCredentials({ access_token: token })
        return auth
      })(),
    })

    const attachments = await this.resolveAttachmentPayloads(
      row.attachments || [],
      row.tenant_id,
      row.user_id
    )
    // A reply carries the original below the new text; the outgoing HTML uses the mail allowlist.
    const quoted =
      reply?.sourceProvider === 'google' ? await this.quotedGmailOriginal(gmail, reply) : null
    const messageId = `<sara.${row.id}.${attemptKey}@${normalizeAddress(row.from_addr).email.split('@')[1]}>`
    let forwardBody: ReturnType<typeof renderForwardBody> | null = null
    try { forwardBody = forward ? renderForwardBody(row, forward) : null }
    catch (error) { throw new DeliveryPreflightError('PREFLIGHT_FAILED', 'Original forward content cannot be rendered', false, error) }
    const mime = this.buildMimeMessage({
      messageId,
      from: normalizeAddress(row.from_addr),
      to: normalizeAddressArray(row.to_addrs || []),
      cc: normalizeAddressArray(row.cc_addrs || []),
      bcc: normalizeAddressArray(row.bcc_addrs || []),
      subject: row.subject,
      bodyText: forwardBody?.body_text ?? row.body_text ?? null,
      bodyHtml: forwardBody?.body_html ?? row.body_html ?? null,
      attachments,
      attemptKey,
      inReplyTo: reply?.inReplyTo ?? null,
      references: reply?.references ?? [],
      quoted,
    })

    await this.beforeProviderCall(row)
    let res
    try {
      res = await gmail.users.messages.send({
        userId: 'me',
        requestBody: {
          raw: toBase64Url(mime),
          ...(reply?.sourceProvider === 'google' && reply.providerThreadId
            ? { threadId: reply.providerThreadId }
            : {}),
        },
      })
    } catch (error) {
      throw toDispatchError('google', error)
    }
    if (!res.data.id) throw new DeliveryUnknownError('Gmail returned no message reference')

    return {
      provider_reference: String(res.data.id),
      message_id_header: messageId,
      provider_result: { accepted: true, provider: 'google', message_id_evidence: 'mime', message_id_header: messageId },
    }
  }

  private async sendViaMicrosoft(row: ClaimedSend): Promise<ProviderResult> {
    row = normalizeOutgoingEmailBody(row)
    const attemptKey = outboundAttemptKey(row)
    const account = await this.getAccountRecord({
      accountId: row.source_account_id,
      tenantId: row.tenant_id,
      userId: row.user_id,
      provider: 'microsoft',
    })
    this.assertSender(account, normalizeAddress(row.from_addr))
    const token = await this.accessToken(account)
    const reply = await this.replyContext(row)
    const forward = await this.forwardContext(row)
    // Graph accepts only `x-` custom headers, so a reply must go through the reply action of the
    // original message to thread; without its provider ID it would silently be a new message.
    if (reply && !(reply.sourceProvider === 'microsoft' && reply.providerMessageId)) {
      throw new DeliveryPreflightError(
        'REPLY_TARGET_UNAVAILABLE',
        'Reply target has no Microsoft message reference',
        false
      )
    }
    const attachments = await this.resolveAttachmentPayloads(
      row.attachments || [],
      row.tenant_id,
      row.user_id
    )

    const client = Client.initWithMiddleware({
      authProvider: {
        getAccessToken: async () => token,
      },
    })

    const body = row.body_html
      ? {
          contentType: 'HTML',
          content: row.body_html,
        }
      : {
          contentType: 'Text',
          content: row.body_text || '',
        }
    const message = {
      internetMessageHeaders: [{ name: 'x-sara-attempt-key', value: attemptKey }],
      subject: row.subject,
      from: {
        emailAddress: {
          address: normalizeAddress(row.from_addr).email,
          name: normalizeAddress(row.from_addr).name || undefined,
        },
      },
      toRecipients: normalizeAddressArray(row.to_addrs || []).map((a) => ({
        emailAddress: { address: a.email, name: a.name || undefined },
      })),
      ccRecipients: normalizeAddressArray(row.cc_addrs || []).map((a) => ({
        emailAddress: { address: a.email, name: a.name || undefined },
      })),
      bccRecipients: normalizeAddressArray(row.bcc_addrs || []).map((a) => ({
        emailAddress: { address: a.email, name: a.name || undefined },
      })),
      attachments: attachments.map((a) => ({
        '@odata.type': '#microsoft.graph.fileAttachment',
        name: a.filename,
        contentType: a.mime,
        contentBytes: a.bytes.toString('base64'),
      })),
    }

    const noAutomaticRetries = new RetryHandlerOptions(0, 0)
    const dispatchedAt = new Date()
    try {
      if (forward) {
        await this.sendMicrosoftForward(client, row, forward.provider_message_id!, message, attachments)
      } else if (reply?.providerMessageId) {
        // `message.body` would replace the whole reply body, quoted history included. Graph puts
        // `comment` above the untouched history instead (it refuses both together).
        await this.beforeProviderCall(row)
        await client
          .api(`/me/messages/${encodeURIComponent(reply.providerMessageId)}/reply`)
          .middlewareOptions([noAutomaticRetries])
          .post({ comment: ownReplyHtml(row.body_html, row.body_text), message })
      } else {
        await this.beforeProviderCall(row)
        await client
          .api('/me/sendMail')
          .middlewareOptions([noAutomaticRetries])
          .post({ message: { ...message, body }, saveToSentItems: true })
      }
    } catch (error) {
      if (error instanceof OutboundGateBlockedError || error instanceof DeliveryPreflightError) throw error
      throw toDispatchError('microsoft', error)
    }

    try {
      const sent = await this.findMicrosoftSentMessage(client, attemptKey, dispatchedAt)
      if (sent) return {
        provider_reference: sent.id,
        message_id_header: sent.messageId,
        provider_result: { accepted: true, provider: 'microsoft', message_id_evidence: 'sent_item_header', message_id_header: sent.messageId },
      }
    } catch {
      // A post-acceptance read failure is never a failed send and must never resend the mail.
    }
    return {
      provider_reference: null,
      message_id_header: null,
      provider_result: {
        accepted: true, provider: 'microsoft', message_id_evidence: 'pending',
        warnings: ['Die Mail wurde gesendet. Die Message-ID aus „Gesendete Elemente“ ist noch nicht bestätigt.'],
      },
    }
  }

  private async sendMicrosoftForward(
    client: Client, row: ClaimedSend, sourceProviderId: string,
    message: Record<string, unknown>, attachments: Array<{ filename: string; mime: string; bytes: Buffer }>
  ): Promise<void> {
    const noRetries = [new RetryHandlerOptions(0, 0)]
    let draftId: string | null = null
    let sendStarted = false
    try {
      await this.beforeProviderCall(row)
      // Graph supplies the forwarded history. Never append another quote or blindly retain
      // its attachment copies: the approved outbound snapshot is the sole attachment list.
      const { attachments: _generatedAttachments, ...envelope } = message
      const created = await client.api(`/me/messages/${encodeURIComponent(sourceProviderId)}/createForward`)
        .middlewareOptions(noRetries).post({ message: envelope, comment: ownReplyHtml(row.body_html, row.body_text) })
      if (typeof created?.id !== 'string' || !created.id) throw new Error('Microsoft returned no forward draft ID')
      draftId = created.id
      const draftPath = `/me/messages/${encodeURIComponent(draftId)}`
      const draftBody = created.body?.content ? created.body : (await client.api(draftPath).select('body').middlewareOptions(noRetries).get())?.body
      if (!draftBody || typeof draftBody.content !== 'string' || !draftBody.content.trim() || !['html', 'text'].includes(String(draftBody.contentType).toLowerCase()))
        throw new Error('Microsoft forward history is unavailable')
      // Sanitize the complete provider-created body, preserving its one forwarded history.
      const safeBody = normalizeOutgoingEmailBody({ body_html: String(draftBody.contentType).toLowerCase() === 'html'
        ? draftBody.content : textToEmailHtml(draftBody.content) })
      await client.api(draftPath).middlewareOptions(noRetries).patch({
        subject: row.subject, toRecipients: message.toRecipients, ccRecipients: message.ccRecipients,
        bccRecipients: message.bccRecipients, body: { contentType: 'HTML', content: safeBody.body_html },
      })
      const copied = new Set<string>()
      let page = await client.api(`${draftPath}/attachments`).select('id').middlewareOptions(noRetries).get()
      for (;;) {
        if (!Array.isArray(page?.value)) throw new Error('Microsoft forward attachments are unreadable')
        for (const item of page.value) {
          if (typeof item?.id !== 'string' || !item.id) throw new Error('Microsoft forward attachment ID is unavailable')
          copied.add(item.id)
        }
        const next = page['@odata.nextLink']
        if (!next) break
        const url = new URL(next)
        if (url.protocol !== 'https:' || url.hostname !== 'graph.microsoft.com' || !url.pathname.startsWith('/v1.0/'))
          throw new Error('Microsoft forward attachment pagination is invalid')
        page = await client.api(next).middlewareOptions(noRetries).get()
      }
      for (const id of copied)
        await client.api(`${draftPath}/attachments/${encodeURIComponent(id)}`).middlewareOptions(noRetries).delete()
      for (const attachment of attachments)
        await client.api(`${draftPath}/attachments`).middlewareOptions(noRetries).post({
          '@odata.type': '#microsoft.graph.fileAttachment', name: attachment.filename,
          contentType: attachment.mime, contentBytes: attachment.bytes.toString('base64'),
        })
      // Provider-generated drafts must not introduce a recipient behind the Core hard gate.
      const snapshot = await client.api(draftPath).select('subject,toRecipients,ccRecipients,bccRecipients,body')
        .middlewareOptions(noRetries).get()
      const sameRecipients = (actual: unknown, expected: Address[]) => {
        if (!Array.isArray(actual)) return false
        const emails = actual.map(item => normalizeAddress({ email: item?.emailAddress?.address }).email).sort()
        return JSON.stringify(emails) === JSON.stringify(normalizeAddressArray(expected).map(item => item.email).sort())
      }
      if (snapshot?.subject !== row.subject ||
          !sameRecipients(snapshot?.toRecipients, row.to_addrs) || !sameRecipients(snapshot?.ccRecipients, row.cc_addrs) ||
          !sameRecipients(snapshot?.bccRecipients, row.bcc_addrs) ||
          String(snapshot?.body?.contentType).toLowerCase() !== 'html' ||
          sanitizeEmailHtml(String(snapshot?.body?.content ?? '')) !== safeBody.body_html)
        throw new DeliveryPreflightError('PREFLIGHT_FAILED', 'Microsoft forward snapshot differs from approved content or recipients', false)
      await this.beforeProviderCall(row)
      sendStarted = true
      await client.api(`${draftPath}/send`).middlewareOptions(noRetries).post(undefined)
    } catch (error) {
      if (sendStarted) throw error // Existing dispatcher owns ambiguous-send classification; never replay here.
      if (draftId) {
        try { await client.api(`/me/messages/${encodeURIComponent(draftId)}`).middlewareOptions(noRetries).delete() }
        catch { console.warn(JSON.stringify({ event: 'outbound.forward_draft_cleanup_failed', send_id: row.id, provider_draft_id: draftId })) }
      }
      if (error instanceof OutboundGateBlockedError || error instanceof DeliveryPreflightError) throw error
      const outcome = classifyProviderError('microsoft', error)
      throw new DeliveryPreflightError('PREFLIGHT_FAILED', 'Microsoft forward preparation failed before sending', outcome.retryable, error)
    }
  }

  private async findMicrosoftSentMessage(
    client: Client, attemptKey: string, dispatchedAt: Date
  ): Promise<{ id: string; messageId: string } | null> {
    const from = new Date(dispatchedAt.getTime() - 5_000).toISOString()
    let page = await client.api('/me/mailFolders/sentitems/messages')
      .select('id,internetMessageId,internetMessageHeaders,isDraft,sentDateTime')
      .filter(`sentDateTime ge ${from}`).top(50).get()
    const matches: any[] = []
    for (;;) {
      matches.push(...(Array.isArray(page?.value) ? page.value : []).filter((item: any) =>
        item?.isDraft === false && Array.isArray(item.internetMessageHeaders) &&
        item.internetMessageHeaders.some((header: any) =>
          typeof header?.name === 'string' && header.name.toLowerCase() === 'x-sara-attempt-key' &&
          header.value === attemptKey)))
      if (matches.length > 1) return null
      const next = page?.['@odata.nextLink']
      if (typeof next !== 'string' || !next) break
      const url = new URL(next)
      if (url.protocol !== 'https:' || url.hostname !== 'graph.microsoft.com' ||
        !url.pathname.startsWith('/v1.0/')) return null
      page = await client.api(next).get()
    }
    const match = matches[0]
    const messageId = messageIdToken(match?.internetMessageId)
    return messageId && typeof match?.id === 'string' ? { id: match.id, messageId } : null
  }

  /** Create an unsent provider draft. This path deliberately never calls a send/reply action. */
  async createMailboxDraft(input: CreateMailboxDraftInput): Promise<MailboxDraftProviderReference> {
    input = { ...input, draft: normalizeOutgoingEmailBody(input.draft) }
    if (input.draft.attachments.length > 0) {
      throw new DeliveryPreflightError(
        'ATTACHMENT_UNAVAILABLE',
        'Attachments are not supported for mailbox draft creation',
        false
      )
    }
    const account = await integrationAccountService.getActiveAccount(
      input.tenantId,
      input.userId,
      input.account.provider,
      input.account.id
    )
    if (!account) {
      throw new DeliveryPreflightError(
        'SENDER_REAUTH_REQUIRED',
        'Draft mailbox is unavailable',
        false
      )
    }
    if (
      account.provider !== input.account.provider ||
      !account.account_email ||
      input.draft.source_account_id !== account.id
    ) {
      throw new DeliveryPreflightError(
        'SENDER_NOT_PERMITTED',
        'Sender account does not match the selected draft mailbox',
        false
      )
    }
    this.assertSender(account, normalizeAddress({ email: account.account_email }))
    const readiness = await integrationAccountService.getMailDraftAccountReadiness(
      input.tenantId,
      input.userId
    )
    const draftReadiness = readiness.find((candidate) => candidate.account.id === account.id)
    if (!draftReadiness || !draftReadiness.eligible) {
      const code =
        draftReadiness?.reason === 'MAIL_DRAFT_CREDENTIAL_UNHEALTHY'
          ? 'SENDER_REAUTH_REQUIRED'
          : 'SENDER_NOT_PERMITTED'
      throw new DeliveryPreflightError(
        code,
        code === 'SENDER_REAUTH_REQUIRED'
          ? 'Draft mailbox credentials need attention'
          : 'Sender account may not create mail drafts',
        false
      )
    }
    const token = await this.accessToken(account)
    const reply = await this.replyContext({
      tenant_id: input.tenantId,
      user_id: input.userId,
      source_account_id: input.account.id,
      reply_message_id: input.draft.reply_message_id,
    })
    if (reply && reply.sourceProvider !== input.account.provider) {
      throw new DeliveryPreflightError(
        'REPLY_TARGET_UNAVAILABLE',
        'Reply target is unavailable for this sender',
        false
      )
    }

    const recipients = {
      toRecipients: normalizeAddressArray(input.draft.to_addrs).map((address) => ({
        emailAddress: { address: address.email, name: address.name || undefined },
      })),
      ccRecipients: normalizeAddressArray(input.draft.cc_addrs).map((address) => ({
        emailAddress: { address: address.email, name: address.name || undefined },
      })),
      bccRecipients: normalizeAddressArray(input.draft.bcc_addrs).map((address) => ({
        emailAddress: { address: address.email, name: address.name || undefined },
      })),
    }
    const content = {
      subject: input.draft.subject,
      body: input.draft.body_html
        ? { contentType: 'HTML', content: input.draft.body_html }
        : { contentType: 'Text', content: input.draft.body_text || '' },
      ...recipients,
    }

    if (input.account.provider === 'google') {
      if (reply && !reply.providerThreadId) {
        throw new DeliveryPreflightError(
          'REPLY_TARGET_UNAVAILABLE',
          'Reply target has no Google thread reference',
          false
        )
      }
      const gmail = google.gmail({
        version: 'v1',
        auth: (() => {
          const auth = new google.auth.OAuth2()
          auth.setCredentials({ access_token: token })
          return auth
        })(),
      })
      // The provider draft carries the original below SARA's text; the SARA draft row does not.
      const quoted = reply ? await this.quotedGmailOriginal(gmail, reply) : null
      const mime = this.buildMimeMessage({
        from: normalizeAddress({ email: account.account_email }),
        to: normalizeAddressArray(input.draft.to_addrs),
        cc: normalizeAddressArray(input.draft.cc_addrs),
        bcc: normalizeAddressArray(input.draft.bcc_addrs),
        subject: input.draft.subject,
        bodyText: input.draft.body_text,
        bodyHtml: input.draft.body_html,
        attachments: [],
        inReplyTo: reply?.inReplyTo ?? null,
        references: reply?.references ?? [],
        quoted,
      })
      let response
      try {
        response = await gmail.users.drafts.create(
          {
            userId: 'me',
            requestBody: {
              message: {
                raw: toBase64Url(mime),
                ...(reply?.providerThreadId ? { threadId: reply.providerThreadId } : {}),
              },
            },
          },
          { retry: false }
        )
      } catch (error) {
        throw toDispatchError('google', error)
      }
      if (!response.data.id) throw new DeliveryUnknownError('Gmail returned no draft reference')
      return {
        provider: 'google', id: String(response.data.id),
        ...(response.data.message?.id ? { provider_version: String(response.data.message.id) } : {}),
      }
    }

    if (reply && !reply.providerMessageId) {
      throw new DeliveryPreflightError(
        'REPLY_TARGET_UNAVAILABLE',
        'Reply target has no Microsoft message reference',
        false
      )
    }
    const client = Client.initWithMiddleware({
      authProvider: { getAccessToken: async () => token },
    })
    const noAutomaticRetries = new RetryHandlerOptions(0, 0)
    if (reply?.providerMessageId) {
      let response
      try {
        // createReply builds the draft with the full quoted history and the original's inline
        // images. `comment` lands above that history; `message.body` (or a later body PATCH)
        // would replace all of it, so SARA's text never travels as a body here.
        response = await client
          .api(`/me/messages/${encodeURIComponent(reply.providerMessageId)}/createReply`)
          .middlewareOptions([noAutomaticRetries])
          .post({
            comment: ownReplyHtml(input.draft.body_html, input.draft.body_text),
            message: recipients,
          })
      } catch (error) {
        throw toDispatchError('microsoft', error)
      }
      if (!response?.id) throw new DeliveryUnknownError('Microsoft returned no draft reference')
      if (!sameReplySubject(response.subject, input.draft.subject)) {
        try {
          // Subject only; the body with its quoted history stays as createReply made it.
          const patched = await client
            .api(`/me/messages/${encodeURIComponent(String(response.id))}`)
            .middlewareOptions([noAutomaticRetries])
            .patch({ subject: input.draft.subject })
          // An empty PATCH response keeps the known id, but never pretends the old version is current.
          response = { ...response, ...patched, changeKey: patched?.changeKey, '@odata.etag': patched?.['@odata.etag'] }
        } catch (error) {
          // createReply already created a draft; a failed patch cannot mean that no draft exists.
          throw new DeliveryUnknownError(error)
        }
      }
      return this.microsoftMailboxDraftReference(response)
    }
    try {
      const response = await client
        .api('/me/messages')
        .middlewareOptions([noAutomaticRetries])
        .post(content)
      if (!response?.id) throw new DeliveryUnknownError('Microsoft returned no draft reference')
      return this.microsoftMailboxDraftReference(response)
    } catch (error) {
      if (error instanceof DeliveryUnknownError) throw error
      throw toDispatchError('microsoft', error)
    }
  }

  async deleteMailboxDraft({ tenantId, userId, draft }: DeleteMailboxDraftInput): Promise<'removed' | 'already_absent'> {
    const account = await integrationAccountService.getActiveAccount(
      tenantId, userId, draft.provider, draft.account_id
    )
    if (!account) throw new DeliveryPreflightError('SENDER_REAUTH_REQUIRED', 'Draft mailbox is unavailable', false)
    this.assertSender(account, normalizeAddress({ email: draft.account_email }))
    const token = await this.accessToken(account)

    try {
      if (draft.provider === 'google') {
        const auth = new google.auth.OAuth2()
        auth.setCredentials({ access_token: token })
        const gmail = google.gmail({ version: 'v1', auth })
        await gmail.users.drafts.delete({ userId: 'me', id: draft.id }, { retry: false })
      } else {
        const client = Client.initWithMiddleware({ authProvider: { getAccessToken: async () => token } })
        const noRetries = [new RetryHandlerOptions(0, 0)]
        const draftPath = `/me/mailFolders/drafts/messages/${encodeURIComponent(draft.id)}`
        const current = await client.api(draftPath).select('isDraft').middlewareOptions(noRetries).get()
        if (current?.isDraft === false) return 'already_absent'
        if (current?.isDraft !== true)
          throw new DeliveryPreflightError('PREFLIGHT_FAILED', 'Outlook draft status could not be verified', false)
        await client.api(draftPath).middlewareOptions(noRetries).delete()
      }
      return 'removed'
    } catch (error) {
      if (error instanceof DeliveryPreflightError) throw error
      const outcome = classifyProviderError(draft.provider, error)
      if (outcome.httpStatus === 404) return 'already_absent'
      throw new ProviderDispatchError(outcome, error)
    }
  }

  private microsoftMailboxDraftReference(message: Record<string, unknown>): MailboxDraftProviderReference {
    return {
      provider: 'microsoft', id: String(message.id),
      ...(typeof message.changeKey === 'string' ? { provider_version: message.changeKey } : {}),
      ...(typeof message['@odata.etag'] === 'string' ? { provider_etag: message['@odata.etag'] } : {}),
    }
  }

  /** Remove only the unchanged provider copy that SARA created, never the copy being edited. */
  private async cleanupMailboxDraftAfterSend(row: ClaimedSend, result: ProviderResult): Promise<void> {
    if (!row.draft_id) return
    const cleanupWarnings: string[] = []
    const warn = (message: string) => {
      cleanupWarnings.push(message)
      result.provider_result.warnings = [...(result.provider_result.warnings ?? []), message]
    }
    let copy: Record<string, unknown> | null = null
    try {
      const receipt = await sql<{ snapshot: Record<string, unknown> }>`
        SELECT result_snapshot AS snapshot FROM public.outbound_draft_request
        WHERE tenant_id = ${row.tenant_id}::uuid AND user_id = ${row.user_id}::uuid
          AND draft_id = ${row.draft_id}::uuid AND operation = 'create'
          AND result_snapshot->'mailbox_draft'->>'state' = 'created'
        ORDER BY created_at DESC LIMIT 1
      `.execute(this.db)
      const snapshot = receipt.rows[0]?.snapshot
      copy = snapshot?.mailbox_draft && typeof snapshot.mailbox_draft === 'object'
        ? snapshot.mailbox_draft as Record<string, unknown> : null
      if (!copy) {
        result.provider_result.mailbox_draft_cleanup = { state: 'not_applicable' }
      } else if (copy.account_id !== row.source_account_id || copy.provider !== row.provider ||
        snapshot?.source_account_id !== row.source_account_id || typeof copy.id !== 'string') {
        result.provider_result.mailbox_draft_cleanup = { state: 'unverified' }
        warn('Die Mail wurde gesendet. Der Postfachentwurf bleibt liegen, weil seine Zuordnung nicht sicher bestätigt ist.')
      } else if (typeof copy.provider_version !== 'string' || !copy.provider_version) {
        result.provider_result.mailbox_draft_cleanup = { state: 'unverified', provider_draft_id: copy.id }
        warn('Die Mail wurde gesendet. Der Postfachentwurf bleibt liegen, weil seine ursprüngliche Version nicht gespeichert ist.')
      } else {
        const provider = row.provider as 'google' | 'microsoft'
        const account = await this.getAccountRecord({ accountId: row.source_account_id,
          tenantId: row.tenant_id, userId: row.user_id, provider })
        const token = await this.accessToken(account)
        let unchanged = false
        let cleanupState: 'trashed' | 'changed' | 'unverified' = 'changed'
        if (provider === 'google') {
          const auth = new google.auth.OAuth2()
          auth.setCredentials({ access_token: token })
          const gmail = google.gmail({ version: 'v1', auth })
          const current = await gmail.users.drafts.get({ userId: 'me', id: copy.id, format: 'minimal' })
          const currentVersion = current.data.message?.id
          const currentLabels = current.data.message?.labelIds
          const versionKnown = typeof currentVersion === 'string' && Array.isArray(currentLabels)
          unchanged = versionKnown && currentVersion === copy.provider_version && currentLabels.includes('DRAFT')
          if (!versionKnown) cleanupState = 'unverified'
          if (unchanged) {
            // Editing a Gmail draft replaces its inner message id. Trashing this exact saved id
            // cannot remove a newer draft edit, even when the edit races this read.
            await gmail.users.messages.trash({ userId: 'me', id: copy.provider_version })
            cleanupState = 'trashed'
          }
        } else {
          const client = Client.initWithMiddleware({ authProvider: { getAccessToken: async () => token } })
          const current = await client.api(`/me/messages/${encodeURIComponent(copy.id)}`)
            .select('id,changeKey,isDraft').get()
          const versionKnown = typeof current?.isDraft === 'boolean' && typeof current?.changeKey === 'string'
          unchanged = versionKnown && current.isDraft === true && current.changeKey === copy.provider_version
          if (!versionKnown) cleanupState = 'unverified'
          if (unchanged) {
            // Graph message-move has no documented atomic If-Match contract. A matching read is
            // not a lock: moving here could remove an edit racing this read. Preserve the copy.
            cleanupState = 'unverified'
            warn('Die Mail wurde gesendet. Der Outlook-Entwurf bleibt liegen, weil ein gleichzeitiger Bearbeitungsschutz beim Verschieben nicht bestätigt ist.')
          }
        }
        result.provider_result.mailbox_draft_cleanup = {
          state: cleanupState, provider_draft_id: copy.id,
        }
        if (!unchanged) warn(cleanupState === 'unverified'
          ? 'Die Mail wurde gesendet. Die aktuelle Version des Postfachentwurfs konnte nicht bestätigt werden; er wurde nicht verschoben.'
          : 'Die Mail wurde gesendet. Dein zwischenzeitlich im Postfach geänderter Entwurf wurde nicht verschoben.')
      }
    } catch (error) {
      const status = (error as { statusCode?: number; code?: number; response?: { status?: number } })
      const httpStatus = status?.statusCode ?? status?.response?.status ?? status?.code
      result.provider_result.mailbox_draft_cleanup = {
        state: httpStatus === 404 ? 'already_absent' : httpStatus === 412 ? 'changed' : 'unavailable',
        ...(typeof copy?.id === 'string' ? { provider_draft_id: copy.id } : {}),
      }
      if (httpStatus !== 404) warn(httpStatus === 412
        ? 'Die Mail wurde gesendet. Dein inzwischen im Postfach geänderter Entwurf bleibt liegen.'
        : 'Die Mail wurde gesendet. Das Ablegen des Postfachentwurfs im Papierkorb konnte nicht bestätigt werden.')
    }
    // Cleanup is subordinate to the accepted send. Its failure never re-queues or retries delivery.
    try {
      await sql`
        UPDATE public.outbound_send
        SET provider_result = COALESCE(provider_result, '{}'::jsonb) || jsonb_build_object(
          'mailbox_draft_cleanup', ${JSON.stringify(result.provider_result.mailbox_draft_cleanup)}::jsonb,
          'warnings', (CASE WHEN jsonb_typeof(provider_result->'warnings') = 'array'
            THEN provider_result->'warnings' ELSE '[]'::jsonb END) || ${JSON.stringify(cleanupWarnings)}::jsonb)
        WHERE id = ${row.id}::uuid AND tenant_id = ${row.tenant_id}::uuid
          AND user_id = ${row.user_id}::uuid AND send_status = 'sent' AND attempt_id = ${row.attempt_id}
      `.execute(this.db)
      await sql`
        UPDATE public.outbound_send_attempt
        SET provider_result = COALESCE(provider_result, '{}'::jsonb) || jsonb_build_object(
          'mailbox_draft_cleanup', ${JSON.stringify(result.provider_result.mailbox_draft_cleanup)}::jsonb,
          'warnings', (CASE WHEN jsonb_typeof(provider_result->'warnings') = 'array'
            THEN provider_result->'warnings' ELSE '[]'::jsonb END) || ${JSON.stringify(cleanupWarnings)}::jsonb)
        WHERE send_id = ${row.id}::uuid AND attempt_id = ${row.attempt_id}
      `.execute(this.db)
    } catch {
      console.error('[OutboundSendService] Accepted-send cleanup outcome could not be persisted', { send_id: row.id })
    }
  }

  /**
   * Fetch the Gmail original for quoting; outgoing HTML is sanitized by the MIME builder. A reply without its
   * history is not an acceptable fallback, so an unreachable original fails before any egress.
   */
  private async quotedGmailOriginal(
    gmail: ReturnType<typeof google.gmail>,
    reply: ReplyContext
  ): Promise<QuotedOriginal> {
    if (!reply.providerMessageId) {
      throw new DeliveryPreflightError(
        'REPLY_TARGET_UNAVAILABLE',
        'Reply target has no Google message reference for the quoted history',
        false
      )
    }
    let raw: string | null | undefined
    try {
      const response = await gmail.users.messages.get({
        userId: 'me',
        id: reply.providerMessageId,
        format: 'raw',
      })
      raw = response.data.raw
    } catch (error) {
      const status = Number(
        (error as { code?: unknown; response?: { status?: unknown } })?.response?.status ??
          (error as { code?: unknown })?.code
      )
      throw new DeliveryPreflightError(
        'REPLY_TARGET_UNAVAILABLE',
        'The original message for the quoted history could not be loaded from Gmail',
        ![400, 401, 403, 404, 410].includes(status),
        error
      )
    }
    if (!raw) {
      throw new DeliveryPreflightError(
        'REPLY_TARGET_UNAVAILABLE',
        'Gmail returned the original message without content for the quoted history',
        false
      )
    }
    let parsed
    try {
      parsed = await simpleParser(Buffer.from(raw, 'base64url'), { keepCidLinks: true })
    } catch (error) {
      throw new DeliveryPreflightError(
        'REPLY_TARGET_UNAVAILABLE',
        'The original message for the quoted history could not be read',
        false,
        error
      )
    }
    const text = typeof parsed.text === 'string' ? parsed.text : ''
    const html =
      typeof parsed.html === 'string' && parsed.html
        ? parsed.html
        : typeof parsed.textAsHtml === 'string' && parsed.textAsHtml
          ? parsed.textAsHtml
          : escapeHtml(text).replace(/\r?\n/g, '<br>\r\n')
    const firstSender = parsed.from?.value?.[0]
    const sender = firstSender?.address
      ? { name: firstSender.name || null, email: firstSender.address }
      : null
    const related = (parsed.attachments || [])
      .filter((part) => {
        const cid = (part.cid || part.contentId || '').replace(/^<|>$/g, '')
        return cid && html.includes(`cid:${cid}`)
      })
      .map((part) => ({
        contentId: (part.cid || part.contentId || '').replace(/^<|>$/g, ''),
        mime: part.contentType || 'application/octet-stream',
        filename: part.filename || null,
        bytes: part.content,
      }))
    return {
      attribution: quoteAttribution(parsed.date ?? null, sender),
      html,
      text,
      related,
    }
  }

  private async getAccountRecord(input: {
    accountId: string
    tenantId: string
    userId: string
    provider: 'google' | 'microsoft'
  }): Promise<IntegrationAccountRecord> {
    const account = await integrationAccountService.getActiveAccount(
      input.tenantId,
      input.userId,
      input.provider,
      input.accountId
    )
    if (!account) {
      throw new DeliveryPreflightError(
        'SENDER_REAUTH_REQUIRED',
        'Integration account not found',
        false
      )
    }
    if (!account.enabled_products.mail) {
      throw new DeliveryPreflightError(
        'SENDER_NOT_PERMITTED',
        'Mail is not enabled for this integration account',
        false
      )
    }
    return account
  }

  private assertSender(account: IntegrationAccountRecord, from: Address): void {
    if (!account.account_email || from.email !== account.account_email.trim().toLowerCase()) {
      throw new DeliveryPreflightError(
        'SENDER_NOT_PERMITTED',
        'Sender does not match the connected integration account',
        false
      )
    }
  }

  private async resolveAttachmentPayloads(
    input: any[],
    tenantId: string,
    userId: string
  ): Promise<Array<{ filename: string; mime: string; bytes: Buffer }>> {
    const attachments: Array<{ filename: string; mime: string; bytes: Buffer }> = []
    if (!Array.isArray(input)) return attachments

    const unavailable = (message: string) =>
      new DeliveryPreflightError('ATTACHMENT_UNAVAILABLE', message, false)
    const supabase = getSupabaseServiceClient()
    for (const item of input) {
      const assetId = String(item?.asset_id || '')
      if (!assetId) throw unavailable('Attachment asset ID is required')

      const asset = await this.db
        .selectFrom('assets')
        .select(['id', 'current_version'])
        .where('id', '=', assetId)
        .where('tenant_id', '=', tenantId)
        .where('owner_id', '=', userId)
        .where('status', '=', 'ready')
        .where('deleted_at', 'is', null)
        .where(internalToolBrokerResultExclusionPredicate('assets.id'))
        .executeTakeFirst()
      if (!asset) throw unavailable('Attachment is unavailable')

      const versionNumber = Number(item?.version || asset.current_version || 1)
      const version = await this.db
        .selectFrom('asset_versions')
        .select(['storage_bucket', 'storage_path', 'filename', 'mime'])
        .where('asset_id', '=', asset.id)
        .where('version_number', '=', versionNumber)
        .where('status', '=', 'ready')
        .where('deleted_at', 'is', null)
        .where(internalToolBrokerResultExclusionPredicate('asset_versions.asset_id'))
        .executeTakeFirst()

      if (!version) throw unavailable('Attachment is unavailable')

      const download = await supabase.storage
        .from(version.storage_bucket)
        .download(version.storage_path)
      // Storage may recover: a failed download is a bounded retry, not a lost attachment.
      if (download.error || !download.data) throw new Error('Attachment download failed')

      attachments.push({
        filename: item?.filename ? String(item.filename) : version.filename,
        mime: version.mime,
        bytes: Buffer.from(await download.data.arrayBuffer()),
      })
    }

    return attachments
  }

  private buildMimeMessage(input: BuildRfc822Input): string {
    return buildRfc822(input)
  }
}

export const outboundSendService = new OutboundSendService()
