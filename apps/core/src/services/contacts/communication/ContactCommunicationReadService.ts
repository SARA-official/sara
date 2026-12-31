import { createHash } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import { sql, type Kysely, type RawBuilder, type Transaction } from 'kysely'
import type { ContactsV2CommunicationReply, ContactsV2ReplyLatency } from '@sara/contracts'
import type { Database } from '../../../config/database'
import {
  OUTBOUND_SENDER_PROVIDERS,
  senderState,
  type OutboundSenderRow,
} from '../../outbound/capabilities/senderState'
import {
  resolveAuthorizedCompanyContactScope,
  resolveAuthorizedContactScope,
  type AuthorizedCompanyContactScope,
  type AuthorizedContactScope,
} from '../read/scope/AuthorizedContactScope'
import { mailCoverageWire } from '../read/scope/MailCoverage'
import { activeContactPredicate } from '../read/selection/predicate'
import {
  communicationQueryFingerprint,
  decodeCommunicationCursor,
  encodeCommunicationCursor,
  normalizeCommunicationQuery,
  scopedMessageDirection,
  scopedMessagePredicate,
  type CommunicationQuery,
  type CommunicationSection,
} from '../read/query/communicationQuery'

interface CommunicationRow {
  id: string
  occurred_at: Date
  subject: string | null
  direction: string | null
  message_count_in_scope: number
  message_count_total: number | null
  /** The row's newest message in this scope: itself for a message. */
  latest_message_id: string | null
  updated_at: Date
}

/** What a reply to one message needs; read for the page's messages only. */
export interface ReplyMessageRow {
  id: string
  thread_id: string | null
  source_account_id: string
  subject_raw: string | null
  from_email_norm: string | null
  reply_to_addrs: unknown
  to_addrs: unknown
  to_emails_norm: unknown
  cc_addrs: unknown
  cc_emails_norm: unknown
  bcc_addrs: unknown
  bcc_emails_norm: unknown
}

export interface ReplySenderRow extends OutboundSenderRow {
  id: string
}

const validEmail = (value: unknown): string | null => {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized) ? normalized : null
}

/** Addresses in a stored recipient list: `[{email,name}]`, `["a@b"]` or one string. */
export function emailsIn(value: unknown): string[] {
  if (typeof value === 'string') return validEmail(value) ? [validEmail(value)!] : []
  if (Array.isArray(value)) return [...new Set(value.flatMap(emailsIn))]
  if (value && typeof value === 'object') return emailsIn((value as { email?: unknown }).email)
  return []
}

/**
 * Core's answer to "can I answer this message from SARA, to whom, and from which mailbox". The
 * send check (`OutboundDraftService.send`) accepts a reply only from the mailbox that holds the
 * message and only with its SARA thread, so both are fixed here, and the mailbox must pass the
 * same sender rule. A message from the contact is answered like any mail client would (Reply-To,
 * else the sender); any other message is a follow-up to the contact's addresses on it.
 */
export function replyContext(
  message: ReplyMessageRow,
  sender: ReplySenderRow | undefined,
  contactAddresses: readonly string[]
): ContactsV2CommunicationReply {
  const contact = new Set(contactAddresses)
  const from = validEmail(message.from_email_norm)
  const to =
    from && contact.has(from)
      ? emailsIn(message.reply_to_addrs).length
        ? emailsIn(message.reply_to_addrs)
        : [from]
      : [
          ...new Set(
            [
              message.to_addrs,
              message.to_emails_norm,
              message.cc_addrs,
              message.cc_emails_norm,
              message.bcc_addrs,
              message.bcc_emails_norm,
            ].flatMap(emailsIn)
          ),
        ].filter((address) => contact.has(address))
  let reason: ContactsV2CommunicationReply['reason_code'] = null
  if (!message.thread_id) reason = 'no_thread'
  else if (!sender) reason = 'sender_not_found'
  else if (!OUTBOUND_SENDER_PROVIDERS.includes(sender.provider)) reason = 'sender_unsupported'
  else {
    const state = senderState(sender)
    if (state !== 'ready') reason = `sender_${state}`
  }
  if (!reason && to.length === 0) reason = 'no_recipient'
  return {
    message_id: message.id,
    thread_id: message.thread_id,
    subject: message.subject_raw,
    to,
    account_id: message.source_account_id,
    available: reason === null,
    reason_code: reason,
  }
}

/**
 * One row per (workstream or cohort, thread id it lists), for a hash join on the scoped messages'
 * threads. Testing `thread_ids @> [thread]` per message instead scanned every workstream of the
 * tenant for every message (measured 196 s for a contact with 6,602 messages); the set is the same.
 */
