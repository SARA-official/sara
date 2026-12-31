import * as emailMessageRepository from '../../../db/repositories/emailMessage'
import { readDraftCreationProofDetails, agentSessionScope } from '../../../db/repositories/agentSession'
import { enqueueOutboundSendDue } from '../../../queues'
import { UploadResourceQuotaError } from '../../UploadResourceLifecycleService'
import { ToolBrokerError } from '../../../toolbroker/errors/ToolBrokerError'
import type { MailRevisionCheck } from '../../../ai-employees/canonical/sources/mail-compose/revision'
import { syncOutboundSendNotification } from '../delivery/OutboundSendNotification'
import { readDraftProvenance, snapshotAuthor, snapshotReason, type DraftProvenance } from './draftProvenance'
import { forwardSubject, renderForwardBody } from './messageForward'
import { messageReplyFields, type ReplyKind } from './messageReply'
import { OUTBOUND_SENDER_PROVIDERS } from '../capabilities/senderState'
import { hasHumanSendClick } from '../delivery/HumanSendApproval'
import { AccountMailSignatureService } from '../AccountMailSignatureService'
import { applyDraftSignature, draftSignatureHtml, draftTextWithoutSignature, retainDraftSignatureMarker } from './draftSignature'
import { normalizeOutgoingEmailBody, textToEmailHtml } from '../emailHtml'
import { auditLogService, getRunTestProvenance } from '../../logging/AuditLogService'
import { createHash } from 'node:crypto'
import { sql, type Kysely, type Transaction } from 'kysely'
import {
  OutboundDraftContentSchema,
  type OutboundDraftContent,
  type DecisionOptionSet,
  type DecisionAlternative,
  type OutboundDraftCreate,
  type OutboundDraftPatch,
  type OutboundDeliveryErrorCode,
} from '@sara/contracts'
import { getDatabase, type Database, type OutboundDraftReviewComment } from '../../../config/database'
import { getDatabaseTenantContext } from '../../DatabaseTenantContext'
import { internalToolBrokerResultExclusionPredicate } from '../../../toolbroker/ToolBrokerPersistenceBudget'
import {
  integrationAccountService,
  type MailDraftAccountFailureReason,
  type MailDraftAccountReadiness,
} from '../../IntegrationAccountService'
import {
  outboundSendService,
  type DeleteMailboxDraftInput,
  type MailboxDraftProvider,
  type MailboxDraftProviderReference,
} from '../../OutboundSendService'
import { DeliveryPreflightError, ProviderDispatchError } from '../delivery/providerErrors'
import { OUTBOUND_SEND_UNDO_DELAY_MS } from '../delivery/retryPolicy'
import { evaluateOutboundGateForSender } from '../delivery/OutboundHardGateSettingService'
import { outboundGateMessage, normalizeOutboundMailboxAddress } from '../delivery/OutboundHardGate'
import { ownIdentityService } from '../../OwnIdentityService'
import { readDraftDecisionContexts, type DraftDecisionContext } from './OutboundDraftDecisionContext'
import {
  defaultIntegrationAccountService,
  type DefaultAccountResolution,
} from '../../DefaultIntegrationAccountService'

type Actor = { tenantId: string; userId: string }
type DraftRow = OutboundDraftContent & OutboundDraftReviewComment & {
  id: string
  tenant_id: string
  user_id: string
  version: number
  state: 'draft' | 'discarded' | 'queued'
  blocked_reason?: string | null
  created_at: Date
  updated_at: Date
  decision_options?: DecisionOptionSet | null
  provenance?: DraftProvenance
  /** Response/receipt metadata: the unchanged empty reply was reused. */
  reused_empty_reply?: boolean
  reply_sender_choice?: { schema: 'sara.owner-reply-sender.v1'; receiving_account_id: string;
    source_account_id: string; account_email: string; reason: 'receiving_account_cannot_send' }
}
type MailboxDraftFailureReason = OutboundDeliveryErrorCode | MailDraftAccountFailureReason
export type MailboxDraftAccountSelectionReason =
  | 'reply_mailbox'
  | 'explicit_user_selection'
  | 'stored_default'
  | 'only_draft_capable_account'
type MailboxDraftReceipt =
  | {
      state: 'attempt_started' | 'unknown'
      provider?: MailboxDraftProvider
      account_id: string
      account_email: string
      account_selection_reason?: MailboxDraftAccountSelectionReason
      id?: string
      reason?: MailboxDraftFailureReason
    }
  | {
      state: 'not_created'
      provider?: MailboxDraftProvider
      account_id: string
      account_email: string
      account_selection_reason?: MailboxDraftAccountSelectionReason
      reason?: MailboxDraftFailureReason
    }
  | {
      state: 'created'
      provider: MailboxDraftProvider
      account_id: string
      account_email: string
      account_selection_reason?: MailboxDraftAccountSelectionReason
      id: string
      provider_version?: string
      provider_etag?: string
    }
type MailboxDraftDiscard =
  | { state: 'removed' | 'already_absent' }
  | {
      state: 'failed'
      reason: MailboxDraftFailureReason | 'MAIL_DRAFT_MISSING_REFERENCE'
      mailbox_draft_state: 'remains' | 'unconfirmed'
      provider_status?: number
    }
type SaraDraftOperation = {
  schema: 'sara.draft-operation.v1'
  tenant_id: string; user_id: string; agent_id: string; session_id: string; run_id: string
}
type ComposerRevision = {
  schema: 'sara.mail-compose-revision.v1'; reason: string; request_hash: string; producer: 'mail.compose' | 'mail.composer'; prompt_id: string
  mode?: 'compose' | 'revise'; trace_id?: string; model?: string; provider?: string; context_budget?: unknown
  revision_check?: MailRevisionCheck
  draft_notices?: string[]
}
type DraftSnapshot = DraftRow & {
  composer_revision?: ComposerRevision
  run_test_provenance?: { run_origin: 'acceptance' | 'lane_test'; test_actor?: string }

  mailbox_draft?: MailboxDraftReceipt
  mailbox_draft_discard?: MailboxDraftDiscard
  sara_created_by?: SaraDraftOperation
  sara_operation?: SaraDraftOperation
  previous_version?: DraftRow
  revision_reason?: string
}
export type MailboxDraftCreateResult = {
  draft: DraftRow
  provider_draft: MailboxDraftProviderReference & {
    account_id: string
    account_email: string
  }
  account_selection_reason: MailboxDraftAccountSelectionReason | 'unknown'
  state: 'created' | 'replayed'
}
type Receipt = {
  operation: string
  payload_hash: string
  draft_id: string
  result_version: number
  result_snapshot: DraftSnapshot
  outbound_send_id: string | null
}

export class DraftError extends Error {
  constructor(
    readonly code: string,
    readonly statusCode: number,
    message: string,
    readonly details?: Record<string, unknown>
  ) {
    super(message)
  }
}

interface DefaultMailAccountResolver {
  resolveDefaultAccount(
    tenantId: string,
    userId: string,
    product: 'mail'
  ): Promise<DefaultAccountResolution>
  resolveStoredMailAccount(tenantId: string, userId: string): Promise<DefaultAccountResolution>
}

interface MailboxDraftTransport {
  createMailboxDraft(input: {
    tenantId: string
    userId: string
    requestId: string
    account: { id: string; provider: MailboxDraftProvider }
    draft: OutboundDraftContent
  }): Promise<MailboxDraftProviderReference>
  deleteMailboxDraft(input: DeleteMailboxDraftInput): Promise<'removed' | 'already_absent'>
}

const defaults: OutboundDraftContent = {
  source_account_id: null,
  to_addrs: [],
  cc_addrs: [],
  bcc_addrs: [],
  subject: '',
  body_text: null,
  body_html: null,
  reply_message_id: null,
  forward_message_id: null,
  thread_id: null,
  proposal_source_revision_id: null,
  contact_id: null,
  attachments: [],
}

function contentFrom(value: Record<string, unknown>): OutboundDraftContent {
  return normalizeOutgoingEmailBody(OutboundDraftContentSchema.parse(
    Object.fromEntries(
      Object.keys(defaults).map((key) => [
        key,
        value[key] === undefined ? defaults[key as keyof OutboundDraftContent] : value[key],
      ])
    )
  ))
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') {
    return `{${Object.entries(value)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
      .join(',')}}`
  }
  return JSON.stringify(value)
}

function fingerprint(operation: string, payload: unknown): string {
  return createHash('sha256').update(canonical({ operation, payload })).digest('hex')
}

function validSaraDraftPrincipal(actor: Actor, value: SaraDraftOperation | undefined): boolean {
  return Boolean(value && value.schema === 'sara.draft-operation.v1' &&
    value.tenant_id === actor.tenantId && value.user_id === actor.userId &&
    value.agent_id && value.session_id && value.run_id)
}

export class OutboundDraftService {
  private db = getDatabase()

  constructor(
    private readonly defaultMailAccountResolver: DefaultMailAccountResolver = defaultIntegrationAccountService,
    private readonly mailboxDraftTransport: MailboxDraftTransport = outboundSendService
  ) {}

  private saraOperation(actor: Actor): SaraDraftOperation | null {
    const identity = getDatabaseTenantContext()?.canonicalAgentOperation
    if (!identity) return null
    if (identity.tenantId !== actor.tenantId || identity.userId !== actor.userId)
      throw new DraftError('SARA_DRAFT_PRINCIPAL_MISMATCH', 403, 'Draft operation principal does not match its owner')
    return { schema: 'sara.draft-operation.v1', tenant_id: actor.tenantId, user_id: actor.userId, agent_id: identity.agentId,
      session_id: identity.sessionId, run_id: identity.runId }
  }

