import { sql, type Kysely } from 'kysely'
import type {
  OutboundAttachmentCandidate,
  OutboundAttachmentCandidatesRead,
  OutboundAttachmentCandidatesQuery,
  OutboundCapabilitiesRead,
  OutboundCapabilityReason,
} from '@sara/contracts'
import { getDatabase, type Database } from '../../../config/database'
import { createHeartbeatHealthStore } from '../../../heartbeat/healthStore'
import { internalToolBrokerResultExclusionPredicate } from '../../../toolbroker/ToolBrokerPersistenceBudget'
import { OUTBOUND_DRAIN_LANE } from '../delivery/OutboundSendDrain'
import { getOutboundDeliverySchema, outboundSchemaBinding } from '../schema/outboundDeliverySchema'
import { OUTBOUND_SENDER_PROVIDERS, senderState, type OutboundSenderRow } from './senderState'

export { senderState } from './senderState'

/** Evaluate only an account already known to be active for mail. */
export function mailboxSendPathUnavailable(account: Omit<OutboundSenderRow, 'provider'> & { provider: string | null }): boolean {
  const provider = account.provider
  return provider === 'imap' || provider !== null && OUTBOUND_SENDER_PROVIDERS.includes(provider) &&
    senderState({ ...account, provider }) !== 'ready'
}

type Actor = { tenantId: string; userId: string }
type AttachmentState = OutboundAttachmentCandidate['state']

/** A heartbeat record older than this does not prove that anything drains the queue. */
export const OUTBOUND_DRAIN_FRESHNESS_MS = 10 * 60_000

const PROCESSING_STATUSES = new Set(['uploading', 'uploaded', 'processing', 'ingesting'])

interface SenderRow extends OutboundSenderRow {
  id: string
  account_label: string | null
}

export function attachmentState(
  assetStatus: string | null,
  versionStatus: string | null
): AttachmentState {
  if (assetStatus === 'ready' && versionStatus === 'ready') return 'ready'
  if (
    (assetStatus !== null && PROCESSING_STATUSES.has(assetStatus)) ||
    (versionStatus !== null && PROCESSING_STATUSES.has(versionStatus))
  ) {
    if (assetStatus !== 'failed' && versionStatus !== 'failed') return 'processing'
  }
  return 'unavailable'
}

function likePattern(search: string): string {
  return `%${search.replace(/[\\%_]/g, (char) => `\\${char}`)}%`
}

/** Display metadata only: never substitute an internal record handle for a file name. */
export function attachmentDisplayTitle(title: string | null, filename: string | null): string {
  const human = (value: string | null) => {
    const text = value?.trim()
    return text && !/^(?:art_[a-z0-9_-]+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:\.[a-z0-9]{1,10})?$/i.test(text) ? text : null
  }
  return human(title) ?? human(filename) ?? 'Untitled file'
}

type LatestTick = {
  finished_at: Date
  lanes: Array<{ lane: string; status?: string }>
} | null

/**
 * Core's answer to "may this user compose and send here, and if not, why". The browser renders
 * it; it never derives sendability from a connected provider on its own.
 */
