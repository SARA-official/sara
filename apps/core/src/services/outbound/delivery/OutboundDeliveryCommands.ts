import { enqueueOutboundSendDue } from '../../../queues'
import { hasHumanOutboundControl, type HumanOutboundAction } from './HumanSendApproval'

import { syncOutboundSendNotification } from './OutboundSendNotification'
import { OUTBOUND_SEND_UNDO_DELAY_MS } from './retryPolicy'
import { sql, type Kysely } from 'kysely'
import type {
  OutboundCommandAvailability,
  OutboundCommandReason,
  OutboundSendListRead,
  OutboundSendReconcile,
  OutboundSendStatusRead,
} from '@sara/contracts'
import { getDatabase, type Database } from '../../../config/database'
import { guestAccessService } from '../../GuestAccessService'
import { outboundGateMessage } from './OutboundHardGate'
import { evaluateOutboundGateForSender } from './OutboundHardGateSettingService'
import {
  OUTBOUND_MAX_TOTAL_ATTEMPTS,
  OutboundSendCommandError,
  outboundSendService,
  type OutboundSendService,
} from '../../OutboundSendService'
import {
  getOutboundDeliverySchema,
  outboundSchemaBinding,
  type OutboundDeliverySchema,
} from '../schema/outboundDeliverySchema'

type Actor = { tenantId: string; userId: string }

/** One `outbound_send` row as read here, with its draft link and late-acceptance evidence. */
export interface OutboundSendRow {
  id: string
  draft_id: string | null
  draft_version: number | null
  send_status: OutboundSendStatusRead['state']
  provider: string
  from_addr: unknown
  to_addrs: unknown
  cc_addrs: unknown
  bcc_addrs: unknown
  subject: string
  attachments: unknown
  created_at: Date | string
  updated_at: Date | string
  sent_at: Date | string | null
  cancelled_at?: Date | string | null
  retry_count: number
  next_retry_at: Date | string | null
  retry_eligible: boolean
  provider_reference: string | null
  provider_result?: Record<string, unknown> | null
  last_error: Record<string, unknown> | null
  reconciliation_evidence?: Record<string, unknown> | null
  draft_state: string | null
  draft_current_version: number | null
  late_reference: string | null
  late_completed_at: Date | string | null
  late_seen: boolean
}

/** A human may re-queue these failures once the automatic policy has ended. */
const HUMAN_RETRYABLE_CODES = new Set([
  'SENDER_REAUTH_REQUIRED',
  'RECONCILED_NOT_SENT',
  'PROVIDER_RATE_LIMITED',
])

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  const date = value instanceof Date ? value : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

function addresses(value: unknown): Array<{ email: string; name: string | null }> {
  if (!Array.isArray(value)) return []
  return value
    .map((item) => ({
      email: String((item as { email?: unknown })?.email ?? ''),
      name:
        typeof (item as { name?: unknown })?.name === 'string'
          ? ((item as { name: string }).name as string)
          : null,
    }))
    .filter((item) => item.email)
}

function available(): OutboundCommandAvailability {
  return { available: true, reason_code: null }
}

function unavailable(reason: OutboundCommandReason): OutboundCommandAvailability {
  return { available: false, reason_code: reason }
}

/**
 * Whether the draft still belongs to this send: the draft is `queued` at exactly the version the
 * send moved it to. Once the draft was handed back for editing (reopen or cancel), the old send
 * must not be retried, or two sends of one draft could go out.
 */
function draftStillBound(row: OutboundSendRow): boolean {
  if (!row.draft_id) return true
  return (
    row.draft_state === 'queued' &&
    row.draft_version !== null &&
    row.draft_current_version === row.draft_version + 1
  )
}

