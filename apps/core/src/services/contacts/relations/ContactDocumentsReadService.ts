import type { FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { ContactsEmailDocumentsPageSchema } from '@sara/contracts'
import { getDatabase, type Database } from '../../../config/database'
import {
  activityCount,
  activityScope,
  boundedLimit,
  decodeActivityCursor,
  encodeActivityCursor,
  iso,
  sortKey,
} from '../activity/page'
import {
  normalizeCommunicationQuery,
  scopedMessageDirection,
  scopedMessagePredicate,
} from '../read/query/communicationQuery'
import {
  resolveAuthorizedContactScope,
  type AuthorizedContactScope,
} from '../read/scope/AuthorizedContactScope'
import { contractMailQuality, mailCoverageWire } from '../read/scope/MailCoverage'
import {
  resolvePreparedObjectMailboxAccess,
  type PreparedObjectMailboxAccess,
} from '../../prepared-metadata/PreparedObjectReadService'

export type DocumentScope = 'all' | 'contact' | 'initiative'

interface AssetItem {
  id: string
  created_at: Date
  title: string | null
  original_filename: string
  mime: string
  status: string
  current_version: number
}

interface AssetPage {
  items: AssetItem[]
  next_cursor: string | null
}

interface AssetListPort {
  list(input: {
    tenant_id: string
    entity_type: string
    entity_id: string
    cursor?: string
    limit: number
    mailbox_access?: PreparedObjectMailboxAccess
  }): Promise<AssetPage>
}

interface Source {
  type: 'contact' | 'person' | 'initiative'
  id: string
}

export interface ContactDocument {
  id: string
  title: string | null
  original_filename: string
  mime: string
  status: string
  current_version: number
  created_at: string
  href: string
  linked_scopes: Source[]
}

export function mergeDocumentPages(
  pages: readonly { source: Source; page: AssetPage }[],
  limit: number
) {
  const byId = new Map<string, { asset: AssetItem; linked_scopes: Source[] }>()
  for (const { source, page } of pages) {
    for (const asset of page.items) {
      const existing = byId.get(asset.id)
      if (existing) existing.linked_scopes.push(source)
      else byId.set(asset.id, { asset, linked_scopes: [source] })
    }
  }
  const ordered = [...byId.values()].sort(
    (a, b) =>
      b.asset.created_at.getTime() - a.asset.created_at.getTime() ||
      b.asset.id.localeCompare(a.asset.id)
  )
  const items = ordered.slice(0, limit).map(
    ({ asset, linked_scopes }): ContactDocument => ({
      id: asset.id,
      title: asset.title,
      original_filename: asset.original_filename,
      mime: asset.mime,
      status: asset.status,
      current_version: asset.current_version,
      created_at: asset.created_at.toISOString(),
      href: `/dam?asset=${encodeURIComponent(asset.id)}`,
      linked_scopes,
    })
  )
  const hasMore = ordered.length > limit || pages.some(({ page }) => page.next_cursor !== null)
  const last = items.at(-1)
  const nextCursor =
    hasMore && last
      ? Buffer.from(JSON.stringify({ created_at: last.created_at, id: last.id })).toString(
          'base64url'
        )
      : null
  return {
    items,
    next_cursor: nextCursor,
    count: {
      value: hasMore ? Math.max(items.length + 1, ordered.length) : ordered.length,
      relation: hasMore ? ('lower_bound' as const) : ('exact' as const),
    },
    coverage: hasMore ? ('partial' as const) : ('complete' as const),
  }
}

/** Combines only asset links whose Contact/Initiative ownership is proven in this tenant. */
export class ContactDocumentsReadService {
  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    private readonly assets: AssetListPort | null = null
  ) {}

  async read(
    request: FastifyRequest,
    contactId: string,
    input: {
      scope?: DocumentScope
      initiativeId?: string
      limit?: number
      cursor?: string
    } = {}
  ) {
    const authorized = await resolveAuthorizedContactScope(this.db, request, contactId)
    const assets = this.assets ?? (await import('../../AssetService')).assetService
    const tenantId = authorized.tenantId
    const limit = Math.max(1, Math.min(50, Math.trunc(input.limit ?? 25)))
    // #1294: a document ingested from another member's mail attachment is not theirs to list, even
    // when its owner linked it to this contact. One statement, beside the initiative lookup.
    const [mailboxAccess, initiatives] = await Promise.all([
      resolvePreparedObjectMailboxAccess(this.db, { use: 'reading',
        tenantId,
        userId: authorized.principalId,
      }),
      input.scope === 'contact'
        ? []
        : this.db
            .selectFrom('initiative_stakeholder as s')
            .innerJoin('initiative as i', 'i.id', 's.initiative_id')
            .select('i.id')
            .where('s.person_id', '=', contactId)
            .where('i.tenant_id', '=', tenantId)
            .execute(),
    ])
    const initiativeIds = [...new Set(initiatives.map((row) => row.id))]
    if (input.initiativeId && !initiativeIds.includes(input.initiativeId))
      throw new DocumentScopeError('initiative_not_linked')
    const source: Source[] = [
      ...(input.scope === 'initiative'
        ? []
        : [
            { type: 'contact' as const, id: contactId },
            { type: 'person' as const, id: contactId },
          ]),
      ...initiativeIds
        .filter((id) => !input.initiativeId || id === input.initiativeId)
        .map((id) => ({ type: 'initiative' as const, id })),
    ]
    const pages = await Promise.all(
      source.map(async (entry) => ({
        source: entry,
        page: await assets.list({
          tenant_id: tenantId,
          entity_type: entry.type,
          entity_id: entry.id,
          cursor: input.cursor,
          limit: limit + 1,
          mailbox_access: mailboxAccess,
        }),
      }))
    )
    return {
      ...mergeDocumentPages(pages, limit),
      filter: input.scope ?? 'all',
      scope: {
        tenant_id: tenantId,
        principal_id: authorized.principalId,
        permission_revision: authorized.permissionRevision,
      },
      sources: pages.map(({ source, page }) => ({
        source: source.type,
        id: source.id,
        quality: page.next_cursor ? ('partial' as const) : ('complete' as const),
      })),
    }
  }
}