export class OutboundCapabilityService {
  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly latestTick: () => Promise<LatestTick> = () =>
      createHeartbeatHealthStore(db).getLatestTick()
  ) {}

  private async deliveryState(now: number): Promise<OutboundCapabilitiesRead['delivery']> {
    let tick: LatestTick = null
    try {
      tick = await this.latestTick()
    } catch {
      tick = null
    }
    const observedAt = tick ? new Date(tick.finished_at) : null
    if (!tick || !observedAt || now - observedAt.getTime() > OUTBOUND_DRAIN_FRESHNESS_MS) {
      return {
        automatic: 'inactive',
        reason_code: 'no_recent_heartbeat',
        observed_at: observedAt ? observedAt.toISOString() : null,
      }
    }
    const lane = tick.lanes.find((item) => item.lane === OUTBOUND_DRAIN_LANE)
    if (lane?.status === 'ran') {
      return { automatic: 'active', reason_code: null, observed_at: observedAt.toISOString() }
    }
    return {
      automatic: 'inactive',
      reason_code: lane?.status === 'failed' ? 'drain_failing' : 'drain_not_enabled',
      observed_at: observedAt.toISOString(),
    }
  }

  private async draftRead(
    actor: Actor,
    draftId: string
  ): Promise<OutboundCapabilitiesRead['draft']> {
    const drafts = await sql<{
      id: string
      version: number
      state: 'draft' | 'discarded' | 'queued'
      attachments: Array<{ asset_id: string; version: number }> | null
    }>`
      SELECT id, version, state, attachments FROM public.outbound_draft
      WHERE id = ${draftId}::uuid AND tenant_id = ${actor.tenantId}::uuid
        AND user_id = ${actor.userId}::uuid
    `.execute(this.db)
    const draft = drafts.rows[0]
    if (!draft) return null
    const attachments = Array.isArray(draft.attachments) ? draft.attachments : []
    const states: NonNullable<OutboundCapabilitiesRead['draft']>['attachments'] = []
    for (const attachment of attachments) {
      // Same ownership predicate as the send check: only the caller's own, undeleted asset.
      const found = await sql<{ asset_status: string | null; version_status: string | null }>`
        SELECT a.status::text AS asset_status, v.status::text AS version_status
        FROM public.assets a
        LEFT JOIN public.asset_versions v
          ON v.asset_id = a.id AND v.version_number = ${attachment.version}
          AND v.deleted_at IS NULL
        WHERE a.id = ${attachment.asset_id}::uuid AND a.tenant_id = ${actor.tenantId}::uuid
          AND a.owner_id = ${actor.userId}::uuid AND a.deleted_at IS NULL
          AND ${internalToolBrokerResultExclusionPredicate('a.id')}
      `.execute(this.db)
      const row = found.rows[0]
      states.push({
        asset_id: attachment.asset_id,
        version: attachment.version,
        state: row ? attachmentState(row.asset_status, row.version_status) : 'unavailable',
      })
    }
    return { id: draft.id, version: draft.version, state: draft.state, attachments: states }
  }

  async read(
    actor: Actor,
    input: { contactId?: string; draftId?: string },
    now: number = Date.now()
  ): Promise<OutboundCapabilitiesRead> {
    const tables = await sql<{ ready: boolean }>`
      SELECT to_regclass('public.outbound_draft') IS NOT NULL
        AND to_regclass('public.outbound_send') IS NOT NULL AS ready
    `.execute(this.db)
    const outboundReady = tables.rows[0]?.ready === true
    const schema = await getOutboundDeliverySchema(this.db)

    let composeReason: OutboundCapabilityReason | null = outboundReady
      ? null
      : 'outbound_unavailable'
    if (!composeReason && input.contactId) {
      const contact = await sql<{ deleted_at: Date | null }>`
        SELECT deleted_at FROM public.contact
        WHERE id = ${input.contactId}::uuid AND tenant_id = ${actor.tenantId}::uuid
      `.execute(this.db)
      const row = contact.rows[0]
      if (!row) composeReason = 'contact_not_found'
      else if (row.deleted_at) composeReason = 'contact_in_trash'
    }

    const senderRows = await sql<SenderRow>`
      SELECT id, provider::text AS provider, account_email, account_label, status,
             enabled_products, capabilities
      FROM public.integration_account
      WHERE tenant_id = ${actor.tenantId}::uuid AND user_id = ${actor.userId}::uuid
        AND provider::text IN (${sql.join(OUTBOUND_SENDER_PROVIDERS)})
      ORDER BY is_primary DESC, created_at, id
    `.execute(this.db)
    const senders = senderRows.rows.map((row) => ({
      account_id: row.id,
      provider: row.provider as 'google' | 'microsoft',
      address: row.account_email ? { email: row.account_email.trim().toLowerCase() } : null,
      label: row.account_label || null,
      state: senderState(row),
    }))

    const draft = outboundReady && input.draftId ? await this.draftRead(actor, input.draftId) : null

    let sendReason: OutboundCapabilityReason | null = composeReason
    if (!sendReason && !senders.some((sender) => sender.state === 'ready')) {
      sendReason = senders.some((sender) => sender.state === 'reauth_required')
        ? 'sender_reauth_required'
        : 'no_sender_account'
    }
    if (!sendReason && draft) {
      if (draft.state !== 'draft') sendReason = 'draft_not_editable'
      else if (draft.attachments.some((item) => item.state === 'unavailable')) {
        sendReason = 'attachment_unavailable'
      } else if (draft.attachments.some((item) => item.state === 'processing')) {
        sendReason = 'attachment_not_ready'
      }
    }

    const commandSchema = (ready: boolean) =>
      ready
        ? { available: true, reason_code: null }
        : { available: false, reason_code: 'schema_pending' as const }

    return {
      can_compose: composeReason === null,
      compose_reason_code: composeReason,
      can_send: sendReason === null,
      send_reason_code: sendReason,
      senders,
      draft,
      delivery: await this.deliveryState(now),
      commands: {
        cancel: commandSchema(
          schema.cancelledStatus && schema.cancelledAt && schema.draftVersionOnce
        ),
        reconcile: commandSchema(schema.reconciliationEvidence),
        reopen: commandSchema(schema.draftVersionOnce),
      },
      attachment_sources: ['dam', 'upload'],
      binding: outboundSchemaBinding(schema),
    }
  }

  /** The caller's own DAM files, newest first, with the same sendability rule as the send check. */
  async attachmentCandidates(
    actor: Actor,
    input: OutboundAttachmentCandidatesQuery
  ): Promise<OutboundAttachmentCandidatesRead> {
    const limit = Math.max(1, Math.min(input.limit ?? 20, 50))
    const offset = input.cursor ? Number(input.cursor) : 0
    const term = input.q ?? input.search
    const search = term?.trim() ? likePattern(term.trim()) : null
    const contactId = input.scope?.startsWith('contact:') ? input.scope.slice('contact:'.length) : null
    const recent = input.scope === 'recent'
    const mime = sql`lower(coalesce(v.mime, a.mime, ''))`
    const documents = sql`(${mime} LIKE 'text/%' OR ${mime} LIKE '%officedocument%'
      OR ${mime} LIKE '%opendocument%' OR ${mime} IN ('application/msword', 'application/vnd.ms-excel', 'application/vnd.ms-powerpoint', 'application/rtf'))`
    const type = input.type === 'images' ? sql`${mime} LIKE 'image/%'`
      : input.type === 'pdf' ? sql`${mime} = 'application/pdf'`
      : input.type === 'documents' ? documents
      : input.type === 'other' ? sql`NOT (${mime} LIKE 'image/%' OR ${mime} = 'application/pdf' OR ${documents})`
      : sql`true`
    const recentJoin = recent ? sql`LEFT JOIN LATERAL (
      SELECT max(usage.used_at) AS last_used_at FROM (
        SELECT draft.updated_at AS used_at FROM public.outbound_draft draft
        WHERE draft.tenant_id = ${actor.tenantId}::uuid AND draft.user_id = ${actor.userId}::uuid
          AND draft.attachments @> jsonb_build_array(jsonb_build_object('asset_id', a.id::text))
        UNION ALL
        SELECT coalesce(message.sent_at, message.created_at) AS used_at FROM public.outbound_send message
        WHERE message.tenant_id = ${actor.tenantId}::uuid AND message.user_id = ${actor.userId}::uuid
          AND message.attachments @> jsonb_build_array(jsonb_build_object('asset_id', a.id::text))
      ) usage
    ) used ON true` : sql``
    const where = sql`
      a.tenant_id = ${actor.tenantId}::uuid AND a.owner_id = ${actor.userId}::uuid
      AND a.deleted_at IS NULL AND a.current_version > 0
      AND ${internalToolBrokerResultExclusionPredicate('a.id')}
      AND (${search}::text IS NULL OR a.original_filename ILIKE ${search} ESCAPE '\\'
        OR coalesce(a.title, '') ILIKE ${search} ESCAPE '\\'
        OR coalesce(v.filename, '') ILIKE ${search} ESCAPE '\\')
      AND ${type}
      AND ${recent ? sql`used.last_used_at IS NOT NULL` : sql`true`}
      AND (${contactId}::uuid IS NULL OR EXISTS (
        SELECT 1 FROM public.contact contact
        WHERE contact.id = ${contactId}::uuid AND contact.tenant_id = ${actor.tenantId}::uuid
          AND contact.deleted_at IS NULL AND (
            EXISTS (SELECT 1 FROM public.asset_entity_links link WHERE link.asset_id = a.id
              AND link.entity_type = 'contact' AND link.entity_id = contact.id)
            OR EXISTS (SELECT 1 FROM public.asset_entity_links link
              JOIN public.contact_company employment ON employment.company_id = link.entity_id
                AND employment.tenant_id = contact.tenant_id AND employment.contact_id = contact.id
              JOIN public.company company ON company.id = employment.company_id
                AND company.tenant_id = contact.tenant_id AND company.deleted_at IS NULL
              WHERE link.asset_id = a.id AND link.entity_type = 'company')
            OR EXISTS (SELECT 1 FROM public.email_attachment attachment
              JOIN public.email_message mail ON mail.id = attachment.email_message_id
                AND mail.tenant_id = attachment.tenant_id AND mail.user_id = attachment.user_id
              WHERE attachment.asset_id = a.id AND attachment.tenant_id = ${actor.tenantId}::uuid
                AND attachment.user_id = ${actor.userId}::uuid AND attachment.deleted_at IS NULL
                AND mail.deleted_at IS NULL AND (
                  EXISTS (SELECT 1 FROM public.email_contact_link correspondent
                    WHERE correspondent.tenant_id = mail.tenant_id AND correspondent.email_message_id = mail.id
                      AND correspondent.contact_id = contact.id)
                  OR EXISTS (SELECT 1 FROM public.thread_participant participant
                    JOIN public.email_thread thread ON thread.id = participant.thread_id
                      AND thread.tenant_id = mail.tenant_id AND thread.user_id = mail.user_id AND thread.deleted_at IS NULL
                    WHERE participant.thread_id = mail.thread_id AND participant.contact_id = contact.id
                      AND participant.join_type IN ('direct', 'added_later'))))
          )
      ))
    `
    const versionJoin = sql`LEFT JOIN public.asset_versions v
      ON v.asset_id = a.id AND v.version_number = a.current_version AND v.deleted_at IS NULL`

    const [rows, count] = await Promise.all([
      sql<{
        asset_id: string
        version: number
        filename: string
        title: string | null
        created_at: Date
        last_used_at: Date | null
        mime: string
        size_bytes: string | number | null
        asset_status: string | null
        version_status: string | null
        updated_at: Date
      }>`
        SELECT a.id AS asset_id, a.current_version AS version,
          coalesce(v.filename, a.original_filename) AS filename, a.title, a.created_at,
          ${recent ? sql`used.last_used_at` : sql`NULL::timestamptz`} AS last_used_at,
          coalesce(v.mime, a.mime) AS mime,
          coalesce(v.size_bytes, a.size_bytes) AS size_bytes,
          a.status::text AS asset_status, v.status::text AS version_status, a.updated_at
        FROM public.assets a
        ${versionJoin}
        ${recentJoin}
        WHERE ${where}
        ORDER BY ${recent ? sql`used.last_used_at` : sql`a.updated_at`} DESC, a.id DESC
        LIMIT ${limit + 1} OFFSET ${offset}
      `.execute(this.db),
      sql<{ total: string }>`
        SELECT count(*)::text AS total FROM public.assets a ${versionJoin} ${recentJoin} WHERE ${where}
      `.execute(this.db),
    ])
    const page = rows.rows.slice(0, limit)
    return {
      items: page.map((row) => ({
        asset_id: row.asset_id,
        version: row.version,
        filename: row.filename,
        display_title: attachmentDisplayTitle(row.title, row.filename),
        created_at: new Date(row.created_at).toISOString(),
        ...(row.last_used_at ? { last_used_at: new Date(row.last_used_at).toISOString() } : {}),
        mime: row.mime,
        size_bytes: row.size_bytes === null ? null : Number(row.size_bytes),
        state: attachmentState(row.asset_status, row.version_status),
        updated_at: new Date(row.updated_at).toISOString(),
      })),
      total: Number(count.rows[0]?.total ?? 0),
      next_cursor: rows.rows.length > limit ? String(offset + limit) : null,
    }
  }
}

export const outboundCapabilityService = new OutboundCapabilityService()