export function presentOutboundSend(
  row: OutboundSendRow,
  schema: OutboundDeliverySchema,
  now: number = Date.now()
): OutboundSendStatusRead {
  const state = row.send_status
  const error = row.last_error
  const errorCode = typeof error?.code === 'string' ? error.code : null
  const cancelSchema = schema.cancelledStatus && schema.cancelledAt && schema.draftVersionOnce
  const cancellable = state === 'queued' || (state === 'failed' && row.retry_eligible)
  const cancel = !cancellable
    ? unavailable('not_cancellable')
    : cancelSchema
      ? available()
      : unavailable('schema_pending')

  const reconcile =
    state !== 'delivery_unknown'
      ? unavailable('not_unknown')
      : schema.reconciliationEvidence
        ? available()
        : unavailable('schema_pending')

  const terminalFailure = state === 'failed' && !row.retry_eligible
  const humanRetryable =
    state === 'delivery_unknown' ||
    (terminalFailure &&
      (error?.retryable === true || (errorCode !== null && HUMAN_RETRYABLE_CODES.has(errorCode))))
  let retry: OutboundCommandAvailability
  if (!humanRetryable) retry = unavailable('not_retryable')
  else if (row.retry_count >= OUTBOUND_MAX_TOTAL_ATTEMPTS)
    retry = unavailable('retry_limit_reached')
  else if (!draftStillBound(row)) retry = unavailable('draft_changed')
  else if (state === 'delivery_unknown' && !schema.reconciliationEvidence) {
    retry = unavailable('schema_pending')
  } else retry = available()

  let reopen: OutboundCommandAvailability
  if (!terminalFailure || !row.draft_id) reopen = unavailable('not_reopenable')
  else if (!draftStillBound(row)) reopen = unavailable('draft_changed')
  else if (!schema.draftVersionOnce) reopen = unavailable('schema_pending')
  else reopen = available()

  const attachments = Array.isArray(row.attachments) ? row.attachments : []
  return {
    id: row.id,
    draft_id: row.draft_id,
    draft_version: row.draft_version,
    state,
    provider: row.provider,
    sender: addresses([row.from_addr])[0] ?? null,
    recipients: {
      to: addresses(row.to_addrs),
      cc: addresses(row.cc_addrs),
      bcc: addresses(row.bcc_addrs),
    },
    subject: row.subject,
    attachments: attachments.map((item) => ({
      asset_id: String((item as { asset_id?: unknown })?.asset_id ?? ''),
      version:
        typeof (item as { version?: unknown })?.version === 'number'
          ? ((item as { version: number }).version as number)
          : null,
      filename:
        typeof (item as { filename?: unknown })?.filename === 'string'
          ? ((item as { filename: string }).filename as string)
          : null,
    })),
    created_at: iso(row.created_at)!,
    updated_at: iso(row.updated_at)!,
    sent_at: iso(row.sent_at),
    cancelled_at: iso(row.cancelled_at ?? null),
    attempts: row.retry_count,
    next_retry_at: iso(row.next_retry_at),
    server_time: new Date(now).toISOString(),
    undo: { hold_until: state === 'queued' ? iso(row.next_retry_at) : null,
      remaining_ms: state === 'queued' && iso(row.next_retry_at)
        ? Math.max(0, Date.parse(iso(row.next_retry_at)!) - now) : 0 },
    retry_eligible: row.retry_eligible,
    provider_reference: row.provider_reference,
    warnings: Array.isArray(row.provider_result?.warnings)
      ? [...new Set(row.provider_result.warnings.filter((warning): warning is string => typeof warning === 'string' && Boolean(warning.trim())))]
      : [],
    post_send_pending: state === 'sent' &&
      typeof row.provider_result?.mailbox_draft_cleanup === 'object' &&
      row.provider_result.mailbox_draft_cleanup !== null &&
      (row.provider_result.mailbox_draft_cleanup as Record<string, unknown>).state === 'pending',
    error: error
      ? {
          code: errorCode ?? 'PREFLIGHT_FAILED',
          message: typeof error.message === 'string' ? error.message : '',
          retry_after_seconds:
            typeof error.retry_after_seconds === 'number' ? error.retry_after_seconds : null,
          http_status: typeof error.http_status === 'number' ? error.http_status : null,
        }
      : null,
    late_acceptance: row.late_seen
      ? { provider_reference: row.late_reference, completed_at: iso(row.late_completed_at) }
      : null,
    reconciliation: row.reconciliation_evidence ?? null,
    commands: {
      cancel,
      reconcile,
      retry: { ...retry, duplicate_risk: state === 'delivery_unknown' },
      reopen,
    },
    binding: outboundSchemaBinding(schema),
  }
}

/**
 * Human commands on one frozen send: read, cancel before the claim, reconcile an uncertain
 * delivery, retry explicitly, or hand the draft back for editing. Every command is scoped to the
 * authenticated tenant and user; nothing here contacts a provider.
 */