export class DocumentScopeError extends Error {}

type EmailDocumentsPage = ReturnType<typeof ContactsEmailDocumentsPageSchema.parse>

interface EmailAttachmentRow {
  id: string
  filename: string | null
  mime_type: string | null
  size_bytes: string | number | null
  is_inline: boolean | null
  dam_status: string | null
  asset_id: string | null
  message_id: string
  subject: string | null
  occurred_at: Date
  direction: string | null
  sort_key?: string
}

export function presentEmailAttachment(row: EmailAttachmentRow) {
  const direction =
    row.direction === 'inbound' || row.direction === 'outbound' ? row.direction : 'other'
  return {
    id: row.id,
    filename: row.filename?.trim() || '',
    mime: row.mime_type,
    size_bytes: row.size_bytes === null ? null : Number(row.size_bytes),
    inline: Boolean(row.is_inline),
    dam_status: row.dam_status || 'pending',
    asset_href: row.asset_id ? `/dam?asset=${encodeURIComponent(row.asset_id)}` : null,
    message: {
      id: row.message_id,
      subject: row.subject,
      occurred_at: iso(row.occurred_at)!,
      direction,
      // Messages open in the mail workspace, as on the Communication tab.
      href: `/emails?message=${encodeURIComponent(row.message_id)}`,
    },
  }
}

/** Why the mailbox scope cannot say anything about this contact's mail. */
export function emailScopeUnknownReason(scope: AuthorizedContactScope): string {
  if (scope.accountIds.length === 0) return 'no_mailbox'
  if (scope.addresses.length === 0) return 'contact_has_no_address'
  return 'source_unknown'
}

/**
 * Attachments of the messages exchanged with the contact, in exactly the Communication tab's
 * scope: the principal's own active mailboxes and the contact's addresses
 * (`scopedMessagePredicate`). Newest message first. Inline images (logos, signatures) are
 * counted apart and listed only on request. The count is exact over the mail SARA holds and a
 * lower bound while a mailbox has not finished its first complete sync, as on that tab.
 */