  private async assertSaraDraftAllowed(tx: Transaction<Database>, actor: Actor): Promise<void> {
    const identity = getDatabaseTenantContext()?.canonicalAgentOperation
    if (!identity) return
    this.saraOperation(actor)
    const { readProactiveOperationBindings } = await import('../../ProactivePolicy')
    const bindings = await readProactiveOperationBindings(tx, { tenantId: actor.tenantId, userId: actor.userId,
      toolName: 'email_draft_create', runtime: { sessionId: identity.sessionId, runId: identity.runId,
        chatThreadId: identity.threadId, chatTurnId: identity.turnId } })
    if (bindings.some(binding => binding.userId !== actor.userId))
      throw new DraftError('SARA_DRAFT_PRINCIPAL_MISMATCH', 403, 'Background draft owner is not the authenticated user')
    if (bindings.some(binding => binding.settings?.prepare_mail_drafts === false))
      throw new DraftError('PROACTIVE_MAIL_DRAFTS_DISABLED', 403,
        'Mail draft preparation is disabled in your Proactive settings. Use user_info_send to explain what needs a reply and why.')
  }

  /** Only server-written first-create evidence grants SARA write authority. */
  private async assertSaraCanPatch(tx: Transaction<Database>, actor: Actor, before: DraftRow): Promise<void> {
    if (!this.saraOperation(actor)) return
    const receipts = await sql<{ request_id: string; result_version: number; operation: string; result_snapshot: DraftSnapshot }>`
      SELECT request_id, result_version, operation, result_snapshot FROM public.outbound_draft_request
      WHERE tenant_id=${actor.tenantId}::uuid AND user_id=${actor.userId}::uuid
        AND draft_id=${before.id}::uuid AND operation IN ('create','patch')
      ORDER BY result_version, created_at, request_id
    `.execute(tx)
    const created = receipts.rows.find(row => row.operation === 'create')
    let saraCreated = validSaraDraftPrincipal(actor, created?.result_snapshot?.sara_created_by)
    if (!saraCreated && created) {
      // Older snapshots predate the server marker. Require the successful canonical tool's
      // exact draft/action receipt, bound to the first create request and owner journal entry.
      const history = await readDraftCreationProofDetails(agentSessionScope(actor.tenantId, tx), actor.userId, before.id, created.request_id)
      saraCreated = history.rows.some(row => {
        try {
          const stored = row.result_json as { tool_result?: unknown }
          const output = typeof stored?.tool_result === 'string' ? JSON.parse(stored.tool_result) : stored?.tool_result
          return output?.draft_id === before.id && output?.action_log_id === row.action_id
        } catch { return false }
      })
    }
    if (!saraCreated)
      throw new DraftError('SARA_DRAFT_NOT_OWNED', 403,
        'I can only change email drafts that I created. This draft has no verified SARA creator.',
        { draft_id: before.id, draft_version: before.version, draft_created_at: before.created_at.toISOString() })
    const current = [...receipts.rows].reverse().find(row => row.result_version === before.version)
    const currentIsSara = current && (validSaraDraftPrincipal(actor, current.result_snapshot?.sara_operation) ||
      current.operation === 'create' && current === created && saraCreated)
    if (!currentIsSara)
      throw new DraftError('SARA_DRAFT_HUMAN_EDITED', 409,
        'Your edited draft was preserved. Ask through user_info_send before changing it.',
        { draft_id: before.id, draft_version: before.version })
  }