export class OutboundDeliveryCommands {
  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly sends: Pick<OutboundSendService, 'reconcileUnknown'> = outboundSendService
  ) {}

  private async requireHumanControl(actor: Actor, sendId: string, action: HumanOutboundAction): Promise<void> {
    if (!hasHumanOutboundControl({ ...actor, sendId, action }))
      throw new OutboundSendCommandError('OUTBOUND_HUMAN_COMMAND_REQUIRED', 403,
        'Only an explicit user-session action may change this send', { reason_code: 'human_command_required' })
    if (await guestAccessService.mailLimit(actor.userId, this.db) === 'all') return
    // A stand-in who may write to the user's own addresses only handles only those sends.
    const [row] = await this.readRows(this.db, actor, { sendId })
    const gate = row && await evaluateOutboundGateForSender(this.db, {
      ...actor, recipients: { to: row.to_addrs, cc: row.cc_addrs ?? [], bcc: row.bcc_addrs ?? [] },
      initiatedBy: 'human_click', approvalMatches: true, sessionClick: true,
    })
    if (gate && !gate.allowed && gate.reason_code === 'recipient_not_own')
      throw new OutboundSendCommandError('OUTBOUND_BLOCKED', 409, outboundGateMessage(gate), { reason_code: gate.reason_code })
  }

  private schema(): Promise<OutboundDeliverySchema> {
    return getOutboundDeliverySchema(this.db)
  }

  private async readRows(
    executor: Kysely<Database>,
    actor: Actor,
    filter: {
      sendId?: string
      contactId?: string
      states?: readonly OutboundSendStatusRead['state'][]
      limit?: number
      offset?: number
    },
    lock = false
  ): Promise<OutboundSendRow[]> {
    const limit = Math.max(1, Math.min(filter.limit ?? 1, 200))
    const offset = Math.max(0, Math.floor(filter.offset ?? 0))
    const result = await sql<OutboundSendRow>`
      SELECT s.*, d.state AS draft_state, d.version AS draft_current_version,
        late.provider_reference AS late_reference, late.completed_at AS late_completed_at,
        (late.send_id IS NOT NULL) AS late_seen
      FROM public.outbound_send s
      LEFT JOIN public.outbound_draft d
        ON d.id = s.draft_id AND d.tenant_id = s.tenant_id AND d.user_id = s.user_id
      LEFT JOIN LATERAL (
        SELECT a.send_id, a.provider_reference, a.completed_at
        FROM public.outbound_send_attempt a
        WHERE a.send_id = s.id AND a.outcome = 'accepted_late'
        ORDER BY a.attempt_number DESC LIMIT 1
      ) late ON true
      WHERE s.tenant_id = ${actor.tenantId}::uuid AND s.user_id = ${actor.userId}::uuid
        ${filter.sendId ? sql`AND s.id = ${filter.sendId}::uuid` : sql``}
        ${filter.contactId ? sql`AND d.contact_id = ${filter.contactId}::uuid` : sql``}
        ${filter.states?.length ? sql`AND s.send_status::text IN (${sql.join(filter.states.map((state) => sql`${state}`))})` : sql``}
      ORDER BY s.created_at DESC, s.id DESC
      LIMIT ${limit}
      ${offset ? sql`OFFSET ${offset}` : sql``}
      ${lock ? sql`FOR UPDATE OF s` : sql``}
    `.execute(executor)
    return result.rows
  }

  private async one(
    executor: Kysely<Database>,
    actor: Actor,
    sendId: string,
    lock = false
  ): Promise<OutboundSendRow> {
    const row = (await this.readRows(executor, actor, { sendId }, lock))[0]
    if (!row) throw new OutboundSendCommandError('SEND_NOT_FOUND', 404, 'Send not found')
    return row
  }

  async status(actor: Actor, sendId: string): Promise<OutboundSendStatusRead> {
    const schema = await this.schema()
    return presentOutboundSend(await this.one(this.db, actor, sendId), schema)
  }

  /**
   * Newest first. `total` is exact for the state filter and `counts` holds the exact number per
   * state, so a truncated page says how much it leaves out. `offset` pages on (`next_cursor`).
   */
  async listForContact(
    actor: Actor,
    contactId: string,
    limit = 20,
    options: { states?: readonly OutboundSendStatusRead['state'][]; offset?: number } = {}
  ): Promise<OutboundSendListRead> {
    const schema = await this.schema()
    const pageSize = Math.max(1, Math.min(limit, 200))
    const offset = Math.max(0, Math.floor(options.offset ?? 0))
    // Page and counts come from one snapshot, so the total always describes the page shown.
    const { rows, grouped } = await this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => ({
        rows: await this.readRows(trx, actor, {
          contactId,
          states: options.states,
          limit: pageSize + 1,
          offset,
        }),
        grouped: await sql<{ state: OutboundSendStatusRead['state']; total: string }>`
          SELECT s.send_status::text AS state, count(*)::text AS total FROM public.outbound_send s
          JOIN public.outbound_draft d
            ON d.id = s.draft_id AND d.tenant_id = s.tenant_id AND d.user_id = s.user_id
          WHERE s.tenant_id = ${actor.tenantId}::uuid AND s.user_id = ${actor.userId}::uuid
            AND d.contact_id = ${contactId}::uuid
          GROUP BY s.send_status
        `.execute(trx),
      }))
    const counts: OutboundSendListRead['counts'] = {
      queued: 0,
      sending: 0,
      sent: 0,
      failed: 0,
      delivery_unknown: 0,
      blocked: 0,
      cancelled: 0,
    }
    for (const row of grouped.rows) {
      if (row.state in counts) counts[row.state] = Number(row.total)
    }
    const total = (options.states?.length ? [...new Set(options.states)] : Object.keys(counts))
      .map((state) => counts[state as keyof typeof counts] ?? 0)
      .reduce((sum, value) => sum + value, 0)
    return {
      items: rows.slice(0, pageSize).map((row) => presentOutboundSend(row, schema)),
      total,
      counts,
      next_cursor: rows.length > pageSize ? String(offset + pageSize) : null,
    }
  }

  /**
   * Cancels a send that no worker has claimed. The conditional update and the claim's
   * `FOR UPDATE SKIP LOCKED` exclude each other: whichever locks the row first wins, and a claimed
   * send (`sending`) is never cancelled. The draft goes back to editing at a new version.
   */
  async cancel(actor: Actor, sendId: string): Promise<OutboundSendStatusRead> {
    await this.requireHumanControl(actor, sendId, 'cancel')
    const schema = await this.schema()
    if (!(schema.cancelledStatus && schema.cancelledAt && schema.draftVersionOnce)) {
      throw new OutboundSendCommandError(
        'CANCEL_NOT_AVAILABLE',
        409,
        'Cancelling is not available until the outbound schema update is applied',
        { reason_code: 'schema_pending', ...outboundSchemaBinding(schema) }
      )
    }
    await this.db.transaction().execute(async (tx) => {
      const cancelled = await sql<{
        id: string
        draft_id: string | null
        draft_version: number | null
      }>`
        UPDATE public.outbound_send
        SET send_status = 'cancelled', cancelled_at = now(), next_retry_at = NULL,
            retry_eligible = false, updated_at = now()
        WHERE id = ${sendId}::uuid AND tenant_id = ${actor.tenantId}::uuid
          AND user_id = ${actor.userId}::uuid
          AND (send_status = 'queued' OR (send_status = 'failed' AND retry_eligible = true))
        RETURNING id, draft_id, draft_version
      `.execute(tx)
      const row = cancelled.rows[0]
      if (!row) {
        const current = await this.one(tx, actor, sendId)
        if (current.send_status === 'cancelled') return
        throw new OutboundSendCommandError(
          'SEND_NOT_CANCELLABLE',
          409,
          'This send was already claimed for delivery or has finished',
          { reason_code: 'not_cancellable', state: current.send_status }
        )
      }
      if (row.draft_id && row.draft_version !== null) {
        await sql`
          UPDATE public.outbound_draft SET state = 'draft', version = version + 1, updated_at = now()
          WHERE id = ${row.draft_id}::uuid AND tenant_id = ${actor.tenantId}::uuid
            AND user_id = ${actor.userId}::uuid AND state = 'queued'
            AND version = ${row.draft_version + 1}
        `.execute(tx)
      }
    })
    await syncOutboundSendNotification({ ...actor, sendId })
    return this.status(actor, sendId)
  }

  async reconcile(
    actor: Actor,
    sendId: string,
    input: OutboundSendReconcile
  ): Promise<OutboundSendStatusRead> {
    await this.requireHumanControl(actor, sendId, 'reconcile')
    await this.sends.reconcileUnknown({
      tenant_id: actor.tenantId,
      user_id: actor.userId,
      actor_id: actor.userId,
      send_id: sendId,
      resolution: input.resolution,
      evidence: input.evidence,
    })
    await syncOutboundSendNotification({ ...actor, sendId })
    return this.status(actor, sendId)
  }

  /**
   * Re-queues the same frozen message on explicit request. After an uncertain delivery the caller
   * must acknowledge that the recipient may receive it twice; that decision is stored as evidence.
   */
  async retry(
    actor: Actor,
    sendId: string,
    input: { acknowledge_duplicate_risk?: boolean }
  ): Promise<OutboundSendStatusRead> {
    await this.requireHumanControl(actor, sendId, 'retry')
    const schema = await this.schema()
    const holdUntil = await this.db.transaction().execute(async (tx) => {
      const row = await this.one(tx, actor, sendId, true)
      const presented = presentOutboundSend(row, schema)
      if (!presented.commands.retry.available) {
        throw new OutboundSendCommandError(
          presented.commands.retry.reason_code === 'schema_pending'
            ? 'RETRY_NOT_AVAILABLE'
            : 'SEND_NOT_RETRYABLE',
          409,
          'This send cannot be retried',
          { reason_code: presented.commands.retry.reason_code, state: row.send_status }
        )
      }
      if (row.send_status === 'delivery_unknown') {
        if (input.acknowledge_duplicate_risk !== true) {
          throw new OutboundSendCommandError(
            'DUPLICATE_RISK_NOT_ACKNOWLEDGED',
            422,
            'The provider may already hold this message; confirm the duplicate risk to send again'
          )
        }
        const evidence = {
          resolution: 'retry_requested',
          acknowledged_duplicate_risk: true,
          previous_error_code: presented.error?.code ?? null,
          resolved_by: actor.userId,
          resolved_at: new Date().toISOString(),
        }
        const updated = await sql<{ next_retry_at: Date | string }>`
          UPDATE public.outbound_send
          SET send_status = 'queued', retry_eligible = false,
              next_retry_at = clock_timestamp() + ${OUTBOUND_SEND_UNDO_DELAY_MS} * interval '1 millisecond',
              last_error = ${JSON.stringify({
                code: 'MANUAL_RETRY_AFTER_UNKNOWN',
                message: 'Sent again after an uncertain delivery, on explicit request',
                retry_after_seconds: null,
                http_status: null,
                retryable: false,
              })}::jsonb,
              reconciliation_evidence = ${JSON.stringify(evidence)}::jsonb,
              updated_at = now()
          WHERE id = ${sendId}::uuid AND send_status = 'delivery_unknown'
          RETURNING next_retry_at
        `.execute(tx)
        return updated.rows[0]?.next_retry_at
      }
      const updated = await sql<{ next_retry_at: Date | string }>`
        UPDATE public.outbound_send
        SET send_status = 'queued', retry_eligible = false,
              next_retry_at = clock_timestamp() + ${OUTBOUND_SEND_UNDO_DELAY_MS} * interval '1 millisecond',
            last_error = NULL, updated_at = now()
        WHERE id = ${sendId}::uuid AND send_status = 'failed' AND retry_eligible = false
        RETURNING next_retry_at
      `.execute(tx)
      return updated.rows[0]?.next_retry_at
    })
    if (holdUntil) await enqueueOutboundSendDue({ ...actor, sendId, holdUntil })
    await syncOutboundSendNotification({ ...actor, sendId })
    return this.status(actor, sendId)
  }

  /** Hands a terminally failed send's draft back for editing; the failed send stays as history. */
  async reopenDraft(
    actor: Actor,
    sendId: string
  ): Promise<{ draft_id: string; draft_version: number; send: OutboundSendStatusRead }> {
    await this.requireHumanControl(actor, sendId, 'reopen')
    const schema = await this.schema()
    const draft = await this.db.transaction().execute(async (tx) => {
      const row = await this.one(tx, actor, sendId, true)
      const presented = presentOutboundSend(row, schema)
      if (!presented.commands.reopen.available || !row.draft_id || row.draft_version === null) {
        throw new OutboundSendCommandError(
          presented.commands.reopen.reason_code === 'schema_pending'
            ? 'REOPEN_NOT_AVAILABLE'
            : 'SEND_NOT_REOPENABLE',
          409,
          'The draft of this send cannot be reopened',
          { reason_code: presented.commands.reopen.reason_code, state: row.send_status }
        )
      }
      const updated = await sql<{ id: string; version: number }>`
        UPDATE public.outbound_draft SET state = 'draft', version = version + 1, updated_at = now()
        WHERE id = ${row.draft_id}::uuid AND tenant_id = ${actor.tenantId}::uuid
          AND user_id = ${actor.userId}::uuid AND state = 'queued'
          AND version = ${row.draft_version + 1}
        RETURNING id, version
      `.execute(tx)
      if (!updated.rows[0]) {
        throw new OutboundSendCommandError(
          'SEND_NOT_REOPENABLE',
          409,
          'The draft changed; reload it',
          { reason_code: 'draft_changed' }
        )
      }
      return updated.rows[0]
    })
    await syncOutboundSendNotification({ ...actor, sendId })
    return {
      draft_id: draft.id,
      draft_version: draft.version,
      send: await this.status(actor, sendId),
    }
  }
}

export const outboundDeliveryCommands = new OutboundDeliveryCommands()