function threadLinks(
  table: 'communication_workstream' | 'communication_cohort',
  tenantId: string
): RawBuilder<unknown> {
  return sql`select owner.id as owner_id, link.thread_id
    from ${sql.table(table)} owner
    cross join lateral jsonb_array_elements_text(case when jsonb_typeof(owner.thread_ids::jsonb) = 'array'
      then owner.thread_ids::jsonb else '[]'::jsonb end) as link(thread_id)
    where owner.tenant_id = ${tenantId}::uuid`
}

/** Below this many attributable pairs no median is claimed. */
export const REPLY_LATENCY_MIN_SAMPLE = 3

export interface ContactCommunicationMetricsResult {
  scope: ContactCommunicationResult['scope']
  coverage: ContactCommunicationResult['coverage']
  freshness: ContactCommunicationResult['freshness']
  data: {
    contact_id: string
    exchange: {
      state: 'measured' | 'no_exchange' | 'unknown'
      inbound:
        | { value: number; relation: 'exact' | 'lower_bound' }
        | { value: null; relation: 'unknown' }
      outbound:
        | { value: number; relation: 'exact' | 'lower_bound' }
        | { value: null; relation: 'unknown' }
      ratio_bps: { inbound: number; outbound: number } | null
    }
    reply_latency: {
      definition: 'header_reply_pairs_v1'
      unit: 'seconds'
      min_sample: number
      yours: ContactsV2ReplyLatency
      theirs: ContactsV2ReplyLatency
    }
  } | null
}

/** Shares in basis points that always add up to 10000; null when there is nothing to share. */
export function exchangeRatioBps(
  inbound: number,
  outbound: number
): { inbound: number; outbound: number } | null {
  const total = inbound + outbound
  if (total <= 0) return null
  const inboundBps = Math.round((inbound * 10_000) / total)
  return { inbound: inboundBps, outbound: 10_000 - inboundBps }
}

/** One latency figure from its pair count and median; the reason carries partial coverage. */
export function latencyFigure(
  sample: number,
  medianSeconds: number | null,
  coverage: 'complete' | 'partial'
): ContactsV2ReplyLatency {
  const reason = coverage === 'partial' ? 'source_sync_incomplete' : null
  if (sample < REPLY_LATENCY_MIN_SAMPLE || medianSeconds === null)
    return {
      state: 'insufficient_sample',
      median_seconds: null,
      sample_size: sample,
      reason_code: reason,
    }
  return {
    state: 'measured',
    median_seconds: Math.max(0, Math.round(medianSeconds)),
    sample_size: sample,
    reason_code: reason,
  }
}
type CommunicationDirection = 'inbound' | 'outbound' | 'other'

function isCommunicationDirection(value: string | null): value is CommunicationDirection {
  return value === 'inbound' || value === 'outbound' || value === 'other'
}
interface QueryResult {
  total: string | number
  revision_updated_at: Date | null
  source_count: string | number
}
export interface ContactCommunicationResult {
  scope: {
    tenant_id: string
    principal_id: string
    perspective: 'personal'
    account_ids: readonly string[]
    permission_revision: string
    applied_filters: Record<string, unknown>
    relevance_policy: 'address_participation'
    dedup_state: 'source_message_identity_only'
  }
  coverage: {
    quality: 'complete' | 'partial' | 'unknown'
    reason_codes: string[]
    sources: Array<{ source: string; quality: 'complete' | 'partial' | 'unknown' }>
    /** The window the mailboxes are complete for (decision D2); shown with every number. */
    mail: ReturnType<typeof mailCoverageWire>
  }
  freshness: { state: 'current' | 'stale'; source_watermark: string | null; generated_at: string }
  data: null | {
    items: Array<{
      id: string
      kind: CommunicationSection
      occurred_at: string
      subject: string | null
      direction: 'inbound' | 'outbound' | 'other' | 'unknown'
      message_count_in_scope: number
      message_count_total: number | null
      metric_scope: 'filtered'
      latest_message_id: string | null
      reply?: ContactsV2CommunicationReply | null
    }>
    count:
      | { value: number; relation: 'exact' | 'lower_bound' }
      | { value: null; relation: 'unknown' }
    page_info: {
      mode: 'cursor'
      page: null
      page_size: number
      dataset_revision: string
      has_more: boolean
      next_cursor: string | null
      full_view_href: null
    }
  }
}

export type CompanyCommunicationResult = Omit<ContactCommunicationResult, 'scope'> & {
  scope: ContactCommunicationResult['scope'] & { company_id: string }
}