export class ContactEmailDocumentsReader {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async read(
    request: FastifyRequest,
    contactId: string,
    input: { limit?: number; cursor?: string; inline?: 'exclude' | 'include' } = {}
  ): Promise<EmailDocumentsPage> {
    const scope = await resolveAuthorizedContactScope(this.db, request, contactId)
    const inline = input.inline ?? 'exclude'
    const read = `email_documents:${inline}`
    const cursor = decodeActivityCursor(read, input.cursor)
    const limit = boundedLimit(input.limit)
    const base = {
      kind: 'email_documents' as const,
      contact_id: contactId,
      inline,
      scope: activityScope(scope),
      sources: ['email_message', 'email_attachment'],
    }
    if (!scope.sourceKnown)
      return ContactsEmailDocumentsPageSchema.parse({
        ...base,
        items: [],
        count: { value: null, relation: 'unknown' },
        next_cursor: null,
        coverage: {
          quality: 'unknown',
          reason_codes: [emailScopeUnknownReason(scope)],
          mail: mailCoverageWire(scope.mailCoverage),
        },
        inline_count: null,
      })
    const predicate = scopedMessagePredicate(
      scope,
      normalizeCommunicationQuery({ section: 'messages', limit: 25 })
    )
    const attachments = sql`
      base AS (
        SELECT em.id, coalesce(em.sent_at, em.received_at) AS occurred_at,
          em.subject_raw AS subject, ${scopedMessageDirection(scope)} AS direction
        FROM email_message em WHERE ${predicate}
      ),
      attachments AS (
        SELECT ea.id, ea.filename, ea.mime_type, ea.size_bytes, ea.is_inline,
          ea.dam_ingest_status::text AS dam_status,
          (SELECT a.id FROM assets a WHERE a.id = ea.asset_id
            AND a.tenant_id = ${scope.tenantId}::uuid AND a.deleted_at IS NULL) AS asset_id,
          b.id AS message_id, b.subject, b.occurred_at, b.direction
        FROM base b
        JOIN email_attachment ea ON ea.email_message_id = b.id
          AND ea.tenant_id = ${scope.tenantId}::uuid AND ea.user_id = ${scope.principalId}::uuid
          AND ea.deleted_at IS NULL
      )`
    const listed = inline === 'include' ? sql`TRUE` : sql`NOT coalesce(is_inline, false)`
    const after = cursor
      ? sql`AND (occurred_at, id) < (${cursor.at}::timestamptz, ${cursor.id}::uuid)`
      : sql``
    // The Data tab prints the window beside this number, so the count may be as exact as the
    // window allows: every attachment from the window's start is here, and the sentence next to
    // it says where that start is. Without a window this stays a lower bound (or unknown), which
    // is what `contractMailQuality` returns for a stale or never-synced mailbox.
    const quality = contractMailQuality(scope.mailCoverage)
    // The rows this page read are real, so their number is never "unknown": it is at least this
    // many. Unknown coverage says only that SARA cannot tell what is missing beyond them.
    const countQuality = quality === 'complete' ? ('complete' as const) : ('partial' as const)
    // Count and page read one snapshot, as the Communication read does.
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        const totals = await sql<{ listed: string; inline: string }>`WITH ${attachments}
          SELECT count(*) FILTER (WHERE ${listed})::text AS listed,
            count(*) FILTER (WHERE coalesce(is_inline, false))::text AS inline
          FROM attachments`.execute(trx)
        const page = await sql<EmailAttachmentRow>`WITH ${attachments}
          SELECT *, ${sortKey(sql`occurred_at`)} AS sort_key FROM attachments
          WHERE ${listed} ${after}
          ORDER BY occurred_at DESC, id DESC LIMIT ${limit + 1}`.execute(trx)
        const rows = page.rows.slice(0, limit)
        const last = rows.at(-1)
        return ContactsEmailDocumentsPageSchema.parse({
          ...base,
          items: rows.map(presentEmailAttachment),
          count: activityCount(Number(totals.rows[0]?.listed ?? 0), countQuality),
          next_cursor:
            page.rows.length > limit && last
              ? encodeActivityCursor(read, { at: last.sort_key!, id: last.id })
              : null,
          coverage: {
            quality,
            // A complete window is not an incomplete source: the reason is dropped exactly when
            // the count stops being a bound.
            reason_codes: quality === 'complete' ? [] : ['source_sync_incomplete'],
            mail: mailCoverageWire(scope.mailCoverage),
          },
          inline_count: Number(totals.rows[0]?.inline ?? 0),
        })
      })
  }
}