  private async receipt(
    tx: Transaction<Database>,
    actor: Actor,
    requestId: string,
    operation: string,
    hash: string
  ): Promise<Receipt | null> {
    // The lock serializes concurrent requests sharing a request ID before the unique receipt is read.
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${actor.tenantId + actor.userId + requestId}, 0))`.execute(
      tx
    )
    const result = await sql<Receipt>`
      SELECT operation, payload_hash, draft_id, result_version, result_snapshot, outbound_send_id
      FROM public.outbound_draft_request
      WHERE tenant_id = ${actor.tenantId}::uuid AND user_id = ${actor.userId}::uuid
        AND request_id = ${requestId}::uuid
    `.execute(tx)
    const receipt = result.rows[0] ?? null
    if (receipt && (receipt.operation !== operation || receipt.payload_hash !== hash)) {
      throw new DraftError('REQUEST_ID_REUSED', 409, 'Request ID was used for different content')
    }
    return receipt
  }

  private async saveReceipt(
    tx: Transaction<Database>,
    actor: Actor,
    requestId: string,
    operation: string,
    hash: string,
    draft: DraftRow,
    sendId: string | null = null,
    snapshot: DraftSnapshot = draft
  ): Promise<void> {
    const saraOperation = this.saraOperation(actor)
    const testProvenance = getRunTestProvenance(actor.tenantId, actor.userId)
    const durableSnapshot: DraftSnapshot = { ...snapshot,
      ...(testProvenance ? { run_test_provenance: testProvenance } : {}),
      ...(saraOperation ? { sara_operation: saraOperation,
        ...(operation === 'create' ? { sara_created_by: saraOperation } : {}) } : {}) }
    await sql`
      INSERT INTO public.outbound_draft_request
        (tenant_id, user_id, request_id, operation, payload_hash, draft_id,
         result_version, result_snapshot, outbound_send_id)
      VALUES (${actor.tenantId}::uuid, ${actor.userId}::uuid, ${requestId}::uuid,
        ${operation}, ${hash}, ${draft.id}::uuid, ${draft.version},
        ${JSON.stringify(durableSnapshot)}::jsonb, ${sendId}::uuid)
    `.execute(tx)
    await auditLogService.logPrincipalMailProvenance(tx, {
      tenantId: actor.tenantId, tableName: 'outbound_draft', recordPk: draft.id,
    })
  }

  private async updateMailboxReceipt(
    actor: Actor,
    requestId: string,
    hash: string,
    draft: DraftRow,
    mailboxDraft: MailboxDraftReceipt
  ): Promise<void> {
    await this.db.transaction().execute(async (tx) => {
      let snapshotDraft = draft
      if (mailboxDraft.state === 'not_created') {
        const discarded = await sql<DraftRow>`
          UPDATE public.outbound_draft
          SET state = 'discarded', version = version + 1, updated_at = now()
          WHERE id = ${draft.id}::uuid AND tenant_id = ${actor.tenantId}::uuid
            AND user_id = ${actor.userId}::uuid AND state = 'draft'
            AND version = ${draft.version}
          RETURNING *
        `.execute(tx)
        // Preserve a concurrent owner edit instead of discarding a newer draft version.
        snapshotDraft = discarded.rows[0] ?? draft
      }
      const result = await sql`
        UPDATE public.outbound_draft_request
        SET result_version = ${snapshotDraft.version},
            result_snapshot = result_snapshot || ${JSON.stringify({ ...snapshotDraft, mailbox_draft: mailboxDraft })}::jsonb
        WHERE tenant_id = ${actor.tenantId}::uuid AND user_id = ${actor.userId}::uuid
          AND request_id = ${requestId}::uuid AND operation = 'create' AND payload_hash = ${hash}
      `.execute(tx)
      if (result.numAffectedRows === 0n) throw new Error('Mailbox draft receipt disappeared')
    })
  }

  private async getOwned(
    tx: Kysely<Database>,
    actor: Actor,
    draftId: string,
    lock = false
  ): Promise<DraftRow> {
    const result = await sql<DraftRow>`
      SELECT * FROM public.outbound_draft
      WHERE id = ${draftId}::uuid AND tenant_id = ${actor.tenantId}::uuid
        AND user_id = ${actor.userId}::uuid
      ${lock ? sql`FOR UPDATE` : sql``}
    `.execute(tx)
    if (!result.rows[0]) throw new DraftError('DRAFT_NOT_FOUND', 404, 'Draft not found')
    return result.rows[0]
  }

  private async sender(
    tx: Kysely<Database>,
    actor: Actor,
    accountId: string,
    allowDraftOnly = false
  ) {
    const account = await tx
      .selectFrom('integration_account')
      .select(['id', 'provider', 'account_email', 'status', 'enabled_products', 'capabilities'])
      .where('id', '=', accountId)
      .where('tenant_id', '=', actor.tenantId)
      .where('user_id', '=', actor.userId)
      .executeTakeFirst()
    if (
      !account ||
      account.status !== 'active' ||
      !account.provider || !OUTBOUND_SENDER_PROVIDERS.includes(account.provider) ||
      !account.account_email ||
      (!allowDraftOnly &&
        (account.enabled_products?.mail !== true || account.capabilities?.mail?.send === false))
    ) {
      throw new DraftError('SENDER_NOT_PERMITTED', 403, 'Sender account cannot send mail')
    }
    return account as typeof account & { provider: 'google' | 'microsoft'; account_email: string }
  }

  private readyDraftAccount(readiness: MailDraftAccountReadiness[], accountId: string) {
    const account = readiness.find((candidate) => candidate.account.id === accountId)
    if (!account) {
      throw new DraftError('SENDER_NOT_PERMITTED', 403, 'Sender account cannot create mail drafts')
    }
    if (account.eligible) return account.account
    if (account.reason === 'MAIL_DRAFT_PERMISSION_REQUIRED') {
      throw new DraftError(
        'MAIL_DRAFT_PERMISSION_REQUIRED',
        403,
        'Für dieses Konto fehlt die E-Mail-Berechtigung',
        { reason: account.reason, settings_path: '/settings/integrations#your-accounts' }
      )
    }
    if (account.reason === 'MAIL_DRAFT_CREDENTIAL_UNHEALTHY') {
      throw new DraftError(
        'MAIL_DRAFT_CREDENTIAL_UNHEALTHY',
        409,
        'Dieses Konto muss überprüft oder erneut verbunden werden',
        { reason: account.reason, settings_path: '/settings/integrations#your-accounts' }
      )
    }
    if (account.reason === 'MAIL_DRAFT_UNSUPPORTED') {
      throw new DraftError(
        'MAIL_DRAFT_UNSUPPORTED',
        409,
        'Dieses Konto kann keine E-Mail-Entwürfe erstellen',
        { reason: account.reason, settings_path: '/settings/integrations#your-accounts' }
      )
    }
    throw new DraftError(
      'MAIL_DRAFT_ACCOUNT_UNAVAILABLE',
      409,
      'Dieses Konto kann keine E-Mail-Entwürfe erstellen',
      { reason: account.reason, settings_path: '/settings/integrations#your-accounts' }
    )
  }

  private async assertAttachmentsAvailable(
    tx: Transaction<Database>,
    actor: Actor,
    attachments: OutboundDraftContent['attachments'],
    requireReady: boolean
  ): Promise<void> {
    for (const attachment of attachments) {
      const found = await tx
        .selectFrom('assets as a')
        .innerJoin('asset_versions as v', 'v.asset_id', 'a.id')
        .select(['v.id'])
        .where('a.id', '=', attachment.asset_id)
        .where('a.tenant_id', '=', actor.tenantId)
        .where('a.owner_id', '=', actor.userId)
        .where('a.deleted_at', 'is', null)
        .where('v.version_number', '=', attachment.version)
        .where('v.deleted_at', 'is', null)
        .$if(requireReady, (query) =>
          query.where('a.status', '=', 'ready').where('v.status', '=', 'ready')
        )
        .where(internalToolBrokerResultExclusionPredicate('a.id'))
        .executeTakeFirst()
      if (!found) {
        // Missing, foreign and internal-only assets deliberately share one answer.
        throw new DraftError('ATTACHMENT_UNAVAILABLE', 422, 'Attachment is not ready or authorized')
      }
    }
  }

  /** All SARA reply creators share the existing thread row as their transaction key.
   * Human HTTP creation stays owner-controlled; canonical SARA reuses the open reply.
   */
  private async lockDraftThread(tx: Transaction<Database>, actor: Actor, threadId: string | null) {
    if (!threadId) return
    const locked = await sql<{ id: string }>`SELECT id FROM public.email_thread
      WHERE tenant_id=${actor.tenantId}::uuid AND user_id=${actor.userId}::uuid AND id=${threadId}::uuid
      FOR UPDATE`.execute(tx)
    if (!locked.rows[0]) throw new DraftError('REPLY_TARGET_UNAVAILABLE', 422, 'Reply thread is unavailable')
    const identity = getDatabaseTenantContext()?.canonicalAgentOperation
    if (!identity) return
    if (identity.tenantId !== actor.tenantId || identity.userId !== actor.userId)
      throw new DraftError('PROACTIVE_DRAFT_PRINCIPAL_MISMATCH', 403, 'Draft operation principal does not match its owner')
    const existing = await emailMessageRepository.findOpenReplyDraft({ tenantId: actor.tenantId, trx: tx }, actor, threadId)
    if (existing.rows[0]) throw new DraftError('PROACTIVE_THREAD_DRAFT_EXISTS', 409,
      'There is already an unsent draft in this thread. No new draft was created.',
      { existing_draft_id: existing.rows[0].id, thread_id: threadId })
  }

  /** User-session composer entry: only a source message ID and kind are accepted. */
  async createFromMessage(actor: Actor, input: { message_id: string; kind: ReplyKind | 'forward'; request_id: string }): Promise<DraftRow> {
    const message = await emailMessageRepository.readComposerSourceMessage({ tenantId: actor.tenantId }, actor, input.message_id)
    if (!message || input.kind !== 'forward' && !message.thread_id)
      throw new DraftError('REPLY_TARGET_UNAVAILABLE', 422, 'Source message is unavailable')
    // Sender authorization, signature and actual persistence stay in the existing create owner.
    const account = await this.db.selectFrom('integration_account').select('account_email')
      .where('id', '=', message.source_account_id).where('tenant_id', '=', actor.tenantId)
      .where('user_id', '=', actor.userId).executeTakeFirst()
    if (!account?.account_email) throw new DraftError('SENDER_NOT_PERMITTED', 403, 'Receiving mail account is unavailable')
    if (input.kind === 'forward') {
      try { renderForwardBody({ body_text: '', body_html: null }, message) }
      catch { throw new DraftError('FORWARD_SOURCE_UNAVAILABLE', 422, 'Original mail headers or body are unavailable') }
      const attachments = await this.forwardAttachments(actor, message.id)
      return this.create(actor, { request_id: input.request_id, source_account_id: message.source_account_id,
        forward_message_id: message.id, subject: forwardSubject(message.subject), attachments })
    }
    let fields: ReturnType<typeof messageReplyFields>
    try { fields = messageReplyFields(message, account.account_email, input.kind) }
    catch { throw new DraftError('REPLY_INVALID', 422, 'Original mail has an invalid recipient envelope') }
    return this.create(actor, { ...fields, request_id: input.request_id,
      source_account_id: message.source_account_id, reply_message_id: message.id, thread_id: message.thread_id })
  }

  private async forwardAttachments(actor: Actor, messageId: string): Promise<OutboundDraftContent['attachments']> {
    const { rows } = await sql<{ asset_id: string | null; version: number | null; filename: string | null }>`
      SELECT asset.id AS asset_id, version.version_number AS version, attachment.filename
      FROM public.email_attachment AS attachment
      LEFT JOIN public.assets AS asset ON asset.id = attachment.asset_id
        AND asset.tenant_id = attachment.tenant_id AND asset.owner_id = attachment.user_id
        AND asset.status = 'ready' AND asset.deleted_at IS NULL
      LEFT JOIN public.asset_versions AS version ON version.asset_id = asset.id
        AND (version.id = attachment.asset_version_id OR (attachment.asset_version_id IS NULL
          AND version.version_number = asset.current_version))
        AND version.status = 'ready' AND version.deleted_at IS NULL
      WHERE attachment.email_message_id = ${messageId}::uuid
        AND attachment.tenant_id = ${actor.tenantId}::uuid AND attachment.user_id = ${actor.userId}::uuid
        AND attachment.deleted_at IS NULL AND attachment.superseded_by_attachment_id IS NULL AND attachment.is_inline = false
      ORDER BY attachment.created_at, attachment.id
    `.execute(this.db)
    if (rows.some(row => !row.asset_id || !row.version))
      throw new DraftError('ATTACHMENT_UNAVAILABLE', 422, 'An original attachment is not ready; no attachment was silently omitted')
    return rows.map(row => ({ asset_id: row.asset_id!, version: Number(row.version),
      ...(row.filename ? { filename: row.filename } : {}) }))
  }

  private async assertForwardSource(tx: Transaction<Database>, actor: Actor, content: OutboundDraftContent): Promise<void> {
    if (!content.forward_message_id) return
    if (content.reply_message_id || content.thread_id)
      throw new DraftError('FORWARD_INVALID', 422, 'A forward cannot also be a reply')
    const message = await emailMessageRepository.readForwardSourceEnvelope({ tenantId: actor.tenantId, trx: tx }, actor, content.forward_message_id)
    if (!message || !['google', 'microsoft'].includes(message.source_provider) || ['draft', 'deleted'].includes(message.provider_state ?? '')
        || message.source_provider === 'microsoft' && !message.provider_message_id)
      throw new DraftError('FORWARD_SOURCE_UNAVAILABLE', 422, 'Original forward message is unavailable')
    if (content.source_account_id && content.source_account_id !== message.source_account_id)
      throw new DraftError('FORWARD_ACCOUNT_MISMATCH', 409, 'Forward must use the account that owns the original message')
    content.source_account_id = message.source_account_id
  }

  private async assertReplyAccount(tx: Transaction<Database>, actor: Actor, messageId: string, accountId: string) {
    const reply = await emailMessageRepository.readReplySourceAccount({ tenantId: actor.tenantId, trx: tx }, actor, messageId)
    if (!reply?.source_account_id) throw new DraftError('REPLY_TARGET_UNAVAILABLE', 422, 'Reply target is unavailable')
    if (reply.source_account_id === accountId) return undefined
    if (!this.saraOperation(actor)) {
      try { await this.sender(tx, actor, reply.source_account_id) }
      catch (error) {
        if (!(error instanceof DraftError) || error.code !== 'SENDER_NOT_PERMITTED') throw error
        const selected = await this.sender(tx, actor, accountId)
        return { schema: 'sara.owner-reply-sender.v1' as const, receiving_account_id: reply.source_account_id,
          source_account_id: selected.id, account_email: selected.account_email, reason: 'receiving_account_cannot_send' as const }
      }
    }
    throw new DraftError('REPLY_ACCOUNT_MISMATCH', 409,
      'This reply belongs to the receiving account. Create a new message to send from another account.',
      { reason_code: 'reply_leaves_thread', source_account_id: reply.source_account_id })
  }

  /** Resolve the exact local draft without initializing settings or contacting a mailbox. */
  async prepareLocal(actor: Actor, db: Kysely<Database>, recipient: string, subject: string, body: string) {
    const resolution = await this.defaultMailAccountResolver.resolveDefaultAccount(actor.tenantId, actor.userId, 'mail')
    if (resolution.state !== 'available')
      throw new DraftError('DEFAULT_MAIL_ACCOUNT_REQUIRED', 409, 'Choose a default mail account.')
    const sender = await this.sender(db, actor, resolution.account.id)
    const input = { source_account_id: sender.id, to_addrs: [{ email: recipient }], subject, body_text: body }
    const signature = await new AccountMailSignatureService(db).get(actor, sender.id, { previewOnly: true })
    const content = applyDraftSignature(contentFrom(input), signature.body_html, true)
    return { input, sender: sender.account_email, body_text: content.body_text, body_html: content.body_html }
  }

  async create(actor: Actor, input: OutboundDraftCreate, expected?: {
    sender: string; body_text: string | null; body_html: string | null
  }): Promise<DraftRow> {
    this.saraOperation(actor)
    const hash = fingerprint('create', input)
    return this.db.transaction().execute(async (tx) => {
      await this.assertSaraDraftAllowed(tx, actor)
      const previous = await this.receipt(tx, actor, input.request_id, 'create', hash)
      if (previous) return previous.result_snapshot
      const content = contentFrom(input)
      this.saraOperation(actor)
      await this.assertForwardSource(tx, actor, content)
      let replySenderChoice: DraftRow['reply_sender_choice']
      if (content.reply_message_id) {
        const reply = await emailMessageRepository.readReplyThreadAccount({ tenantId: actor.tenantId, trx: tx }, actor, content.reply_message_id)
        if (!reply?.thread_id || !reply.source_account_id) throw new DraftError('REPLY_TARGET_UNAVAILABLE', 422, 'Reply target is unavailable')
        if (content.thread_id && content.thread_id !== reply.thread_id)
          throw new DraftError('REPLY_INVALID', 422, 'Reply thread does not match the selected message')
        content.thread_id = reply.thread_id
        if (!this.saraOperation(actor) && (!content.source_account_id || content.source_account_id === reply.source_account_id)) {
          try { await this.sender(tx, actor, reply.source_account_id) }
          catch (error) {
            if (!(error instanceof DraftError) || error.code !== 'SENDER_NOT_PERMITTED') throw error
            const fallback = await this.defaultMailAccountResolver.resolveDefaultAccount(actor.tenantId, actor.userId, 'mail')
            if (fallback.state !== 'available') throw new DraftError('DEFAULT_MAIL_ACCOUNT_REQUIRED', 409, 'Choose a default sending account')
            content.source_account_id = fallback.account.id
          }
        }
        content.source_account_id ??= reply.source_account_id
        replySenderChoice = await this.assertReplyAccount(tx, actor, content.reply_message_id, content.source_account_id)
      }
      if (!content.source_account_id) {
        const resolution = await this.defaultMailAccountResolver.resolveDefaultAccount(
          actor.tenantId,
          actor.userId,
          'mail'
        )
        if (resolution.state !== 'available') {
          throw new DraftError(
            'DEFAULT_MAIL_ACCOUNT_REQUIRED',
            409,
            'Choose a mail account. You can save your choice as the default in Personal Connections.',
            {
              action: 'choose_or_save_default',
              product: 'mail',
              state: resolution.state,
              settings_path: '/account/connections#default-accounts',
            }
          )
        }
        content.source_account_id = resolution.account.id
      }
      const sender = await this.sender(tx, actor, content.source_account_id)
      Object.assign(content, applyDraftSignature(content, (await new AccountMailSignatureService(tx).get(actor, content.source_account_id)).body_html, true))
      if (expected && (expected.sender !== sender.account_email || expected.body_text !== content.body_text ||
          expected.body_html !== content.body_html)) throw new DraftError('DRAFT_CHANGED', 409, 'The displayed draft changed.')
      await this.assertAttachmentsAvailable(tx, actor, content.attachments, false)
      await this.lockDraftThread(tx, actor, content.thread_id)
      // Reopen the same empty owner reply after a failed SARA request; never overwrite content.
      if (!this.saraOperation(actor) && content.reply_message_id && content.thread_id &&
          !draftTextWithoutSignature(content.body_text ?? '', content.body_html).trim() && !content.attachments.length) {
        const candidates = await sql<DraftRow>`SELECT * FROM public.outbound_draft
          WHERE tenant_id=${actor.tenantId}::uuid AND user_id=${actor.userId}::uuid
            AND source_account_id=${content.source_account_id}::uuid
            AND thread_id=${content.thread_id} AND reply_message_id=${content.reply_message_id}
            AND state='draft'
          ORDER BY created_at DESC,id DESC FOR UPDATE`.execute(tx)
        const existing = candidates.rows.find(row => !row.attachments.length &&
          !draftTextWithoutSignature(row.body_text ?? '', row.body_html).trim() && row.subject === content.subject &&
          (['to_addrs', 'cc_addrs', 'bcc_addrs'] as const).every(field =>
            JSON.stringify(row[field].map(address => [address.email, address.name ?? null])) ===
            JSON.stringify(content[field].map(address => [address.email, address.name ?? null]))))
        if (existing) {
          const reused = { ...existing, reused_empty_reply: true, ...(replySenderChoice ? { reply_sender_choice: replySenderChoice } : {}) }
          await this.saveReceipt(tx, actor, input.request_id, 'create', hash, existing, null, reused)
          return reused
        }
      }
      const result = await sql<DraftRow>`
        INSERT INTO public.outbound_draft
          (tenant_id, user_id, source_account_id, to_addrs, cc_addrs, bcc_addrs,
           subject, body_text, body_html, reply_message_id, thread_id, forward_message_id,
           proposal_source_revision_id, contact_id, attachments)
        VALUES (${actor.tenantId}::uuid, ${actor.userId}::uuid,
          ${content.source_account_id}::uuid, ${JSON.stringify(content.to_addrs)}::jsonb,
          ${JSON.stringify(content.cc_addrs)}::jsonb, ${JSON.stringify(content.bcc_addrs)}::jsonb,
          ${content.subject}, ${content.body_text}, ${content.body_html},
          ${content.reply_message_id}, ${content.thread_id}, ${content.forward_message_id ?? null}::uuid,
          ${content.proposal_source_revision_id}::uuid, ${content.contact_id}::uuid,
          ${JSON.stringify(content.attachments)}::jsonb)
        RETURNING *
      `.execute(tx)
      const draft = { ...result.rows[0]!, ...(replySenderChoice ? { reply_sender_choice: replySenderChoice } : {}) }
      await this.saveReceipt(tx, actor, input.request_id, 'create', hash, draft)
      return draft
    })
  }

  async createInMailbox(
    actor: Actor,
    input: OutboundDraftCreate
  ): Promise<MailboxDraftCreateResult> {
    this.saraOperation(actor)
    const hash = fingerprint('mailbox_create', input)
    const staged = await this.db.transaction().execute(async (tx) => {
      await this.assertSaraDraftAllowed(tx, actor)
      const previous = await this.receipt(tx, actor, input.request_id, 'create', hash)
      if (previous) return { kind: 'replay' as const, snapshot: previous.result_snapshot }

      const content = contentFrom(input as Record<string, unknown>)
      if (content.forward_message_id)
        throw new DraftError('FORWARD_USE_COMPOSER', 422, 'Create the forward in the shared composer')
      this.saraOperation(actor)
      if (!content.reply_message_id && content.thread_id) {
        throw new DraftError('REPLY_INVALID', 422, 'A reply thread requires a selected message')
      }

      let replyAccountId: string | null = null
      let accountSelectionReason: MailboxDraftAccountSelectionReason
      if (content.reply_message_id) {
        const reply = await emailMessageRepository.readMailboxDraftReplySource({ tenantId: actor.tenantId, trx: tx }, actor, content.reply_message_id)
        if (!reply || !reply.thread_id || !reply.source_account_id) {
          throw new DraftError('REPLY_TARGET_UNAVAILABLE', 422, 'Reply target is unavailable')
        }
        if (content.thread_id && content.thread_id !== reply.thread_id) {
          throw new DraftError(
            'REPLY_INVALID',
            422,
            'Reply thread does not match the selected message'
          )
        }
        content.thread_id = reply.thread_id
        replyAccountId = reply.source_account_id
        const fromAddress =
          reply.from_addr && typeof reply.from_addr === 'object' && !Array.isArray(reply.from_addr)
            ? (reply.from_addr as Record<string, unknown>)
            : {}
        const replyEmail =
          typeof reply.from_email_norm === 'string' && reply.from_email_norm.trim()
            ? reply.from_email_norm
            : typeof fromAddress.email === 'string'
              ? fromAddress.email
              : typeof fromAddress.address === 'string'
                ? fromAddress.address
                : null
        if (!replyEmail) {
          throw new DraftError('REPLY_TARGET_UNAVAILABLE', 422, 'Reply target is unavailable')
        }
        if (input.to_addrs === undefined) {
          try {
            content.to_addrs = OutboundDraftContentSchema.shape.to_addrs.parse([
              {
                email: replyEmail,
                name:
                  (typeof reply.from_name === 'string' && reply.from_name) ||
                  (typeof fromAddress.name === 'string' ? fromAddress.name : null),
              },
            ])
          } catch {
            throw new DraftError('REPLY_TARGET_UNAVAILABLE', 422, 'Reply target is unavailable')
          }
        }
        if (input.subject === undefined) {
          const replySubject = typeof reply.subject === 'string' ? reply.subject.trim() : ''
          content.subject = /^re\s*:/i.test(replySubject) ? replySubject : `Re: ${replySubject}`
        }
      }

      const readiness = await integrationAccountService.getMailDraftAccountReadiness(
        actor.tenantId,
        actor.userId
      )
      if (replyAccountId) {
        // The exact owner-authorized reply target determines its mailbox; client selection cannot
        // redirect a reply through another account.
        accountSelectionReason = 'reply_mailbox'
        content.source_account_id = replyAccountId
        this.readyDraftAccount(readiness, replyAccountId)
      } else if (content.source_account_id) {
        accountSelectionReason = 'explicit_user_selection'
        this.readyDraftAccount(readiness, content.source_account_id)
      } else {
        const resolution = await this.defaultMailAccountResolver.resolveStoredMailAccount(
          actor.tenantId,
          actor.userId
        )
        if (resolution.state === 'available') {
          accountSelectionReason = 'stored_default'
          content.source_account_id = resolution.account.id
          this.readyDraftAccount(readiness, content.source_account_id)
        } else if (resolution.state === 'unavailable') {
          throw new DraftError(
            'MAIL_DRAFT_DEFAULT_ACCOUNT_UNAVAILABLE',
            409,
            'The saved mail account is unavailable for draft creation',
            { settings_path: '/settings/integrations#your-accounts' }
          )
        } else {
          const accounts = readiness
            .filter((account) => account.eligible)
            .map(({ account }) => ({
              id: account.id,
              label: account.account_label,
              email: account.account_email,
              provider: account.provider,
            }))
          if (accounts.length === 0) {
            throw new DraftError(
              'MAIL_DRAFT_NO_CAPABLE_ACCOUNT',
              409,
              'No connected account can create email drafts',
              { settings_path: '/settings/integrations#your-accounts' }
            )
          }
          if (accounts.length > 1) {
            throw new DraftError(
              'MAIL_DRAFT_ACCOUNT_REQUIRED',
              409,
              'Choose a mail account before creating the provider draft',
              { action: 'choose_mail_account', accounts }
            )
          }
          content.source_account_id = accounts[0]!.id
          accountSelectionReason = 'only_draft_capable_account'
        }
      }

      if (content.attachments.length > 0) {
        throw new DraftError(
          'MAIL_DRAFT_ATTACHMENTS_UNSUPPORTED',
          422,
          'Attachments are not supported for mailbox draft creation'
        )
      }
      if (
        content.to_addrs.length === 0 ||
        !content.subject.trim() ||
        (!content.body_text?.trim() && !content.body_html?.trim())
      ) {
        throw new DraftError('DRAFT_INCOMPLETE', 422, 'Recipient, subject and body are required')
      }

      const account = await this.sender(tx, actor, content.source_account_id!, true)
      Object.assign(content, applyDraftSignature(content, (await new AccountMailSignatureService(tx).get(actor, content.source_account_id!)).body_html, true))
      await this.assertAttachmentsAvailable(tx, actor, content.attachments, false)
      await this.lockDraftThread(tx, actor, content.thread_id)
      const result = await sql<DraftRow>`
        INSERT INTO public.outbound_draft
          (tenant_id, user_id, source_account_id, to_addrs, cc_addrs, bcc_addrs,
           subject, body_text, body_html, reply_message_id, thread_id, forward_message_id,
           proposal_source_revision_id, contact_id, attachments)
        VALUES (${actor.tenantId}::uuid, ${actor.userId}::uuid,
          ${content.source_account_id}::uuid, ${JSON.stringify(content.to_addrs)}::jsonb,
          ${JSON.stringify(content.cc_addrs)}::jsonb, ${JSON.stringify(content.bcc_addrs)}::jsonb,
          ${content.subject}, ${content.body_text}, ${content.body_html},
          ${content.reply_message_id}, ${content.thread_id}, ${content.forward_message_id ?? null}::uuid,
          ${content.proposal_source_revision_id}::uuid, ${content.contact_id}::uuid,
          ${JSON.stringify(content.attachments)}::jsonb)
        RETURNING *
      `.execute(tx)
      const draft = result.rows[0]!
      const marker: MailboxDraftReceipt = {
        state: 'attempt_started',
        provider: account.provider,
        account_id: account.id,
        account_email: account.account_email,
        account_selection_reason: accountSelectionReason,
      }
      await this.saveReceipt(tx, actor, input.request_id, 'create', hash, draft, null, {
        ...draft,
        mailbox_draft: marker,
      })
      return { kind: 'staged' as const, draft, account, marker }
    })

    if (staged.kind === 'replay') {
      const marker = staged.snapshot.mailbox_draft
      if (marker?.state === 'created' && marker.id && marker.provider) {
        const draft = { ...staged.snapshot }
        delete draft.mailbox_draft
        return {
          draft,
          provider_draft: {
            id: marker.id,
            provider: marker.provider,
            account_id: marker.account_id,
            account_email: marker.account_email,
          },
          account_selection_reason: marker.account_selection_reason ?? 'unknown',
          state: 'replayed',
        }
      }
      if (marker?.state === 'not_created') {
        throw new DraftError(
          'MAIL_DRAFT_NOT_CREATED',
          409,
          'Der Entwurf wurde nicht erstellt. Sende einen neuen Auftrag, um es erneut zu versuchen.',
          { reason: marker.reason, draft_id: staged.snapshot.id }
        )
      }
      throw new DraftError(
        'MAIL_DRAFT_OUTCOME_UNKNOWN',
        409,
        'Provider draft creation may have completed; this request will not be repeated',
        {
          reason:
            marker && 'reason' in marker
              ? (marker.reason ?? 'PROVIDER_OUTCOME_UNKNOWN')
              : 'PROVIDER_OUTCOME_UNKNOWN',
          draft_id: staged.snapshot.id,
        }
      )
    }

    let providerDraft: MailboxDraftProviderReference
    try {
      providerDraft = await this.mailboxDraftTransport.createMailboxDraft({
        tenantId: actor.tenantId,
        userId: actor.userId,
        requestId: input.request_id,
        account: { id: staged.account.id, provider: staged.account.provider },
        draft: contentFrom(staged.draft as unknown as Record<string, unknown>),
      })
      if (providerDraft.provider !== staged.account.provider || !providerDraft.id) {
        throw new Error('Provider returned an invalid draft reference')
      }
      await this.updateMailboxReceipt(actor, input.request_id, hash, staged.draft, {
        state: 'created',
        provider: providerDraft.provider,
        id: providerDraft.id,
        provider_version: providerDraft.provider_version,
        provider_etag: providerDraft.provider_etag,
        account_id: staged.account.id,
        account_email: staged.account.account_email,
        account_selection_reason: staged.marker.account_selection_reason,
      })
    } catch (error) {
      const definitelyNotCreated =
        error instanceof DeliveryPreflightError ||
        (error instanceof ProviderDispatchError && !error.outcome.mayHaveBeenAccepted)
      const reason: MailboxDraftFailureReason =
        error instanceof DeliveryPreflightError
          ? error.code
          : error instanceof ProviderDispatchError
            ? error.outcome.mayHaveBeenAccepted
              ? 'PROVIDER_OUTCOME_UNKNOWN'
              : error.outcome.code
            : 'PROVIDER_OUTCOME_UNKNOWN'
      try {
        await this.updateMailboxReceipt(actor, input.request_id, hash, staged.draft, {
          state: definitelyNotCreated ? 'not_created' : 'unknown',
          provider: staged.account.provider,
          account_id: staged.account.id,
          account_email: staged.account.account_email,
          account_selection_reason: staged.marker.account_selection_reason,
          reason,
        })
      } catch {
        // The persisted attempt_started marker remains fail-closed if the receipt cannot be updated.
      }
      if (definitelyNotCreated) {
        throw new DraftError(
          'MAIL_DRAFT_NOT_CREATED',
          409,
          'Der Entwurf wurde nicht erstellt. Sende einen neuen Auftrag, um es erneut zu versuchen.',
          { reason }
        )
      }
      throw new DraftError(
        'MAIL_DRAFT_OUTCOME_UNKNOWN',
        409,
        'Provider draft creation may have completed; this request will not be repeated',
        { reason: 'PROVIDER_OUTCOME_UNKNOWN', draft_id: staged.draft.id }
      )
    }

    return {
      draft: staged.draft,
      provider_draft: {
        ...providerDraft,
        account_id: staged.account.id,
        account_email: staged.account.account_email,
      },
      account_selection_reason: staged.marker.account_selection_reason ?? 'unknown',
      state: 'created',
    }
  }

  private async readDecisionOptions<T extends DraftRow>(actor: Actor, rows: T[], db = this.db): Promise<T[]> {
    if (!rows.length) return rows
    const { rows: options } = await sql<DecisionOptionSet & { user_id: string; tenant_id: string }>`
      SELECT o.* FROM public.decision_option_set o
      JOIN public.outbound_draft d ON d.id=o.target_id AND d.tenant_id=o.tenant_id
        AND d.user_id=o.user_id AND d.version=o.target_version
      WHERE o.tenant_id=${actor.tenantId}::uuid AND o.user_id=${actor.userId}::uuid
        AND o.target_type='outbound_draft' AND o.target_id=ANY(${rows.map(row => row.id)}::uuid[])
    `.execute(db)
    return rows.map(row => {
      const stored = options.find(option => option.target_id === row.id && option.target_version === row.version)
      if (!stored) return { ...row, decision_options: null }
      const { tenant_id: _tenant, user_id: _user, ...option } = stored
      return { ...row, decision_options: { ...option, created_at: new Date(option.created_at).toISOString() } }
    })
  }

  async get(actor: Actor, draftId: string): Promise<DraftSnapshot> {
    return this.db.transaction().execute(async (tx) => {
      const [draft] = await this.readDecisionOptions(actor, [await this.getOwned(tx, actor, draftId)], tx)
      const result = await sql<{ result_snapshot: DraftSnapshot }>`
        SELECT result_snapshot FROM public.outbound_draft_request
        WHERE tenant_id = ${actor.tenantId}::uuid AND user_id = ${actor.userId}::uuid
          AND draft_id = ${draftId}::uuid AND operation = 'create'
          AND result_snapshot ? 'mailbox_draft'
        ORDER BY created_at DESC LIMIT 1
      `.execute(tx)
      const mailboxDraft = result.rows[0]?.result_snapshot.mailbox_draft
      const choice = (await sql<{ choice: DraftRow['reply_sender_choice'] }>`SELECT result_snapshot->'reply_sender_choice' AS choice
        FROM public.outbound_draft_request WHERE tenant_id=${actor.tenantId}::uuid AND user_id=${actor.userId}::uuid
          AND draft_id=${draftId}::uuid AND result_snapshot ? 'reply_sender_choice'
          AND result_snapshot->>'source_account_id'=${draft!.source_account_id}
        ORDER BY created_at DESC LIMIT 1`.execute(tx)).rows[0]?.choice
      const provenance = (await readDraftProvenance(tx, actor, [draftId])).get(draftId)
      return { ...draft!, ...(choice ? { reply_sender_choice: choice } : {}), ...(mailboxDraft ? { mailbox_draft: mailboxDraft } : {}), ...(provenance ? { provenance } : {}) }
    })
  }

  async list(actor: Actor, limit = 100, contactId?: string): Promise<DraftRow[]> {
    const result = await sql<DraftRow>`
      SELECT * FROM public.outbound_draft
      WHERE tenant_id = ${actor.tenantId}::uuid AND user_id = ${actor.userId}::uuid
        AND state = 'draft'
        ${contactId ? sql`AND contact_id = ${contactId}::uuid` : sql``}
      ORDER BY updated_at DESC, id DESC LIMIT ${Math.min(Math.max(limit, 1), 200)}
    `.execute(this.db)
    return this.readDecisionOptions(actor, result.rows)
  }

  /** Exact total and a compound keyset cursor; timestamp precision stays in Postgres. */
  async listPage(
    actor: Actor,
    input: { limit?: number; contactId?: string; cursor?: { updated_at: string; id: string } } = {}
  ): Promise<{ items: (DraftRow & { decision_context?: DraftDecisionContext })[]; total: number; next_cursor: string | null }> {
    const limit = Math.min(Math.max(input.limit ?? 100, 1), 200)
    const [page, count] = await Promise.all([
      sql<DraftRow & { page_cursor: string }>`
        SELECT *, json_build_object('updated_at', updated_at, 'id', id)::text AS page_cursor
        FROM public.outbound_draft
        WHERE tenant_id = ${actor.tenantId}::uuid AND user_id = ${actor.userId}::uuid
          AND state = 'draft'
          ${input.contactId ? sql`AND contact_id = ${input.contactId}::uuid` : sql``}
          ${input.cursor ? sql`AND (updated_at, id) < (${input.cursor.updated_at}::timestamptz, ${input.cursor.id}::uuid)` : sql``}
        ORDER BY updated_at DESC, id DESC LIMIT ${limit + 1}
      `.execute(this.db),
      sql<{ total: string }>`
        SELECT count(*)::text AS total FROM public.outbound_draft
        WHERE tenant_id = ${actor.tenantId}::uuid AND user_id = ${actor.userId}::uuid
          AND state = 'draft'
          ${input.contactId ? sql`AND contact_id = ${input.contactId}::uuid` : sql``}
      `.execute(this.db),
    ])
    const rows = await this.readDecisionOptions(actor, page.rows.slice(0, limit))
    const contexts = await readDraftDecisionContexts(this.db, actor, rows.map(row => row.id))
    const provenance = await readDraftProvenance(this.db, actor, rows.map(row => row.id))
    return {
      items: rows.map(({ page_cursor: _cursor, ...draft }) => ({ ...draft, decision_context: contexts.get(draft.id), provenance: provenance.get(draft.id) })),
      total: Number(count.rows[0]?.total ?? 0),
      next_cursor: page.rows.length > limit ? rows[rows.length - 1]!.page_cursor : null,
    }
  }

  async versions(actor: Actor, draftId: string, input: { limit?: number; cursor?: number }) {
    const current = await this.getOwned(this.db, actor, draftId)
    const limit = input.limit ?? 20
    const { rows } = await sql<{ result_version: number; result_snapshot: DraftSnapshot; created_at: Date }>`
      SELECT DISTINCT ON (result_version) result_version,result_snapshot,created_at
      FROM public.outbound_draft_request
      WHERE tenant_id=${actor.tenantId}::uuid AND user_id=${actor.userId}::uuid AND draft_id=${draftId}::uuid
        AND operation IN ('create','patch') AND (${input.cursor ?? null}::integer IS NULL OR result_version < ${input.cursor ?? null})
      ORDER BY result_version DESC,created_at DESC,request_id DESC LIMIT ${limit + 1}
    `.execute(this.db)
    const count = await sql<{ total: string }>`SELECT count(DISTINCT result_version)::text AS total
      FROM public.outbound_draft_request WHERE tenant_id=${actor.tenantId}::uuid AND user_id=${actor.userId}::uuid
        AND draft_id=${draftId}::uuid AND operation IN ('create','patch')`.execute(this.db)
    const page = rows.slice(0, limit)
    return { items: page.map(row => ({ version: row.result_version, author: snapshotAuthor(row.result_snapshot),
      reason: snapshotReason(row.result_snapshot), created_at: new Date(row.created_at).toISOString(),
      draft: row.result_snapshot })), total: Number(count.rows[0]?.total ?? 0),
      next_cursor: rows.length > limit ? String(page.at(-1)!.result_version) : null,
      current_version: current.version, coverage: 'stored_create_patch_receipts' as const }
  }

  async requestSaraRevision(actor: Actor, draftId: string, input: { expected_version: number; request_id: string; instruction: string }) {
    if (getDatabaseTenantContext()?.canonicalAgentOperation)
      throw new DraftError('REVISION_REQUIRES_HUMAN', 403, 'Only an explicit owner request may start a composer revision')
    const hash = fingerprint('composer_revision', { draftId, ...input })
    return this.db.transaction().execute(async tx => {
      const before = await this.getOwned(tx, actor, draftId)
      // Refuse concurrent work on this owned draft before waiting on the request receipt
      // or making a model call. The transaction releases this lock on every exit.
      const { rows: [admission] } = await sql<{ acquired: boolean }>`SELECT pg_try_advisory_xact_lock(
        hashtextextended(${`mail-composer-revise:${actor.tenantId}:${actor.userId}:${draftId}`}, 0)) AS acquired`.execute(tx)
      if (!admission?.acquired)
        throw new DraftError('DRAFT_REVISION_BUSY', 409, 'SARA is already revising this draft. Try again after that request completes.')
      // Completed request IDs still replay their exact canonical receipt without a paid call.
      const previous = await this.receipt(tx, actor, input.request_id, 'patch', hash)
      if (previous) return previous.result_snapshot
      if (before.state !== 'draft' || before.version !== input.expected_version)
        throw new DraftError('DRAFT_VERSION_CONFLICT', 409, 'Draft changed; reload before asking SARA')
      if (!before.to_addrs.length) throw new DraftError('DRAFT_INCOMPLETE', 422, 'Choose a recipient before asking SARA')
      const text = draftTextWithoutSignature(before.body_text ?? '', before.body_html)
      // Apply a recipient default only to a blank reply with the original sender-only
      // envelope. An owner's edited recipient list or existing written draft stays explicit.
      let replyDefaults: Pick<OutboundDraftContent, 'to_addrs' | 'cc_addrs'> | undefined
      if (before.reply_message_id && !text.trim() && before.cc_addrs.length === 0) {
        const original = await emailMessageRepository.readComposerReplyDefaults({ tenantId: actor.tenantId, trx: tx }, actor, before.reply_message_id)
        if (original?.account_email) {
          const roles = await ownIdentityService.getAddressRoles(actor.tenantId, actor.userId)
          const own = new Set([...roles].filter(([, role]) => role === 'own')
            .map(([email]) => normalizeOutboundMailboxAddress(email)).filter((email): email is string => email !== null))
          const receivingAddress = normalizeOutboundMailboxAddress(original.account_email)
          if (receivingAddress) own.add(receivingAddress)
          const hasOwn = (value: unknown) => (Array.isArray(value) ? value : []).some(item => {
            const email = normalizeOutboundMailboxAddress(item)
            return email !== null && own.has(email)
          })
          if (hasOwn(original.cc_addrs) && !hasOwn(original.to_addrs)) {
            const reply = messageReplyFields(original, original.account_email, 'reply')
            const sameDefault = before.to_addrs.length === reply.to_addrs.length && before.to_addrs.every((item, index) =>
              normalizeOutboundMailboxAddress(item.email) === normalizeOutboundMailboxAddress(reply.to_addrs[index]?.email))
            if (sameDefault) {
              const all = messageReplyFields(original, original.account_email, 'reply_all')
              replyDefaults = { to_addrs: all.to_addrs.filter(item => !own.has(normalizeOutboundMailboxAddress(item.email)!)),
                cc_addrs: all.cc_addrs.filter(item => !own.has(normalizeOutboundMailboxAddress(item.email)!)) }
              if (!replyDefaults.to_addrs.length) replyDefaults = undefined
            }
          }
        }
      }
      const recipients = replyDefaults ?? before
      const { previewMailCompose } = await import('../../../ai-employees/canonical/sources/mail-compose/compose')
      const composed = await previewMailCompose({ ...actor, recipient: recipients.to_addrs[0]!.email,
        additionalRecipients: [...recipients.to_addrs.slice(1), ...recipients.cc_addrs].map(address => address.email),
        subject: before.subject, reply_message_id: before.reply_message_id ?? before.forward_message_id ?? undefined,
        composer: true, mode: text.trim() ? 'revise' : 'compose', currentDraftText: text,
        outgoingAttachmentCount: before.attachments.length,
        checkAccess: async () => {
          const current = await this.getOwned(tx, actor, draftId)
          if (current.state !== 'draft' || current.version !== input.expected_version)
            throw new DraftError('DRAFT_VERSION_CONFLICT', 409, 'Your edited draft was preserved; reload before revising')
        },
        intent: input.instruction })
      const revision: ComposerRevision = {
        schema: 'sara.mail-compose-revision.v1', reason: input.instruction, request_hash: hash,
        producer: 'mail.composer', prompt_id: composed.prompt_id, mode: text.trim() ? 'revise' : 'compose',
        trace_id: composed.trace_id, model: composed.model, provider: composed.provider,
        context_budget: composed.context_budget, revision_check: composed.revision_check,
        draft_notices: composed.draft_notices,
      }
      if (composed.revision_check?.kept_previous) {
        // An unsuccessful shortening is a completed request, not a new text version.
        // Keep the stored plain text, HTML/signature and version byte-for-byte; the
        // same canonical receipt carries the visible notice and prevents paid replay.
        const current = await this.getOwned(tx, actor, draftId, true)
        if (current.state !== 'draft' || current.version !== input.expected_version)
          throw new DraftError('DRAFT_VERSION_CONFLICT', 409, 'Your edited draft was preserved; reload before revising')
        const unchanged: DraftSnapshot = { ...current, previous_version: current, composer_revision: revision }
        await this.saveReceipt(tx, actor, input.request_id, 'patch', hash, current, null, unchanged)
        return unchanged
      }
      await this.patch(actor, draftId, { expected_version: input.expected_version, request_id: input.request_id,
        subject: composed.subject, body_text: composed.body_text, body_html: textToEmailHtml(composed.body_text),
        ...replyDefaults }, revision, tx)
      // Return the SAME stored version/previous-version receipt on first delivery and replay.
      return (await this.receipt(tx, actor, input.request_id, 'patch', hash))!.result_snapshot
    }).catch(error => {
      // Internal backing has a tenant-wide concurrency quota, so even different drafts
      // can contend. Preserve the quota and expose only this exact conflict as busy.
      if (error instanceof UploadResourceQuotaError && error.limitKey === 'tool_broker.backing.concurrent_requests' ||
          error instanceof ToolBrokerError && error.safe_details?.limit_key === 'tool_broker.backing.concurrent_requests')
        throw new DraftError('DRAFT_REVISION_BUSY', 409, 'SARA is handling another request in this workspace. Try again when it completes.')
      throw error
    })
  }

  async patch(actor: Actor, draftId: string, input: OutboundDraftPatch, revision?: ComposerRevision, transaction?: Transaction<Database>): Promise<DraftRow> {
    this.saraOperation(actor)
    // A durable SARA tool replay reloads the current version before calling patch. Its
    // request identity/content stay the same; the optimistic fence belongs to first execution.
    const { expected_version: _fence, ...contentRequest } = input
    const hash = revision?.request_hash ?? fingerprint('patch', { draftId, ...(this.saraOperation(actor) ? contentRequest : input) })
    const apply = async (tx: Transaction<Database>) => {
      await this.assertSaraDraftAllowed(tx, actor)
      const previous = await this.receipt(tx, actor, input.request_id, 'patch', hash)
      if (previous) return previous.result_snapshot
      const before = await this.getOwned(tx, actor, draftId, true)
      if (before.state !== 'draft' || before.version !== input.expected_version) {
        throw new DraftError('DRAFT_VERSION_CONFLICT', 409, 'Draft changed; reload before saving')
      }
      await this.assertSaraCanPatch(tx, actor, before)
      if ('forward_message_id' in input && (input.forward_message_id ?? null) !== (before.forward_message_id ?? null))
        throw new DraftError('FORWARD_SOURCE_IMMUTABLE', 409, 'Open a new forward to select another original message')
      let selected: DecisionAlternative | undefined
      if (input.option_set_id !== undefined || input.alternative_index !== undefined) {
        if (this.saraOperation(actor)) throw new DraftError('OPTION_REQUIRES_HUMAN', 403, 'Only the owner may choose a draft alternative')
        if (!input.option_set_id || input.alternative_index === undefined || !Number.isInteger(input.alternative_index)
          || Object.keys(input).some(key => !['request_id', 'expected_version', 'option_set_id', 'alternative_index'].includes(key)))
          throw new DraftError('INVALID_DRAFT_OPTION', 400, 'Choose a stored alternative without client content')
        const { rows: [option] } = await sql<{ target_version: number; alternatives: DecisionAlternative[] }>`
          SELECT target_version,alternatives FROM public.decision_option_set
          WHERE id=${input.option_set_id}::uuid AND tenant_id=${actor.tenantId}::uuid
            AND user_id=${actor.userId}::uuid AND target_type='outbound_draft' AND target_id=${draftId}::uuid
        `.execute(tx)
        if (!option) throw new DraftError('DRAFT_OPTION_NOT_FOUND', 404, 'Draft alternative not found')
        if (option.target_version !== before.version) throw new DraftError('DRAFT_VERSION_CONFLICT', 409, 'Draft alternative belongs to another version')
        selected = option.alternatives[input.alternative_index]
        if (!selected) throw new DraftError('INVALID_DRAFT_OPTION', 400, 'Draft alternative index is invalid')
      }
      const content = contentFrom({ ...before, ...input, ...('body_text' in input && !('body_html' in input) ? { body_html: null } : {}), ...(selected ? { subject: selected.subject, body_text: selected.body_text, body_html: null } : {}) })
      this.saraOperation(actor)
      await this.assertForwardSource(tx, actor, content)
      let replySenderChoice: DraftRow['reply_sender_choice']
      if (content.source_account_id) {
        if (content.reply_message_id)
          replySenderChoice = await this.assertReplyAccount(tx, actor, content.reply_message_id, content.source_account_id)
        await this.sender(tx, actor, content.source_account_id)
        const changedAccount = content.source_account_id !== before.source_account_id
        const signature = await new AccountMailSignatureService(tx).get(actor, content.source_account_id)
        const previousSignature = draftSignatureHtml(before.body_html)
        if (selected || ('body_text' in input && !('body_html' in input))) {
          content.body_text = draftTextWithoutSignature(content.body_text ?? '', before.body_html)
          content.body_html = null
        } else if (content.body_html !== null) {
          content.body_html = retainDraftSignatureMarker(content.body_html, before.body_html)
        }
        Object.assign(content, applyDraftSignature(content,
          !changedAccount && previousSignature !== null ? previousSignature : signature.body_html, changedAccount))
      }
      await this.assertAttachmentsAvailable(tx, actor, content.attachments, false)
      const result = await sql<DraftRow>`
        UPDATE public.outbound_draft SET
          source_account_id = ${content.source_account_id}::uuid,
          to_addrs = ${JSON.stringify(content.to_addrs)}::jsonb,
          cc_addrs = ${JSON.stringify(content.cc_addrs)}::jsonb,
          bcc_addrs = ${JSON.stringify(content.bcc_addrs)}::jsonb,
          subject = ${content.subject}, body_text = ${content.body_text}, body_html = ${content.body_html},
          reply_message_id = ${content.reply_message_id}, thread_id = ${content.thread_id},
          forward_message_id = ${content.forward_message_id ?? null}::uuid,
          proposal_source_revision_id = ${content.proposal_source_revision_id}::uuid,
          contact_id = ${content.contact_id}::uuid,
          attachments = ${JSON.stringify(content.attachments)}::jsonb,
          version = version + 1, updated_at = now()
        WHERE id = ${draftId}::uuid AND tenant_id = ${actor.tenantId}::uuid
          AND user_id = ${actor.userId}::uuid AND state = 'draft'
          AND version = ${input.expected_version}
        RETURNING *
      `.execute(tx)
      const draft = { ...result.rows[0]!, ...(replySenderChoice ? { reply_sender_choice: replySenderChoice } : {}) }
      await this.saveReceipt(tx, actor, input.request_id, 'patch', hash, draft, null, {
        ...draft, previous_version: before,
        ...(revision ? { composer_revision: revision } : {}),
        ...(this.saraOperation(actor) ? { revision_reason: 'new facts in thread/calendar' } : {}),
      })
      return draft
    }
    return transaction ? apply(transaction) : this.db.transaction().execute(apply)
  }

  /** B may annotate an owned draft without changing the content version approved by the user. */
  async setReviewComment(actor: Actor, draftId: string, comment: string): Promise<DraftRow> {
    const identity = getDatabaseTenantContext()?.canonicalAgentOperation
    if (!identity)
      throw new DraftError('DRAFT_REVIEW_COMMENT_FORBIDDEN', 403, 'Only the background B principal may review drafts')
    this.saraOperation(actor)
    if (typeof comment !== 'string' || !comment.trim())
      throw new DraftError('DRAFT_REVIEW_COMMENT_EMPTY', 422, 'A review comment is required')
    return this.db.transaction().execute(async (tx) => {
      const { verifiedProactiveOperationPrincipal } = await import('../../ProactivePolicy')
      if (!await verifiedProactiveOperationPrincipal(tx, actor.tenantId, identity.agentId, identity))
        throw new DraftError('DRAFT_REVIEW_COMMENT_FORBIDDEN', 403, 'Only the background B principal may review drafts')
      const before = await this.getOwned(tx, actor, draftId, true)
      if (before.state !== 'draft')
        throw new DraftError('DRAFT_VERSION_CONFLICT', 409, 'Only an open draft may receive a review comment')
      const result = await sql<DraftRow>`
        UPDATE public.outbound_draft SET
          review_comment = ${comment}, review_comment_author = 'system_b', review_comment_at = now()
        WHERE id = ${draftId}::uuid AND tenant_id = ${actor.tenantId}::uuid
          AND user_id = ${actor.userId}::uuid AND state = 'draft'
        RETURNING *
      `.execute(tx)
      if (!result.rows[0]) throw new DraftError('DRAFT_NOT_FOUND', 404, 'Draft not found')
      return result.rows[0]
    })
  }

  private async discardMailboxCopy(
    tx: Transaction<Database>, actor: Actor, draftId: string
  ): Promise<MailboxDraftDiscard | undefined> {
    const created = await sql<{ result_snapshot: DraftSnapshot }>`
      SELECT result_snapshot FROM public.outbound_draft_request
      WHERE tenant_id = ${actor.tenantId}::uuid AND user_id = ${actor.userId}::uuid
        AND draft_id = ${draftId}::uuid AND operation = 'create'
      ORDER BY result_version, created_at, request_id LIMIT 1
    `.execute(tx)
    const snapshot = created.rows[0]?.result_snapshot
    if (!validSaraDraftPrincipal(actor, snapshot?.sara_created_by)) return
    const copy = snapshot?.mailbox_draft
    if (!copy || copy.state === 'not_created') return
    if (copy.state !== 'created' || !copy.id || copy.account_id !== snapshot?.source_account_id) return {
      state: 'failed', reason: 'MAIL_DRAFT_MISSING_REFERENCE', mailbox_draft_state: 'unconfirmed',
    }

    try {
      const state = await this.mailboxDraftTransport.deleteMailboxDraft({ ...actor, draft: copy })
      return { state }
    } catch (error) {
      const outcome = error instanceof ProviderDispatchError ? error.outcome : undefined
      const reason = error instanceof DeliveryPreflightError ? error.code : outcome?.code ?? 'PROVIDER_OUTCOME_UNKNOWN'
      return {
        state: 'failed', reason,
        mailbox_draft_state: error instanceof DeliveryPreflightError || outcome?.mayHaveBeenAccepted === false
          ? 'remains' : 'unconfirmed',
        ...(outcome?.httpStatus != null ? { provider_status: outcome.httpStatus } : {}),
      }
    }
  }

  async discard(
    actor: Actor,
    draftId: string,
    input: { expected_version: number; request_id: string }
  ): Promise<DraftRow & { mailbox_draft_discard?: MailboxDraftDiscard }> {
    const hash = fingerprint('discard', { draftId, ...input })
    const snapshot = await this.db.transaction().execute(async (tx) => {
      const previous = await this.receipt(tx, actor, input.request_id, 'discard', hash)
      if (previous) return previous.result_snapshot
      const before = await this.getOwned(tx, actor, draftId, true)
      if (before.state !== 'draft' || before.version !== input.expected_version) {
        throw new DraftError(
          'DRAFT_VERSION_CONFLICT',
          409,
          'Draft changed; reload before discarding'
        )
      }
      const result = await sql<DraftRow>`
        UPDATE public.outbound_draft SET state = 'discarded', version = version + 1,
          updated_at = now()
        WHERE id = ${draftId}::uuid RETURNING *
      `.execute(tx)
      const draft = result.rows[0]!
      // The row lock serializes discard with patch and send. Save the provider outcome in the
      // same receipt so request replays return it without issuing another provider operation.
      const mailboxDiscard = await this.discardMailboxCopy(tx, actor, draftId)
      const snapshot: DraftSnapshot = mailboxDiscard ? { ...draft, mailbox_draft_discard: mailboxDiscard } : draft
      await this.saveReceipt(tx, actor, input.request_id, 'discard', hash, draft, null, snapshot)
      return snapshot
    })
    const mailboxDiscard = snapshot.mailbox_draft_discard
    if (mailboxDiscard?.state === 'failed') {
      const message = mailboxDiscard.mailbox_draft_state === 'remains'
        ? 'The draft was discarded in SARA. The mailbox draft remains.'
        : 'The draft was discarded in SARA. The mailbox draft may still be present.'
      throw new DraftError('MAILBOX_DRAFT_DISCARD_FAILED', 502, message, {
        draft_id: snapshot.id, state: snapshot.state, version: snapshot.version,
        reason: mailboxDiscard.reason, mailbox_draft_discard: mailboxDiscard,
      })
    }
    return snapshot
  }

  async send(
    actor: Actor,
    draftId: string,
    input: { expected_version: number; request_id: string }
  ): Promise<{ id: string; draft_id: string; status: 'queued' }> {
    if (!hasHumanSendClick({ ...actor, draftId, requestId: input.request_id })) {
      console.warn(JSON.stringify({ event: 'outbound.blocked', tenant_id: actor.tenantId,
        user_id: actor.userId, draft_id: draftId, reason_code: 'human_click_required' }))
      throw new DraftError('OUTBOUND_BLOCKED', 403, 'A human user-session send click is required', {
        reason_code: 'human_click_required',
      })
    }
    let holdUntil: Date | string | undefined
    const hash = fingerprint('send', { draftId, ...input })
    const queued = await this.db.transaction().execute(async (tx) => {
      const previous = await this.receipt(tx, actor, input.request_id, 'send', hash)
      if (previous?.outbound_send_id) {
        return { id: previous.outbound_send_id, draft_id: draftId, status: 'queued' as const }
      }
      const draft = await this.getOwned(tx, actor, draftId, true)
      if (draft.state !== 'draft' || draft.version !== input.expected_version) {
        throw new DraftError('DRAFT_VERSION_CONFLICT', 409, 'Draft changed; reload before sending')
      }
      if (
        !draft.source_account_id ||
        !draft.subject.trim() ||
        !draft.to_addrs.length ||
        (!draft.body_text && !draft.body_html)
      ) {
        throw new DraftError(
          'DRAFT_INCOMPLETE',
          422,
          'Sender, recipient, subject and body are required'
        )
      }
      const profile = await tx.selectFrom('user_profiles').select('paragraph_spacing')
        .where('tenant_id', '=', actor.tenantId).where('user_id', '=', actor.userId).executeTakeFirst()
      const spacing = profile?.paragraph_spacing === 'none' ? 0 : profile?.paragraph_spacing === 'large' ? 16 : 8
      // Freeze the selected spacing into the approved body, before the immutable send hash.
      const content = normalizeOutgoingEmailBody(contentFrom(draft), spacing)
      const gate = await evaluateOutboundGateForSender(tx, {
        ...actor, recipients: { to: content.to_addrs, cc: content.cc_addrs, bcc: content.bcc_addrs },
        initiatedBy: 'human_click', approvalMatches: true, sessionClick: true,
      })
      if (!gate.allowed) {
        console.warn(JSON.stringify({ event: 'outbound.blocked', draft_id: draftId,
          tenant_id: actor.tenantId, reason_code: gate.reason_code,
          at_vienna: new Date().toLocaleString('de-AT', { timeZone: 'Europe/Vienna' }) }))
        throw new DraftError('OUTBOUND_BLOCKED', 409, outboundGateMessage(gate), {
          reason_code: gate.reason_code, offending: gate.offending,
        })
      }
      const account = await this.sender(tx, actor, draft.source_account_id)
      await this.assertForwardSource(tx, actor, content)
      if (content.reply_message_id || content.thread_id) {
        if (!content.reply_message_id || !content.thread_id) {
          throw new DraftError(
            'REPLY_INVALID',
            422,
            'Reply message and thread must be selected together'
          )
        }
        const reply = await emailMessageRepository.readSendReplyTarget({ tenantId: actor.tenantId, trx: tx }, actor, content.reply_message_id, content.thread_id, account.id)
        if (!reply) throw new DraftError('REPLY_INVALID', 422, 'Reply target is unavailable')
      }
      await this.assertAttachmentsAvailable(tx, actor, content.attachments, true)
      // Confirm OAuth health before creating the immutable outbound job.
      const credentialAccount = await integrationAccountService.getActiveAccount(
        actor.tenantId,
        actor.userId,
        account.provider,
        account.id
      )
      if (!credentialAccount) {
        throw new DraftError(
          'SENDER_RECONNECT_REQUIRED',
          409,
          'Reconnect sender account before sending'
        )
      }
      try {
        await integrationAccountService.getValidAccessToken(credentialAccount)
      } catch {
        throw new DraftError(
          'SENDER_RECONNECT_REQUIRED',
          409,
          'Reconnect sender account before sending'
        )
      }
      const result = await sql<{ id: string; next_retry_at: Date | string }>`
        INSERT INTO public.outbound_send
          (tenant_id, user_id, source_account_id, provider, from_addr,
           to_addrs, cc_addrs, bcc_addrs, subject, body_text, body_html, attachments,
           send_status, draft_id, draft_version, request_id, reply_message_id, thread_id, forward_message_id,
           next_retry_at, initiated_by)
        VALUES (${actor.tenantId}::uuid, ${actor.userId}::uuid, ${account.id}::uuid,
          ${account.provider}, ${JSON.stringify({ email: account.account_email })}::jsonb,
          ${JSON.stringify(content.to_addrs)}::jsonb, ${JSON.stringify(content.cc_addrs)}::jsonb,
          ${JSON.stringify(content.bcc_addrs)}::jsonb, ${content.subject.trim()},
          ${content.body_text}, ${content.body_html}, ${JSON.stringify(content.attachments)}::jsonb,
          'queued', ${draftId}::uuid, ${draft.version}, ${input.request_id}::uuid,
          ${content.reply_message_id}::uuid, ${content.thread_id}::uuid, ${content.forward_message_id ?? null}::uuid,
          clock_timestamp() + ${OUTBOUND_SEND_UNDO_DELAY_MS} * interval '1 millisecond', 'human_click')
        RETURNING id, next_retry_at
      `.execute(tx)
      holdUntil = result.rows[0]!.next_retry_at
      const sendId = result.rows[0]!.id
      // Same transaction and locked draft as the click: the hash binds the exact frozen
      // envelope, body, attachment versions, reply target, and actor. No caller-supplied hash.
      await sql`
        UPDATE public.outbound_send AS message
        SET approval_hash = public.outbound_send_approval_hash(message)
        WHERE id = ${sendId}::uuid AND tenant_id = ${actor.tenantId}::uuid
          AND user_id = ${actor.userId}::uuid AND initiated_by = 'human_click'
      `.execute(tx)
      const updated = await sql<DraftRow>`
        UPDATE public.outbound_draft SET state = 'queued', version = version + 1,
          subject = ${content.subject.trim()}, body_text = ${content.body_text}, body_html = ${content.body_html},
          blocked_reason = NULL, updated_at = now() WHERE id = ${draftId}::uuid RETURNING *
      `.execute(tx)
      await this.saveReceipt(tx, actor, input.request_id, 'send', hash, updated.rows[0]!, sendId)
      return { id: sendId, draft_id: draftId, status: 'queued' as const }
    })
    if (holdUntil) await enqueueOutboundSendDue({ ...actor, sendId: queued.id, holdUntil })
    await syncOutboundSendNotification({ ...actor, sendId: queued.id })
    return queued
  }
}

export const outboundDraftService = new OutboundDraftService()