type CommunicationItem = NonNullable<ContactCommunicationResult['data']>['items'][number]

function normalizeCommunicationDirection(value: string | null): CommunicationItem['direction'] {
  return isCommunicationDirection(value) ? value : 'unknown'
}

/** A read-only adapter over the existing message, thread, workstream and cohort tables. */
export class ContactCommunicationReadService {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly cursorSecret: Buffer
  ) {
    if (cursorSecret.length < 32)
      throw new Error('Communication cursor secret must be at least 32 bytes')
  }

  /**
   * Every message involving a current contact of one active company, under the authenticated
   * principal's own mailboxes. Stored copies are reduced by source message identity before count,
   * revision and paging, so two linked contacts or two mailboxes never inflate the collection.
   */
  async readCompanyMessages(
    request: FastifyRequest,
    companyId: string,
    input: Omit<CommunicationQuery, 'section'> & {
      section?: 'messages'
      accountIds?: readonly string[]
    }
  ): Promise<CompanyCommunicationResult> {
    const query = normalizeCommunicationQuery({ ...input, section: 'messages' })
    const scope = await resolveAuthorizedCompanyContactScope(this.db, request, companyId, {
      accountIds: input.accountIds,
    })
    const contactScope = this.companyAsContactScope(scope)
    const appliedFilters = {
      section: 'messages',
      company_id: companyId,
      account_ids: scope.accountIds,
      from: query.from,
      to: query.to,
      relevance: query.relevance,
      sort: query.sort,
      dedup_state: 'source_message_identity_only',
      ...(query.direction ? { direction: query.direction } : {}),
    }
    const metadata = {
      scope: {
        tenant_id: scope.tenantId,
        principal_id: scope.principalId,
        company_id: companyId,
        perspective: scope.perspective,
        account_ids: scope.accountIds,
        permission_revision: scope.permissionRevision,
        applied_filters: appliedFilters,
        relevance_policy: query.relevance,
        dedup_state: 'source_message_identity_only' as const,
      },
      freshness: {
        state:
          scope.sourceWatermark &&
          Date.now() - Date.parse(scope.sourceWatermark) <= 24 * 60 * 60_000
            ? ('current' as const)
            : ('stale' as const),
        source_watermark: scope.sourceWatermark,
        generated_at: new Date().toISOString(),
      },
    }
    if (!scope.sourceKnown) {
      return {
        ...metadata,
        coverage: {
          quality: 'unknown',
          reason_codes: ['source_unknown'],
          sources: [{ source: 'email_message', quality: 'unknown' }],
          mail: mailCoverageWire(scope.mailCoverage),
        },
        data: null,
      }
    }
    const fingerprint = communicationQueryFingerprint(contactScope, query)
    const predicate = scopedMessagePredicate(contactScope, query)
    const directionFilter = query.direction
      ? sql` and ${scopedMessageDirection(contactScope)} = ${query.direction}`
      : sql``
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        const base = sql`raw_message as materialized (
          select em.id, coalesce(em.internet_message_id, em.id::text) as message_key,
            coalesce(em.sent_at, em.received_at) as occurred_at, em.subject_raw as subject,
            ${scopedMessageDirection(contactScope)} as direction, em.updated_at
          from email_message em where ${predicate}${directionFilter}
        ), base as materialized (
          select distinct on (message_key) id, occurred_at, subject, direction, updated_at
          from raw_message order by message_key, occurred_at desc, id desc
        )`
        const aggregate = (
          await sql<QueryResult>`with ${base}
            select count(*)::text as total, max(updated_at) as revision_updated_at,
              count(*)::text as source_count from base`.execute(trx)
        ).rows[0]
        const count = Number(aggregate?.total ?? 0)
        const revision = createHash('sha256')
          .update(
            JSON.stringify([
              scope.fingerprint,
              count,
              aggregate?.source_count ?? '0',
              aggregate?.revision_updated_at ?? null,
            ])
          )
          .digest('hex')
        const after = input.cursor
          ? decodeCommunicationCursor(input.cursor, { fingerprint, revision }, this.cursorSecret)
          : null
        const rows = (
          await sql<CommunicationRow>`with ${base}
            select id, occurred_at, subject, direction, 1::int as message_count_in_scope,
              null::int as message_count_total, id as latest_message_id, updated_at from base
            where (${after?.at ?? null}::timestamptz is null
              or occurred_at < ${after?.at ?? null}::timestamptz
              or (occurred_at = ${after?.at ?? null}::timestamptz and id < ${after?.id ?? null}::uuid))
            order by occurred_at desc, id desc limit ${query.limit + 1}`.execute(trx)
        ).rows
        const hasMore = rows.length > query.limit
        const items = rows.slice(0, query.limit).map((row) => ({
          id: row.id,
          kind: 'messages' as const,
          occurred_at: new Date(row.occurred_at).toISOString(),
          subject: row.subject,
          direction: normalizeCommunicationDirection(row.direction),
          message_count_in_scope: 1,
          message_count_total: null,
          metric_scope: 'filtered' as const,
          latest_message_id: row.id,
        }))
        const last = items.at(-1)
        const sourceQuality = scope.sourceCoverage
        return {
          ...metadata,
          coverage: {
            quality:
              sourceQuality === 'partial' || hasMore ? ('partial' as const) : ('complete' as const),
            reason_codes: [
              ...(sourceQuality === 'partial' ? ['source_sync_incomplete'] : []),
              ...(hasMore ? ['continuation_available'] : []),
            ],
            sources: [{ source: 'email_message', quality: sourceQuality }],
            mail: mailCoverageWire(scope.mailCoverage),
          },
          data: {
            items,
            count: {
              value: count,
              relation:
                sourceQuality === 'complete' ? ('exact' as const) : ('lower_bound' as const),
            },
            page_info: {
              mode: 'cursor' as const,
              page: null,
              page_size: query.limit,
              dataset_revision: revision,
              has_more: hasMore,
              next_cursor:
                last && hasMore
                  ? encodeCommunicationCursor(
                      { fingerprint, revision, at: last.occurred_at, id: last.id },
                      this.cursorSecret
                    )
                  : null,
              full_view_href: null,
            },
          },
        }
      })
  }

  private companyAsContactScope(scope: AuthorizedCompanyContactScope): AuthorizedContactScope {
    return { ...scope, contactId: scope.companyId }
  }

  async read(
    request: FastifyRequest,
    contactId: string,
    input: CommunicationQuery & {
      accountIds?: readonly string[]
      addressIds?: readonly string[]
    }
  ): Promise<ContactCommunicationResult> {
    const query = normalizeCommunicationQuery(input)
    const scope = await resolveAuthorizedContactScope(this.db, request, contactId, {
      accountIds: input.accountIds,
      addressIds: input.addressIds,
    })
    const appliedFilters = {
      section: query.section,
      account_ids: scope.accountIds,
      address_ids: input.addressIds ?? null,
      from: query.from,
      to: query.to,
      relevance: query.relevance,
      sort: query.sort,
      dedup_state: 'source_message_identity_only',
      ...(query.direction ? { direction: query.direction } : {}),
    }
    // A combined mailbox view is current only while its oldest source watermark
    // falls within the 24-hour freshness window. Coverage remains independent.
    const metadata = {
      scope: {
        tenant_id: scope.tenantId,
        principal_id: scope.principalId,
        perspective: scope.perspective,
        account_ids: scope.accountIds,
        permission_revision: scope.permissionRevision,
        applied_filters: appliedFilters,
        relevance_policy: query.relevance,
        dedup_state: 'source_message_identity_only' as const,
      },
      freshness: {
        state:
          scope.sourceWatermark &&
          Date.now() - Date.parse(scope.sourceWatermark) <= 24 * 60 * 60_000
            ? ('current' as const)
            : ('stale' as const),
        source_watermark: scope.sourceWatermark,
        generated_at: new Date().toISOString(),
      },
    }
    // Connections are not read from `participant_graph_edge`: its edges hold only lifetime totals
    // without a message link, so no account, address or date filter could be proven on them.
    // They are the contacts on the same scoped messages instead (see `recordsFor`).
    if (!scope.sourceKnown) {
      return {
        ...metadata,
        coverage: {
          quality: 'unknown',
          reason_codes: ['source_unknown'],
          sources: [{ source: 'email_message', quality: 'unknown' }],
          mail: mailCoverageWire(scope.mailCoverage),
        },
        data: null,
      }
    }
    const fingerprint = communicationQueryFingerprint(scope, query)
    const predicate = scopedMessagePredicate(scope, query)
    // Count and rows share the narrowed base, so a direction count is exact under the same filter.
    const directionFilter = query.direction
      ? sql` and ${scopedMessageDirection(scope)} = ${query.direction}`
      : sql``
    const sourceQuality: ContactCommunicationResult['coverage']['quality'] =
      scope.sourceCoverage === 'complete'
        ? 'complete'
        : scope.sourceCoverage === 'partial'
          ? 'partial'
          : 'unknown'

    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        const connections = query.section === 'connections'
        // Materialized for connections: inlined, the planner re-scanned the mailbox once per
        // contact address link (measured 15–30 s per page); computed once it takes well under 1 s.
        const base = sql`base as ${connections ? sql`materialized` : sql``} (
          select em.id, em.thread_id, coalesce(em.sent_at, em.received_at) as occurred_at,
            em.subject_raw as subject, ${scopedMessageDirection(scope)} as direction, em.updated_at
            ${connections ? sql`, em.from_email_norm, em.to_addrs, em.to_emails_norm, em.cc_addrs, em.cc_emails_norm` : sql``}
          from email_message em where ${predicate}${directionFilter}
        )`
        // The principal's own mailbox addresses are on every message; they are nobody's connection.
        const selfAddresses = connections
          ? (
              await sql<{ address: string }>`select distinct lower(btrim(account_email)) as address
                from integration_account
                where tenant_id = ${scope.tenantId}::uuid and user_id = ${scope.principalId}::uuid
                  and account_email is not null and btrim(account_email) <> ''`.execute(trx)
            ).rows.map((row) => row.address)
          : []
        const records = this.recordsFor(
          query.section,
          scope.tenantId,
          scope.principalId,
          scope.accountIds,
          {
            contactId: scope.contactId,
            contactAddresses: scope.addresses,
            selfAddresses,
          }
        )
        // Both statements use the same predicate and one repeatable-read snapshot.
        const result = await sql<QueryResult>`with ${base}, records as (${records})
          select (select count(*)::text from records) as total,
            (select max(updated_at) from records) as revision_updated_at,
            (select count(*)::text from base) as source_count`.execute(trx)
        const aggregate = result.rows[0]
        const count = Number(aggregate?.total ?? 0)
        const revision = createHash('sha256')
          .update(
            JSON.stringify([
              scope.fingerprint,
              count,
              aggregate?.source_count ?? '0',
              aggregate?.revision_updated_at ?? null,
            ])
          )
          .digest('hex')
        const after = input.cursor
          ? decodeCommunicationCursor(input.cursor, { fingerprint, revision }, this.cursorSecret)
          : null
        const pageResult = await sql<CommunicationRow>`with ${base}, records as (${records})
          select id, occurred_at, subject, direction, message_count_in_scope,
            message_count_total, latest_message_id, updated_at from records
          where (${after?.at ?? null}::timestamptz is null or occurred_at < ${after?.at ?? null}::timestamptz
            or (occurred_at = ${after?.at ?? null}::timestamptz and id < ${after?.id ?? null}::uuid))
          order by occurred_at desc, id desc limit ${query.limit + 1}`.execute(trx)
        const pageRows = pageResult.rows
        const hasMore = pageRows.length > query.limit
        const shown = pageRows.slice(0, query.limit)
        // Messages and conversations can be answered; derived collections are not a reply target.
        const replies =
          query.section === 'messages' || query.section === 'threads'
            ? await this.replies(
                trx,
                scope,
                shown.map((row) => row.latest_message_id)
              )
            : null
        const items = shown.map((row) => ({
          id: row.id,
          kind: query.section,
          occurred_at: new Date(row.occurred_at).toISOString(),
          subject: row.subject,
          direction: normalizeCommunicationDirection(row.direction),
          message_count_in_scope: Number(row.message_count_in_scope),
          message_count_total:
            row.message_count_total === null ? null : Number(row.message_count_total),
          metric_scope: 'filtered' as const,
          latest_message_id: row.latest_message_id ?? null,
          ...(replies
            ? { reply: (row.latest_message_id && replies.get(row.latest_message_id)) || null }
            : {}),
        }))
        const last = items.at(-1)
        const quality =
          scope.sourceCoverage === 'partial' || hasMore
            ? ('partial' as const)
            : ('complete' as const)
        return {
          ...metadata,
          coverage: {
            quality,
            reason_codes: [
              ...(scope.sourceCoverage === 'partial' ? ['source_sync_incomplete'] : []),
              ...(hasMore ? ['continuation_available'] : []),
            ],
            sources: [{ source: 'email_message', quality: sourceQuality }],
            mail: mailCoverageWire(scope.mailCoverage),
          },
          data: {
            items,
            count: {
              value: count,
              relation:
                scope.sourceCoverage === 'complete' ? ('exact' as const) : ('lower_bound' as const),
            },
            page_info: {
              mode: 'cursor' as const,
              page: null,
              page_size: query.limit,
              dataset_revision: revision,
              has_more: hasMore,
              next_cursor:
                last && hasMore
                  ? encodeCommunicationCursor(
                      { fingerprint, revision, at: last.occurred_at, id: last.id },
                      this.cursorSecret
                    )
                  : null,
              full_view_href: null,
            },
          },
        }
      })
  }

  /** Reply contexts for the page's messages, read in the page's snapshot. */
  private async replies(
    trx: Transaction<Database>,
    scope: AuthorizedContactScope,
    messageIds: ReadonlyArray<string | null>
  ): Promise<Map<string, ContactsV2CommunicationReply>> {
    const ids = [...new Set(messageIds.filter((id): id is string => Boolean(id)))]
    const replies = new Map<string, ContactsV2CommunicationReply>()
    if (!ids.length) return replies
    const messages = await sql<ReplyMessageRow>`select em.id, em.thread_id, em.source_account_id,
        em.subject_raw, em.from_email_norm, em.reply_to_addrs, em.to_addrs, em.to_emails_norm,
        em.cc_addrs, em.cc_emails_norm, em.bcc_addrs, em.bcc_emails_norm
      from email_message em
      where em.tenant_id = ${scope.tenantId}::uuid and em.user_id = ${scope.principalId}::uuid
        and em.deleted_at is null
        and em.id in (${sql.join(ids.map((id) => sql`${id}::uuid`))})`.execute(trx)
    const accountIds = [...new Set(messages.rows.map((row) => row.source_account_id))]
    const senders = accountIds.length
      ? await sql<ReplySenderRow>`select id, provider::text as provider, account_email, status,
            enabled_products, capabilities
          from integration_account
          where tenant_id = ${scope.tenantId}::uuid and user_id = ${scope.principalId}::uuid
            and id in (${sql.join(accountIds.map((id) => sql`${id}::uuid`))})`.execute(trx)
      : { rows: [] as ReplySenderRow[] }
    const byId = new Map(senders.rows.map((row) => [row.id, row]))
    for (const message of messages.rows) {
      replies.set(
        message.id,
        replyContext(message, byId.get(message.source_account_id), scope.addresses)
      )
    }
    return replies
  }

  /**
   * The traffic card's figures under exactly the collections' scope: direct mail each way, its
   * split in basis points, and reply latency from attributable reply pairs (the reply's
   * In-Reply-To, else its last References entry, names an earlier message in the same mailboxes).
   */
  async metrics(
    request: FastifyRequest,
    contactId: string,
    input: Omit<CommunicationQuery, 'section' | 'limit' | 'cursor' | 'direction'> & {
      accountIds?: readonly string[]
      addressIds?: readonly string[]
    }
  ): Promise<ContactCommunicationMetricsResult> {
    const query = normalizeCommunicationQuery({ ...input, section: 'messages', limit: 25 })
    const scope = await resolveAuthorizedContactScope(this.db, request, contactId, {
      accountIds: input.accountIds,
      addressIds: input.addressIds,
    })
    const metadata = {
      scope: {
        tenant_id: scope.tenantId,
        principal_id: scope.principalId,
        perspective: scope.perspective,
        account_ids: scope.accountIds,
        permission_revision: scope.permissionRevision,
        applied_filters: {
          account_ids: scope.accountIds,
          address_ids: input.addressIds ?? null,
          from: query.from,
          to: query.to,
          relevance: query.relevance,
          dedup_state: 'source_message_identity_only',
        } as Record<string, unknown>,
        relevance_policy: query.relevance,
        dedup_state: 'source_message_identity_only' as const,
      },
      freshness: {
        state:
          scope.sourceWatermark &&
          Date.now() - Date.parse(scope.sourceWatermark) <= 24 * 60 * 60_000
            ? ('current' as const)
            : ('stale' as const),
        source_watermark: scope.sourceWatermark,
        generated_at: new Date().toISOString(),
      },
    }
    if (!scope.sourceKnown || scope.sourceCoverage === 'unknown') {
      return {
        ...metadata,
        coverage: {
          quality: 'unknown',
          reason_codes: ['source_unknown'],
          sources: [{ source: 'email_message', quality: 'unknown' }],
          mail: mailCoverageWire(scope.mailCoverage),
        },
        data: null,
      }
    }
    const coverage = scope.sourceCoverage
    const predicate = scopedMessagePredicate(scope, query)
    const direction = scopedMessageDirection(scope)
    const addresses = sql.join(scope.addresses.map((address) => sql`${address}`))
    const accounts = sql.join(scope.accountIds.map((id) => sql`${id}::uuid`))
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        const counts = await sql<{ inbound: string; outbound: string }>`with base as (
            select ${direction} as direction from email_message em where ${predicate}
          )
          select count(*) filter (where direction = 'inbound')::text as inbound,
            count(*) filter (where direction = 'outbound')::text as outbound from base`.execute(trx)
        // A reply is one scoped message; its parent is the message its headers name, in the same
        // user's selected mailboxes. A reply kept in two mailboxes counts once.
        const pairs = await sql<{
          side: 'yours' | 'theirs'
          sample: string
          median: number | null
        }>`
          with replies as (
            select distinct on (coalesce(em.internet_message_id, em.id::text))
              em.id, em.direction as mailbox_direction, em.from_email_norm,
              coalesce(em.sent_at, em.received_at) as occurred_at,
              coalesce(em.in_reply_to,
                case when cardinality(em."references") > 0
                  then em."references"[cardinality(em."references")] end) as parent_ref
            from email_message em
            where ${predicate}
              and (em.in_reply_to is not null or cardinality(em."references") > 0)
            order by coalesce(em.internet_message_id, em.id::text), em.id
          ),
          paired as (
            select case
                when r.mailbox_direction = 'outbound' and p.from_email_norm in (${addresses}) then 'yours'
                when r.from_email_norm in (${addresses}) and p.mailbox_direction = 'outbound' then 'theirs'
              end as side,
              extract(epoch from (r.occurred_at - p.occurred_at)) as seconds
            from replies r
            join lateral (
              select parent.direction as mailbox_direction, parent.from_email_norm,
                coalesce(parent.sent_at, parent.received_at) as occurred_at
              from email_message parent
              where parent.tenant_id = ${scope.tenantId}::uuid
                and parent.user_id = ${scope.principalId}::uuid
                and parent.source_account_id in (${accounts})
                and parent.deleted_at is null
                and parent.internet_message_id = r.parent_ref
              order by coalesce(parent.sent_at, parent.received_at) desc nulls last, parent.id
              limit 1
            ) p on true
            where r.occurred_at > p.occurred_at
          )
          select side, count(*)::text as sample,
            percentile_cont(0.5) within group (order by seconds) as median
          from paired where side is not null group by side`.execute(trx)
        const inbound = Number(counts.rows[0]?.inbound ?? 0)
        const outbound = Number(counts.rows[0]?.outbound ?? 0)
        const relation = coverage === 'complete' ? ('exact' as const) : ('lower_bound' as const)
        const ratio = exchangeRatioBps(inbound, outbound)
        const side = (name: 'yours' | 'theirs') => {
          const row = pairs.rows.find((item) => item.side === name)
          return latencyFigure(
            Number(row?.sample ?? 0),
            row?.median === null || row?.median === undefined ? null : Number(row.median),
            coverage
          )
        }
        return {
          ...metadata,
          coverage: {
            quality: coverage,
            reason_codes: coverage === 'partial' ? ['source_sync_incomplete'] : [],
            sources: [{ source: 'email_message', quality: coverage }],
            mail: mailCoverageWire(scope.mailCoverage),
          },
          data: {
            contact_id: scope.contactId,
            exchange: {
              state: ratio ? ('measured' as const) : ('no_exchange' as const),
              inbound: { value: inbound, relation },
              outbound: { value: outbound, relation },
              ratio_bps: ratio,
            },
            reply_latency: {
              definition: 'header_reply_pairs_v1' as const,
              unit: 'seconds' as const,
              min_sample: REPLY_LATENCY_MIN_SAMPLE,
              yours: side('yours'),
              theirs: side('theirs'),
            },
          },
        }
      })
  }

  private recordsFor(
    section: CommunicationSection,
    tenantId: string,
    principalId: string,
    accountIds: readonly string[],
    people: {
      contactId: string
      contactAddresses: readonly string[]
      selfAddresses: readonly string[]
    }
  ): RawBuilder<unknown> {
    if (section === 'messages')
      return sql`select id, occurred_at, subject, direction,
      1::int as message_count_in_scope, null::int as message_count_total,
      id as latest_message_id, updated_at from base`
    if (section === 'threads')
      return sql`select et.id, max(b.occurred_at) as occurred_at,
      et.subject_canonical as subject, null::text as direction,
      count(distinct b.id)::int as message_count_in_scope,
      et.message_count::int as message_count_total,
      (array_agg(b.id order by b.occurred_at desc, b.id desc))[1] as latest_message_id,
      greatest(et.updated_at, max(b.updated_at)) as updated_at
      from base b join email_thread et on et.id = b.thread_id and et.tenant_id = ${tenantId}::uuid
      and et.user_id = ${principalId}::uuid
      and et.source_account_id in (${sql.join(accountIds.map((id) => sql`${id}::uuid`))})
      and et.deleted_at is null group by et.id`
    if (section === 'workstreams')
      return sql`select ws.id, max(b.occurred_at) as occurred_at,
      nullif(btrim(coalesce(ws.title, ws.purpose_label, '')), '') as subject, null::text as direction,
      count(distinct b.id)::int as message_count_in_scope,
      null::int as message_count_total,
      (array_agg(b.id order by b.occurred_at desc, b.id desc))[1] as latest_message_id,
      greatest(ws.updated_at, max(b.updated_at)) as updated_at
      from base b join (${threadLinks('communication_workstream', tenantId)}) link
        on link.thread_id = b.thread_id::text
      join communication_workstream ws on ws.id = link.owner_id and ws.tenant_id = ${tenantId}::uuid
      where b.thread_id is not null group by ws.id`
    if (section === 'cohorts')
      return sql`select cc.id, max(b.occurred_at) as occurred_at,
      nullif(btrim(coalesce(
        (select string_agg(topic, ', ') from jsonb_array_elements_text(
          case when jsonb_typeof(cc.dominant_topics) = 'array' then cc.dominant_topics else '[]'::jsonb end
        ) as topics(topic)),
        cc.cohort_type, '')), '') as subject, null::text as direction,
      count(distinct b.id)::int as message_count_in_scope,
      null::int as message_count_total,
      (array_agg(b.id order by b.occurred_at desc, b.id desc))[1] as latest_message_id,
      greatest(cc.updated_at, max(b.updated_at)) as updated_at
      from base b join (${threadLinks('communication_cohort', tenantId)}) link
        on link.thread_id = b.thread_id::text
      join communication_cohort cc on cc.id = link.owner_id and cc.tenant_id = ${tenantId}::uuid
      where b.thread_id is not null group by cc.id`
    if (section === 'connections') {
      // Every other contact on the same scoped messages (sender, To or CC), resolved through the
      // canonical address links; addresses that belong to no contact are not listed. Counted per
      // contact, so the scope filters apply exactly as they do to the messages.
      const jsonArray = (column: string) =>
        sql`case when jsonb_typeof(${sql.ref(`b.${column}`)}::jsonb) = 'array'
          then ${sql.ref(`b.${column}`)}::jsonb else '[]'::jsonb end`
      const own = sql.join(people.contactAddresses.map((address) => sql`${address}`))
      const self = people.selfAddresses.length
        ? sql`and pa.address not in (${sql.join(people.selfAddresses.map((address) => sql`${address}`))})`
        : sql``
      // `offset 0` keeps the participant expansion a single pass that is then hash-joined to the
      // address links; flattened, the planner repeated it once per link (measured 8 s → 0.4 s).
      return sql`select p.id, max(m.occurred_at) as occurred_at,
      coalesce(
        nullif(concat_ws(' ', nullif(btrim(p.first_name), ''), nullif(btrim(p.last_name), '')), ''),
        nullif(btrim(p.nickname), ''), min(m.address)) as subject,
      null::text as direction,
      count(distinct m.id)::int as message_count_in_scope,
      null::int as message_count_total,
      (array_agg(m.id order by m.occurred_at desc, m.id desc))[1] as latest_message_id,
      max(m.updated_at) as updated_at
      from (
        select b.id, b.occurred_at, b.updated_at, pa.address
        from base b
        cross join lateral (
          select distinct lower(nullif(btrim(coalesce(v.value->>'email', v.value #>> '{}')), '')) as address
          from jsonb_array_elements(jsonb_build_array(b.from_email_norm) || ${jsonArray('to_addrs')}
            || ${jsonArray('to_emails_norm')} || ${jsonArray('cc_addrs')} || ${jsonArray('cc_emails_norm')}) as v(value)
        ) pa
        where pa.address is not null and pa.address not in (${own}) ${self}
        offset 0
      ) m
      join contact_point cp on cp.tenant_id = ${tenantId}::uuid and cp.type = 'email'
        and cp.value_norm = m.address
      join contact_channel_link l on l.tenant_id = ${tenantId}::uuid and l.contact_point_id = cp.id
        and l.type = 'email' and l.valid_to is null
      join contact p on p.id = l.person_id and p.tenant_id = ${tenantId}::uuid
        and ${activeContactPredicate('p')}
      where p.id <> ${people.contactId}::uuid
      group by p.id`
    }
    throw new Error(`Unknown communication section ${section}`)
  }
}
