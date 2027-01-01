import { createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import type { FastifyRequest } from 'fastify'
import { sql, type Kysely, type NotNull, type RawBuilder } from 'kysely'
import { z } from 'zod'
import {
  ContactsV2FacetQuerySchema,
  type ContactsV2ListMailPageResponseSchema,
  type ContactsV2ListOverviewResponseSchema,
  ContactsV2ListQuerySchema,
  contactsListQueryDefersMail,
  contactsV2ListVolumeBps,
} from '@sara/contracts'
import type { Database } from '../../../../config/database'
import {
  activeContactPredicate,
  buildContactListPredicate,
  containsPattern,
  resolveAuthorizedContactListScope,
  type ContactActivity,
  type ContactListScope,
} from '../selection/predicate'
import {
  ContactListCursorError,
  contactListQueryFingerprint,
  decodeContactListCursor,
  encodeContactListCursor,
  verifyContactListCursor,
  type ContactListOrder,
  type ContactListSort,
} from './cursor'
import {
  listStructure,
  openWorkJoin,
  relationshipPhrase,
  structureColumns,
} from './projection'
import {
  CONTACT_RAIL_KEYS,
  exactCount,
  labelForGroup,
  lowerBoundCount,
  unknownCount,
} from '../facets/ContactFacetService'
import { MAIL_SOURCE_PROVIDERS } from '../scope/AuthorizedContactScope'
import { WAITING_RULE_POLICY_VERSION } from '../../attention/rules/waitingRule'
import {
  NO_MAIL_ACCOUNT_COVERAGE,
  contractMailQuality,
  mailCoverageWire,
  resolveMailCoverage,
  accountWindowRows,
  type MailCoverage,
} from '../scope/MailCoverage'
import {
  mailMetricCache,
  mailMetricCacheEnabled,
  mailMetricScopeKey,
  type MailMetricCacheEntry,
  type MailMetricCacheOutcome,
  type MailMetricProbe,
} from './mailMetricCache'
import { mailboxReadAccountPredicate } from '../../../MailboxReadAccess'

const PAGE_SIZES = new Set([25, 50, 100])
const FREQUENT_THRESHOLD = 9
const DEFAULT_QUIET_AFTER_DAYS = 90
const PROJECTION_VERSION = 'contacts.list.v2'
type ContactsV2ListQuery = z.output<typeof ContactsV2ListQuerySchema>
type ContactsV2ListOverview = z.output<typeof ContactsV2ListOverviewResponseSchema>
type ContactsV2ListMailPage = z.output<typeof ContactsV2ListMailPageResponseSchema>

export interface ContactListReadServiceOptions {
  cursorSecret?: Buffer
  now?: () => Date
}

export interface CompanyMailProjection {
  quality: MailQuality
  coverage: ReturnType<typeof mailCoverageWire>
  items: Array<{
    company_id: string
    last_email_at: string
    last_email_direction: 'inbound' | 'outbound' | null
  }>
}

export class ContactListReadError extends Error {
  constructor(
    readonly code: 'invalid_query' | 'invalid_cursor' | 'stale_cursor' | 'unsupported_view',
    readonly statusCode: 400 | 409 = code === 'stale_cursor' ? 409 : 400
  ) {
    super(code)
  }
}

interface AccountScopeRow {
  id: string
  provider: string
  updated_at: Date
  last_full_sync_at: Date | null
  last_delta_sync_at: Date | null
}

interface ContactListRow {
  is_active: boolean
  id: string
  object_ref_id: string | null
  display_name: string
  initials: string
  avatar_url: string | null
  primary_channel: string | null
  primary_email: string | null
  emails: string[]
  primary_phone: string | null
  company_name: string | null
  job_title: string | null
  is_self: boolean
  open_work_count: number
  open_work_items: Array<{
    id: string
    kind: 'task' | 'initiative' | 'project'
    label: string
    href: string
  }> | null
  label_ids: string[]
  is_favourite: boolean
  tags: Record<string, string[]> | null
  updated_at: Date
  record_version: number
  waiting_quality: 'complete' | 'partial' | 'unknown'
  waiting_value: 'us' | 'them' | 'none' | null
  waiting_us_count: number
  waiting_them_count: number
  waiting_none_count: number
  waiting_unknown_count: number
  waiting_source: 'manual' | 'canonical' | 'rule_v1' | null
  waiting_assessed_at: Date | null
  waiting_reason_code: string | null
  inbound_count: number | null
  outbound_count: number | null
  cc_count: number | null
  bulk_count: number | null
  total_count: number | null
  last_contact_at: Date | null
  last_sender: 'inbound' | 'outbound' | null
  mail_quality: MailQuality
  window_since: Date | null
  sort_key: string
  group_key: string
  group_label: string
  ordinal: number
}

interface SummaryRow {
  total: string | number
  max_total_count: number | null
  max_updated_at: Date | null
  max_last_contact_at: Date | null
  projection_digest: string
  order_digest: string
}

interface GroupRow {
  group_key: string
  group_label: string
  count: string | number
}

interface MailWindowSummary {
  all_count: string | number
  mail_complete_count: string | number
  mail_known_count: string | number
  quiet_assessable_count: string | number
}

interface FacetSummaryRow extends MailWindowSummary {
  all_count: string | number
  favourite_count: string | number
  labelled_count: string | number
  frequent_count: string | number
  gone_quiet_count: string | number
  last_from_contact_count: string | number
  last_from_us_count: string | number
  never_answered_count: string | number
  waiting_on_us_count: string | number
  waiting_on_them_count: string | number
  /** Contacts with any current waiting assessment; zero means nothing was assessed, not "nobody waits". */
  waiting_assessed_count: string | number
  /** Named apart from the page's `open_work_count`: both land in one result row. */
  open_work_facet_count: string | number
}

interface FacetValueRow {
  key: string
  label: string
  count: string | number
  sort_label: string
}

/** A facet continuation carries the last (lower-cased name, key) pair it returned. */
function facetPosition(encoded: string): { sortLabel: string; key: string } {
  let value: unknown
  try {
    value = JSON.parse(encoded)
  } catch {
    throw new ContactListCursorError('invalid_cursor')
  }
  if (
    !Array.isArray(value) ||
    value.length !== 2 ||
    typeof value[0] !== 'string' ||
    typeof value[1] !== 'string'
  )
    throw new ContactListCursorError('invalid_cursor')
  return { sortLabel: value[0], key: value[1] }
}

const FACET_SOURCES: Record<string, string> = {
  company: 'contact_company',
  hat: 'contact_hats',
  initiative: 'initiative_stakeholder',
  label: 'contact_label_membership',
  group: 'contact_group_membership',
  tag: 'person',
}

/** The page columns are null only on the one row a page without rows returns. */
type OverviewStatementRow = SummaryRow &
  FacetSummaryRow & { groups: GroupRow[] } & (
    | ContactListRow
    | { [Column in keyof ContactListRow]: null }
  )

interface ContactViewPreferenceRow {
  quiet_after_days: number
  record_version: number
}

type MailQuality = 'complete' | 'partial' | 'unknown'

const toNumber = (value: string | number | null | undefined): number => Number(value ?? 0)

function cursorSecretFromEnvironment(): Buffer {
  const material =
    process.env.CONTACTS_CURSOR_SECRET ||
    process.env.JWT_SECRET ||
    process.env.SUPABASE_JWT_SECRET ||
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    'contacts-list-development-cursor-secret-material'
  return Buffer.from(material)
}

function normalizeQuery(input: unknown): ContactsV2ListQuery {
  const parsed = ContactsV2ListQuerySchema.safeParse(input)
  if (!parsed.success || !PAGE_SIZES.has(parsed.data.page_size)) {
    throw new ContactListReadError('invalid_query')
  }
  return parsed.data
}

function normalizeFacetQuery(input: unknown) {
  const parsed = ContactsV2FacetQuerySchema.safeParse(input)
  if (!parsed.success || !PAGE_SIZES.has(parsed.data.page_size)) {
    throw new ContactListReadError('invalid_query')
  }
  return parsed.data
}

/**
 * Maintained contact groups (F-3/M6) arrive with their own migration. Measured on each read, so
 * the group facet and the group filter start working the moment M6 is applied — and until then a
 * group filter is refused by name rather than quietly matching everything or nothing.
 */
async function contactGroupSourcesReady(db: Kysely<Database>): Promise<boolean> {
  const result = await sql<{ ready: boolean }>`select
    to_regclass('public.contact_group') is not null
    and to_regclass('public.contact_group_membership') is not null as ready`.execute(db)
  return result.rows[0]?.ready === true
}

async function organizationSourcesReady(db: Kysely<Database>): Promise<boolean> {
  const result = await sql<{ ready: boolean }>`select
    to_regclass('public.contact_label') is not null
    and to_regclass('public.contact_label_membership') is not null
    and to_regclass('public.contact_favourite') is not null
    and to_regclass('public.contact_view_preference') is not null as ready`.execute(db)
  return result.rows[0]?.ready === true
}

function sourceWatermark(accounts: readonly AccountScopeRow[]): string | null {
  if (!accounts.length) return null
  const latestPerAccount = accounts.map(
    (account) =>
      [account.last_full_sync_at, account.last_delta_sync_at]
        .filter((value): value is Date => value instanceof Date)
        .sort((a, b) => b.getTime() - a.getTime())[0] ?? null
  )
  if (latestPerAccount.some((value) => value === null)) return null
  return latestPerAccount.sort((a, b) => a!.getTime() - b!.getTime())[0]!.toISOString()
}

const RECIPIENT_COLUMNS = [
  'to_addrs',
  'to_emails_norm',
  'cc_addrs',
  'cc_emails_norm',
  'bcc_addrs',
  'bcc_emails_norm',
] as const

/** One recipient column as a JSON array; a missing or non-array value has no recipients. */
function recipientArray(column: (typeof RECIPIENT_COLUMNS)[number]): RawBuilder<unknown> {
  const value = sql.ref(`em.${column}`)
  return sql`case when jsonb_typeof(coalesce(${value}, '[]'::jsonb)) = 'array'
    then coalesce(${value}, '[]'::jsonb) else '[]'::jsonb end`
}

/** Provider header shapes: Google/Microsoft arrays and IMAP objects; never infer from content. */
function bulkHeaderPredicate(): RawBuilder<unknown> {
  return sql`case jsonb_typeof(em.raw_headers)
    when 'array' then exists (
      select 1 from jsonb_array_elements(em.raw_headers) header(value)
      where lower(header.value->>'name') in ('list-unsubscribe', 'list-id')
        or (lower(header.value->>'name') = 'precedence'
          and lower(btrim(header.value->>'value')) in ('bulk', 'list', 'junk'))
    )
    when 'object' then exists (
      select 1 from jsonb_each(em.raw_headers) header(name, value)
      where lower(header.name) in ('list', 'list-unsubscribe', 'list-id')
        or (lower(header.name) = 'precedence'
          and lower(btrim(header.value #>> '{}')) in ('bulk', 'list', 'junk'))
    )
    else false end`
}

/** Exactly the messages the mail pass reads: the principal's own, in their active mailboxes. */
function mailMessageScope(
  scope: ContactListScope,
  accounts: readonly AccountScopeRow[]
): RawBuilder<unknown> {
  const accountIds = accounts.map((account) => account.id)
  const accountFilter = accountIds.length
    ? sql`em.source_account_id in (${sql.join(accountIds.map((id) => sql`${id}::uuid`))})`
    : sql`false`
  return sql`em.tenant_id = ${scope.tenantId}::uuid
      and em.user_id = ${scope.principalId}::uuid
      and ${accountFilter}
      and em.deleted_at is null
      and coalesce(em.sent_at, em.received_at) is not null`
}

/**
 * Communication metrics for every candidate person, from ONE pass over the principal's mail.
 *
 * Each in-scope message is expanded once into its participants (the sender, plus every entry of
 * the six recipient columns), hash-joined to the candidate persons' normalized addresses, and
 * reduced per (person, message) to its strongest role: from, then to, then cc/bcc.
 * Only direct traffic contributes to the relationship and its last-contact timestamp.
 * A per-person lateral scan of the same mail grows with persons x messages and took ~17 s for a 75-person, 19k-message mailbox.
 *
 * `accounts === null` yields no metrics; it is for reads that never project them.
 */
export function mailMetricCtes(
  scope: ContactListScope,
  predicate: RawBuilder<unknown>,
  accounts: readonly AccountScopeRow[] | null,
  selfAddresses: readonly string[] | null
): RawBuilder<unknown> {
  if (accounts === null) {
    return sql`mail_metric as (
      select null::uuid as person_id, null::int as inbound_count, null::int as outbound_count,
        null::int as cc_count, null::int as bulk_count, null::uuid[] as account_ids,
        null::int as total_count, null::timestamptz as last_contact_at, null::text as last_sender
      where false
    )`
  }
  // Company last-mail projection retains its existing participation semantics (outside S1).
  const directOnly = selfAddresses !== null
  const ownSender = selfAddresses?.length
    ? sql`em.from_email_norm in (${sql.join(selfAddresses.map((address) => sql`${address}`))})`
    : sql`false`
  const inbound = directOnly ? sql`role = 1 and not is_bulk` : sql`role = 1`
  const outbound = directOnly ? sql`role = 2 and own_sender` : sql`role <> 1`
  const direct = sql`((${inbound}) or (${outbound}))`
  const email = sql`coalesce(email.value->>'email', email.value->>'address', email.value->>'value',
    email.value #>> '{}')`
  // A contact's addresses are its legacy record plus its canonical email links, current or
  // ended: an address it used to have still resolves the mail it was used in.
  return sql`candidate_address as (
    select distinct p.id as person_id, address.value as address
    from contact p
    cross join lateral (
      select lower(nullif(btrim(${email}), '')) as value
      from jsonb_array_elements(
        case when jsonb_typeof(p.contacts->'emails') = 'array' then p.contacts->'emails' else '[]'::jsonb end
        || jsonb_build_array(to_jsonb(p.contacts->>'email'))
      ) email(value)
      union all
      select address_point.value_norm
      from public.contact_channel_link address_link
      join public.contact_point address_point on address_point.id = address_link.contact_point_id
        and address_point.tenant_id = address_link.tenant_id
      where address_link.tenant_id = p.tenant_id and address_link.person_id = p.id
        and address_link.type = 'email'
    ) address
    where ${predicate} and address.value is not null
  ), address_map as (
    select coalesce(jsonb_object_agg(address, person_ids), '{}'::jsonb) as map
    from (
      select address, jsonb_agg(person_id) as person_ids
      from candidate_address group by address
    ) grouped
  ), person_message as (
    -- Each participant is looked up in an address -> persons map built once from the
    -- candidates, and reduced to one direction per (person, message) inside the per-message
    -- lateral. There is no message x person join and no global (person, message) grouping:
    -- jsonb_array_elements is estimated at 100 rows, and given either the planner walked
    -- email_message in primary-key order (3.8-4.6 s warm, 26.8 s cold for 109k messages).
    select matched.person_id, em.id as message_id,
      coalesce(em.internet_message_id, em.id::text) as message_key,
      coalesce(em.sent_at, em.received_at) as occurred_at, matched.role,
      em.source_account_id, em.message_kind, ${bulkHeaderPredicate()} as is_bulk,
      ${ownSender} as own_sender
    from email_message em
    cross join address_map
    cross join lateral (
      select person.id::uuid as person_id, min(participant.role) as role
      from (
        select em.from_email_norm as address, 1 as role
        union all
        select lower(coalesce(recipient.value->>'email', recipient.value->>'address',
          recipient.value->>'value', recipient.value #>> '{}')), 2
        from jsonb_array_elements(${sql.join(RECIPIENT_COLUMNS.slice(0, 2).map(recipientArray), sql` || `)}) recipient(value)
        union all
        select lower(coalesce(recipient.value->>'email', recipient.value->>'address',
          recipient.value->>'value', recipient.value #>> '{}')), 3
        from jsonb_array_elements(${sql.join(RECIPIENT_COLUMNS.slice(2).map(recipientArray), sql` || `)}) recipient(value)
      ) participant
      cross join lateral jsonb_array_elements_text(address_map.map -> participant.address) person(id)
      group by person.id
    ) matched
    where ${mailMessageScope(scope, accounts)}
      ${directOnly ? sql`and coalesce(em.message_kind, '') not in ('draft', 'sara_draft')` : sql``}
  ), mail_metric as (
    select person_id,
      count(distinct message_key) filter (where ${inbound})::int as inbound_count,
      count(distinct message_key) filter (where ${outbound})::int as outbound_count,
      count(distinct message_key) filter (where role = 3)::int as cc_count,
      count(distinct message_key) filter (where role = 1 and is_bulk)::int as bulk_count,
      array_agg(distinct source_account_id) as account_ids,
      (count(distinct message_key) filter (where ${inbound})
        + count(distinct message_key) filter (where ${outbound}))::int as total_count,
      max(occurred_at) filter (where ${direct}) as last_contact_at,
      (array_agg(case when ${inbound} then 'inbound' else 'outbound' end
        order by occurred_at desc, message_id desc) filter (where ${direct}))[1] as last_sender
    from person_message
    group by person_id
  )`
}

/** What one list read learned about its mail metrics; carries no personal data. */
export interface ContactListMailMetricDiagnostics {
  outcome: MailMetricCacheOutcome
  /** Another read of the same scope was computing; this one waited for it. */
  waited: boolean
  /** Milliseconds spent in the statement that checks the revisions and, on a miss, runs the mail pass. */
  ms: number
  /** Opaque prefix of the scope key (tenant, principal, mail accounts); never an identifier. */
  scope: string | null
  entry_bytes: number | null
  computed_at: string | null
  cache_entries: number
  cache_bytes: number
}

/** Per-attempt state of the mail-metric cache, so a failed attempt can be repeated without it. */
interface MailMetricCacheUse {
  involved: boolean
  scopeKey: string | null
  diagnostics: ContactListMailMetricDiagnostics | null
}

const mailMetricDiagnosticsByRequest = new WeakMap<object, ContactListMailMetricDiagnostics>()

/** The mail-metric diagnostics of the list read this request performed, if it performed one. */
export function contactListMailMetricDiagnostics(
  request: FastifyRequest
): ContactListMailMetricDiagnostics | null {
  return mailMetricDiagnosticsByRequest.get(request) ?? null
}

/**
 * The mail metrics of every listable contact of the tenant, checked against the cache by the
 * database itself, as one scalar subquery returning one JSON object.
 *
 * The statement measures the tenant epoch and the address digest, measures the mail revision only
 * when the epoch differs from the cached one, and runs the mail pass only when the cached
 * revisions do not match what it measured: PostgreSQL evaluates an uncorrelated subquery inside a
 * CASE branch on first use, so the branches not taken cost nothing. Because all of it runs in the
 * list read's own repeatable-read snapshot, the revisions and the rows describe the same state.
 *
 * The mail revision counts messages and hashes their id, updated_at and message_kind.
 * The email_message_set_updated_at trigger covers changes to the mail pass inputs, and hashing
 * message_kind also covers the kind backfill that preserves updated_at.
 * The address revision also includes the principal's own addresses.
 *
 * The scope includes active and inactive contacts. A contact's numbers depend only on its own
 * addresses and the principal's mail, so the same rows serve every list filter, sort and page.
 */
function mailMetricProbeSql(
  scope: ContactListScope,
  accounts: readonly AccountScopeRow[],
  candidate: MailMetricCacheEntry | null,
  trustEpoch: boolean,
  selfAddresses: readonly string[] | null
): RawBuilder<unknown> {
  const cachedEpoch = trustEpoch ? (candidate?.epoch ?? null) : null
  const cachedMail = candidate?.mailRevision ?? null
  const cachedAddress = candidate?.addressRevision ?? null
  return sql`(with ${mailMetricCtes(scope, buildContactListPredicate(scope, { activity: 'all' }), accounts, selfAddresses)},
  revision as materialized (
    select
      (select epoch::text from public.board_query_epoch_current
        where tenant_id = ${scope.tenantId}::uuid) as epoch,
      (select count(*)::text || ':' || md5(coalesce(string_agg(
          person_id::text || '=' || address, ',' order by person_id, address), ''))
        from candidate_address) || ':' || md5(${JSON.stringify(selfAddresses === null ? null : [...selfAddresses].sort())}::text) as address_revision
  ), checked as materialized (
    select revision.epoch, revision.address_revision,
      case when revision.epoch is not null and revision.epoch = ${cachedEpoch}::text
        then ${cachedMail}::text
        else (select count(*)::text || ':' || coalesce(sum(hashtextextended(
            em.id::text || ':' || em.updated_at::text || ':' || coalesce(em.message_kind, ''), 0)), 0)::text
          from email_message em
          where ${mailMessageScope(scope, accounts)}) end as mail_revision
    from revision
  )
  select jsonb_build_object(
    'rls_tenant', current_setting('app.tenant_id', true),
    'epoch', checked.epoch,
    'address_revision', checked.address_revision,
    'mail_revision', checked.mail_revision,
    'metrics', case when checked.mail_revision = ${cachedMail}::text
        and checked.address_revision = ${cachedAddress}::text then null
      else (select coalesce(jsonb_agg(jsonb_build_object(
          'person_id', person_id, 'inbound_count', inbound_count,
          'outbound_count', outbound_count, 'total_count', total_count,
          'cc_count', cc_count, 'bulk_count', bulk_count, 'account_ids', account_ids,
          'last_contact_at', to_char(last_contact_at at time zone 'UTC',
            'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
          'last_sender', last_sender) order by person_id), '[]'::jsonb)
        from mail_metric) end)
  from checked)`
}

/** `mail_metric` read back from rows the mail pass produced earlier; microseconds are preserved. */
function cachedMailMetricCte(metricsJson: string): RawBuilder<unknown> {
  return sql`mail_metric as (
    select person_id, inbound_count, outbound_count, cc_count, bulk_count, account_ids,
      total_count, last_contact_at, last_sender
    from jsonb_to_recordset(${metricsJson}::jsonb) as cached_metric(person_id uuid,
      inbound_count int, outbound_count int, cc_count int, bulk_count int, account_ids uuid[],
      total_count int, last_contact_at timestamptz,
      last_sender text)
  )`
}

function parseMailMetricProbe(value: unknown, scope: ContactListScope): MailMetricProbe | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  // The rows were read under this connection's tenant context; if that is set and is not the
  // scope's tenant, they are not this scope's rows and are neither used nor kept.
  if (typeof row.rls_tenant === 'string' && row.rls_tenant && row.rls_tenant !== scope.tenantId)
    return null
  if (typeof row.mail_revision !== 'string' || typeof row.address_revision !== 'string') return null
  if (row.metrics !== null && !Array.isArray(row.metrics)) return null
  return {
    epoch: typeof row.epoch === 'string' ? row.epoch : null,
    mailRevision: row.mail_revision,
    addressRevision: row.address_revision,
    metrics: row.metrics as readonly unknown[] | null,
  }
}

/**
 * Opens the cache for one list read. The scope key is built from the authenticated tenant and
 * principal and from the principal's own active mail accounts as just read from the database;
 * nothing the client sent takes part in it.
 */
async function openMailMetricProbe(
  scope: ContactListScope,
  accounts: readonly AccountScopeRow[],
  use: MailMetricCacheUse,
  selfAddresses: readonly string[] | null,
  family: 'contacts' | 'company-mail' = 'contacts'
) {
  if (!accounts.length) return null
  const scopeKey = mailMetricScopeKey(
    scope.tenantId,
    scope.principalId,
    accounts.map((account) => account.id),
    family
  )
  const ticket = await mailMetricCache.begin(scopeKey)
  use.involved = true
  use.scopeKey = scopeKey
  const startedAt = performance.now()
  return {
    sql: mailMetricProbeSql(scope, accounts, ticket.candidate, ticket.trustEpoch, selfAddresses),
    release: ticket.release,
    settle(value: unknown): string | null {
      try {
        const probe = parseMailMetricProbe(value, scope)
        const result = probe
          ? mailMetricCache.settle(scopeKey, ticket, probe)
          : { outcome: 'bypass' as const, metricsJson: null, entryBytes: null, computedAt: null }
        if (result.outcome === 'bypass') use.involved = false
        const stats = mailMetricCache.stats()
        use.diagnostics = {
          outcome: result.outcome,
          waited: ticket.waited,
          ms: Math.round((performance.now() - startedAt) * 10) / 10,
          scope: scopeKey.slice(0, 12),
          entry_bytes: result.entryBytes,
          computed_at:
            result.computedAt === null ? null : new Date(result.computedAt).toISOString(),
          cache_entries: stats.entries,
          cache_bytes: stats.bytes,
        }
        return result.metricsJson
      } finally {
        ticket.release()
      }
    },
  }
}

/**
 * The contact's current waiting assessments, and the record of the run that produced them.
 *
 * The run record is what keeps a waiting value honest: a conversation the rule assessor could not
 * decide gets NO assessment row (the `value` vocabulary has no "unknown"), so without
 * `threads_unknown` a contact with three decided and seven undecided conversations would read as
 * a complete "nobody is waiting". `runsAvailable` is false until that migration is applied, and
 * the join then behaves exactly as it did before it existed.
 */
function currentWaitingJoin(
  enabled: boolean,
  runsAvailable: boolean,
  scope: ContactListScope
): RawBuilder<unknown> {
  const run = runsAvailable
    ? sql`left join lateral (
        select threads_unknown, coverage, assessed_at, reason_code
        from contact_waiting_assessment_run
        where tenant_id = ${scope.tenantId}::uuid
          and principal_id = ${scope.principalId}::uuid
          and contact_id = p.id
          and policy_version = ${WAITING_RULE_POLICY_VERSION}
      ) waiting_run on true`
    : sql`left join lateral (
        select null::int as threads_unknown, null::text as coverage,
          null::timestamptz as assessed_at, null::text as reason_code
      ) waiting_run on true`
  if (!enabled) {
    return sql`left join lateral (
      select null::int as total_count, 0::int as us_count, 0::int as them_count,
        0::int as none_count, null::text as source
    ) waiting on true
    ${run}`
  }
  return sql`left join lateral (
    select count(*)::int as total_count,
      count(*) filter (where value = 'us')::int as us_count,
      count(*) filter (where value = 'them')::int as them_count,
      count(*) filter (where value = 'none')::int as none_count,
      -- The strongest authority behind this contact's current rows; a manual assessment wins.
      (array_agg(source order by case source when 'manual' then 0
        when 'canonical' then 1 else 2 end))[1] as source
    from contact_waiting_assessment
    where tenant_id = ${scope.tenantId}::uuid
      and principal_id = ${scope.principalId}::uuid
      and contact_id = p.id
      and (valid_until is null or valid_until > now())
  ) waiting on true
  ${run}`
}

function quietCutoff(now: Date, days: number): string {
  return new Date(now.getTime() - days * 86_400_000).toISOString()
}

function viewPredicate(
  view: string | undefined,
  now: Date,
  quietAfterDays: number
): RawBuilder<unknown> {
  switch (view ?? 'all') {
    case 'all':
      return sql`true`
    case 'favourites':
      return sql`is_favourite = true`
    case 'label':
      return sql`cardinality(label_ids) > 0`
    case 'frequent':
      return sql`mail_quality = 'complete' and total_count >= ${FREQUENT_THRESHOLD}`
    case 'gone_quiet':
      // "Nothing for N days" is an absence: a mail window shorter than N cannot establish it, and
      // the contacts it would list are only the ones whose silence happens to fall inside it.
      return sql`mail_quality = 'complete'
        and window_since <= ${quietCutoff(now, quietAfterDays)}::timestamptz
        and last_contact_at is not null
        and last_contact_at < ${quietCutoff(now, quietAfterDays)}::timestamptz`
    case 'last_from_contact':
      return sql`mail_quality <> 'unknown' and last_sender = 'inbound'`
    case 'last_from_us':
      return sql`mail_quality <> 'unknown' and last_sender = 'outbound'`
    case 'never_answered_recorded':
      return sql`mail_quality = 'complete' and inbound_count > 0 and outbound_count = 0`
    case 'waiting_on_us':
      return sql`waiting_quality <> 'unknown' and waiting_us_count > 0`
    case 'waiting_on_them':
      return sql`waiting_quality <> 'unknown' and waiting_them_count > 0`
    case 'open_work':
      return sql`open_work_count > 0`
    default:
      throw new ContactListReadError('unsupported_view')
  }
}

function orderSql(order: ContactListOrder): RawBuilder<unknown> {
  return order === 'desc' ? sql`desc` : sql`asc`
}

/** Recomputed from sync state on every read; only account IDs belong in the mail cache. */
export function contactMailWindow(accountIds: RawBuilder<unknown>): RawBuilder<unknown> {
  return sql`select
    case when count(*) > 0 and bool_and(account.quality = 'complete_since') then 'complete'
      when bool_or(account.quality in ('complete_since', 'partial')) then 'partial'
      else 'unknown' end as mail_quality,
    case when count(*) > 0 and bool_and(account.quality = 'complete_since')
      then max(account.since) else null end as window_since
    from account_window account
    where case when coalesce(cardinality(${accountIds}), 0) > 0
      then account.account_id = any(${accountIds})
      else account.quality = 'complete_since' end`
}

function mailWindowSummary(now: Date, quietAfterDays: number): RawBuilder<unknown> {
  return sql`count(*)::text as all_count,
    count(*) filter (where mail_quality = 'complete')::text as mail_complete_count,
    count(*) filter (where mail_quality <> 'unknown')::text as mail_known_count,
    count(*) filter (where mail_quality = 'complete'
      and window_since <= ${quietCutoff(now, quietAfterDays)}::timestamptz)::text as quiet_assessable_count`
}

function contactAccountWindowCte(mail: MailCoverage): RawBuilder<unknown> {
  return sql`account_window as (
    select * from jsonb_to_recordset(${JSON.stringify(accountWindowRows(mail))}::jsonb)
      as account(account_id uuid, quality text, since timestamptz)
  )`
}

function contactIsSelf(selfAddresses: readonly string[]): RawBuilder<unknown> {
  // The principal's own contact card is not a relationship: it appears in every one of their
  // messages, so its counts would be the scale every other bar is measured against.
  const selfList = () => sql.join(selfAddresses.map((address) => sql`${address}`))
  return selfAddresses.length
    ? sql`(exists (select 1 from jsonb_array_elements(
        case when jsonb_typeof(p.contacts->'emails') = 'array' then p.contacts->'emails' else '[]'::jsonb end
        || jsonb_build_array(to_jsonb(p.contacts->>'email'))) own(value)
        where lower(nullif(btrim(coalesce(own.value->>'email', own.value->>'address', own.value->>'value',
          own.value #>> '{}')), '')) in (${selfList()}))
      or exists (select 1 from public.contact_channel_link own_link
        join public.contact_point own_point on own_point.id = own_link.contact_point_id
          and own_point.tenant_id = own_link.tenant_id
        where own_link.tenant_id = p.tenant_id and own_link.person_id = p.id
          and own_link.type = 'email' and own_point.value_norm in (${selfList()})))`
    : sql`false`
}

function contactMailJoins(selfAddresses: readonly string[]): RawBuilder<unknown> {
  return sql`left join mail_metric metrics on metrics.person_id = p.id
    cross join lateral (${contactMailWindow(sql`metrics.account_ids`)}) contact_window
    cross join lateral (select ${contactIsSelf(selfAddresses)} as is_self) self`
}

const contactMailColumns = sql`case when contact_window.mail_quality = 'unknown' or self.is_self then null else coalesce(metrics.inbound_count, 0) end::int as inbound_count,
      case when contact_window.mail_quality = 'unknown' or self.is_self then null else coalesce(metrics.outbound_count, 0) end::int as outbound_count,
      case when contact_window.mail_quality = 'unknown' or self.is_self then null else coalesce(metrics.cc_count, 0) end::int as cc_count,
      case when contact_window.mail_quality = 'unknown' or self.is_self then null else coalesce(metrics.bulk_count, 0) end::int as bulk_count,
      case when contact_window.mail_quality = 'unknown' or self.is_self then null else coalesce(metrics.total_count, 0) end::int as total_count,
      case when self.is_self then null else metrics.last_contact_at end as last_contact_at,
      case when contact_window.mail_quality = 'unknown' or self.is_self then null else metrics.last_sender end as last_sender,
      contact_window.mail_quality, contact_window.window_since`

/**
 * `candidate` is every person the list predicate admits, before any view filter, and is
 * materialized so a statement that reads it more than once still computes its mail metrics once.
 * `filtered` applies the view; `ranked` numbers it in list order.
 */
function buildCandidateCte(
  scope: ContactListScope,
  query: ContactsV2ListQuery,
  accounts: readonly AccountScopeRow[],
  mail: MailCoverage,
  waitingAvailable: boolean,
  now: Date,
  quietAfterDays = DEFAULT_QUIET_AFTER_DAYS,
  options: {
    mailMetrics?: boolean
    /** Rows of an earlier mail pass that the database confirmed still apply to this snapshot. */
    mailMetricsJson?: string | null
    selfAddresses?: readonly string[]
    /** `contact_waiting_assessment_run` exists, so unknown conversations can be counted. */
    waitingRunAvailable?: boolean
    mailProjection?: boolean
  } = {}
): RawBuilder<unknown> {
  const predicate = buildContactListPredicate(scope, query)
  const mailMetrics =
    options.mailMetrics !== false && typeof options.mailMetricsJson === 'string'
      ? cachedMailMetricCte(options.mailMetricsJson)
      : mailMetricCtes(scope, predicate, options.mailMetrics === false ? null : accounts, options.selfAddresses ?? [])
  const waiting = currentWaitingJoin(waitingAvailable, options.waitingRunAvailable === true, scope)
  const structure = structureColumns(
    listStructure(query.group, query.sort),
    query.sort,
    query.order,
    { week: quietCutoff(now, 7), quiet: quietCutoff(now, quietAfterDays) }
  )
  const order = orderSql(query.order)
  return sql`${mailMetrics}, ${contactAccountWindowCte(mail)}, candidate as materialized (
    select
      p.id,
      p.is_active,
      (select ref.id from public.object_ref ref
        where ref.tenant_id = p.tenant_id and ref.object_type = 'contact'
          and ref.object_id = p.id and ref.deleted_at is null) as object_ref_id,
      -- A contact whose name is not known is listed, sorted and filed under its nickname or
      -- address (the detail page does the same), never under an invented name or a "#" group.
      coalesce(
        nullif(concat_ws(' ', nullif(btrim(p.first_name), ''), nullif(btrim(p.last_name), '')), ''),
        nullif(btrim(p.nickname), ''),
        nullif(btrim(p.contacts->>'email'), ''), nullif(btrim(p.contacts->'emails'->0->>'value'), ''),
        nullif(btrim(p.contacts->'emails'->0->>'email'), ''), nullif(btrim(p.contacts->>'phone'), '')
      ) as display_name,
      nullif(p.last_name, '') as last_name_raw,
      company.name as company_name,
      ${options.mailProjection ? sql`` : sql`
      upper(coalesce(
        nullif(left(concat_ws('', left(nullif(btrim(p.first_name), ''), 1),
          left(nullif(btrim(p.last_name), ''), 1)), 2), ''),
        left(coalesce(nullif(btrim(p.nickname), ''), nullif(btrim(p.contacts->>'email'), ''),
          nullif(btrim(p.contacts->'emails'->0->>'value'), ''),
          nullif(btrim(p.contacts->'emails'->0->>'email'), '')), 1)
      )) as initials,
      p.avatar_url,
      coalesce(nullif(btrim(p.contacts->>'email'), ''), nullif(btrim(p.contacts->>'phone'), ''),
        nullif(btrim(p.contacts->'emails'->0->>'value'), ''), nullif(btrim(p.contacts->'emails'->0->>'email'), '')) as primary_channel,
      coalesce(nullif(btrim(p.contacts->>'email'), ''), nullif(btrim(p.contacts->'emails'->0->>'value'), ''),
        nullif(btrim(p.contacts->'emails'->0->>'email'), '')) as primary_email,
      (select coalesce(jsonb_agg(address order by address),'[]'::jsonb) from (
        select distinct lower(btrim(value)) as address from (
          select coalesce(email.value->>'email',email.value->>'address',email.value->>'value',email.value #>> '{}') as value
          from jsonb_array_elements(case when jsonb_typeof(p.contacts->'emails')='array'
            then p.contacts->'emails' else '[]'::jsonb end || jsonb_build_array(to_jsonb(p.contacts->>'email'))) email(value)
          union all
          select point.value_norm from public.contact_channel_link link
          join public.contact_point point on point.tenant_id=link.tenant_id and point.id=link.contact_point_id
          where link.tenant_id=p.tenant_id and link.person_id=p.id and link.type='email' and link.valid_to is null
        ) channels where nullif(btrim(value),'') is not null
      ) addresses) as emails,
      coalesce(nullif(btrim(p.contacts->>'phone'), ''), nullif(btrim(p.contacts->'phones'->0->>'value'), ''),
        nullif(btrim(p.contacts->'phones'->0->>'number'), '')) as primary_phone,
      coalesce(nullif(btrim(company.role_title), ''), nullif(btrim(p.contacts->>'role'), '')) as job_title,
      open_work.open_work_items,
      p.tags,
      coalesce(nullif(to_jsonb(p)->>'record_version', '')::int, 1) as record_version,
      `}
      coalesce(open_work.open_work_count, 0)::int as open_work_count,
      labels.ids as label_ids,
      exists (select 1 from public.contact_favourite favourite
        where favourite.tenant_id = p.tenant_id and favourite.contact_id = p.id
          and favourite.user_id = ${scope.principalId}::uuid and favourite.is_favourite) as is_favourite,
      p.updated_at,
      case when waiting.total_count is null then 'unknown'
        when waiting.total_count = 0 and waiting_run.assessed_at is null then 'unknown'
        when waiting_run.coverage = 'unknown' then 'unknown'
        when coalesce(waiting_run.threads_unknown, 0) > 0 or waiting_run.coverage = 'partial'
          or waiting.us_count > 0 or waiting.them_count > 0 then 'partial'
        else 'complete' end as waiting_quality,
      -- 'none' only once a run has actually looked: no conversation at all plus a finished run
      -- is a measured "nobody is waiting"; no run at all stays null, which reads as unknown.
      case when waiting.total_count is null then null
        when waiting.us_count > 0 then 'us'
        when waiting.them_count > 0 then 'them'
        when waiting.total_count = 0 and waiting_run.assessed_at is null then null
        else 'none' end as waiting_value,
      coalesce(waiting.us_count, 0)::int as waiting_us_count,
      coalesce(waiting.them_count, 0)::int as waiting_them_count,
      coalesce(waiting.none_count, 0)::int as waiting_none_count,
      coalesce(waiting_run.threads_unknown, 0)::int as waiting_unknown_count,
      waiting.source as waiting_source,
      waiting_run.assessed_at as waiting_assessed_at,
      waiting_run.reason_code as waiting_reason_code,
      self.is_self,
      ${contactMailColumns}
    from contact p
    left join lateral (
      select c.name, cc.role_title
      from contact_company cc
      join company c on c.id = cc.company_id and c.tenant_id = cc.tenant_id
      where cc.contact_id = p.id and cc.tenant_id = p.tenant_id and cc.is_current = true
      order by cc.is_primary desc, cc.created_at desc, c.id asc
      limit 1
    ) company on true
    left join lateral (
      select coalesce(array_agg(membership.label_id order by membership.label_id), '{}'::uuid[]) as ids
      from public.contact_label_membership membership
      join public.contact_label label on label.tenant_id = membership.tenant_id
        and label.id = membership.label_id and label.archived_at is null
      where membership.tenant_id = p.tenant_id and membership.contact_id = p.id
    ) labels on true
    ${contactMailJoins(options.selfAddresses ?? [])}
    ${openWorkJoin(scope.tenantId)}
    ${waiting}
    where ${predicate}
  ), filtered as (
    select candidate.*, ${structure.sortKey} as sort_key,
      ${structure.groupKey} as group_key,
      ${structure.groupLabel} as group_label
    from candidate
    where ${viewPredicate(query.view, now, quietAfterDays)}
  ), ranked as (
    select filtered.*, row_number() over (order by sort_key ${order}, id ${order})::int as ordinal
    from filtered
  )`
}

async function loadSelfAddresses(trx: Kysely<Database>, scope: ContactListScope) {
  return (
    await sql<{ address: string }>`select distinct address from (
      select lower(nullif(btrim(account_email), '')) as address from integration_account
      where tenant_id = ${scope.tenantId}::uuid and ${mailboxReadAccountPredicate('integration_account', scope.principalId, false)}
      union all
      select lower(nullif(btrim(email), '')) from user_profiles
      where tenant_id = ${scope.tenantId}::uuid and user_id = ${scope.principalId}::uuid
    ) own where address is not null`.execute(trx)
  ).rows.map((row) => row.address)
}

/**
 * What every list read needs besides the query: the principal's mail accounts, whether waiting
 * assessments exist, the stored quiet threshold and the principal's own addresses.
 */
async function loadListReadContext(
  trx: Kysely<Database>,
  scope: ContactListScope,
  now: Date,
  mailMetricUse: MailMetricCacheUse | null,
  deferMail = false
) {
  const { accounts, mail } = deferMail
    ? { accounts: await loadPrincipalMailAccounts(trx, scope), mail: NO_MAIL_ACCOUNT_COVERAGE }
    : await loadPrincipalMailContext(trx, scope, now)
  const selfAddresses = await loadSelfAddresses(trx, scope)
  // The cache check rides on a statement this read issues anyway, so a list read costs the same
  // number of round trips with the cache as without it.
  const probe = mailMetricUse ? await openMailMetricProbe(scope, accounts, mailMetricUse, selfAddresses) : null
  const relation = await sql<{
    relation: string | null
    run_relation: string | null
    mail_metric_probe?: unknown
  }>`select to_regclass('public.contact_waiting_assessment')::text as relation,
    to_regclass('public.contact_waiting_assessment_run')::text as run_relation${
      probe ? sql`, ${probe.sql} as mail_metric_probe` : sql``
    }`
    .execute(trx)
    .catch((error: unknown) => {
      probe?.release()
      throw error
    })
  const mailMetricsJson = probe ? probe.settle(relation.rows[0]?.mail_metric_probe) : null
  const waitingAvailable = relation.rows[0]?.relation !== null
  const waitingRunAvailable = relation.rows[0]?.run_relation != null
  const preference = (
    await sql<ContactViewPreferenceRow>`select quiet_after_days,
    record_version from public.contact_view_preference
    where tenant_id = ${scope.tenantId}::uuid and user_id = ${scope.principalId}::uuid`.execute(trx)
  ).rows[0]
  const quietAfterDays = preference?.quiet_after_days ?? DEFAULT_QUIET_AFTER_DAYS
  return {
    accounts,
    mail,
    waitingAvailable,
    waitingRunAvailable,
    preference,
    quietAfterDays,
    selfAddresses,
    mailMetricsJson,
  }
}

/**
 * Runs a list read with the mail-metric cache and, if that attempt fails for any reason other
 * than a refused request, once more without it: a cache problem must cost time, never the list.
 * A failed attempt keeps nothing, and drops what the scope had.
 */
async function withMailMetricCache<T>(
  request: FastifyRequest,
  run: (use: MailMetricCacheUse | null) => Promise<T>
): Promise<{ value: T; diagnostics: ContactListMailMetricDiagnostics | null }> {
  if (!mailMetricCacheEnabled()) return { value: await run(null), diagnostics: null }
  const use: MailMetricCacheUse = { involved: false, scopeKey: null, diagnostics: null }
  try {
    return { value: await run(use), diagnostics: use.diagnostics }
  } catch (error) {
    if (!use.involved || error instanceof ContactListReadError) throw error
    if (use.scopeKey) mailMetricCache.drop(use.scopeKey)
    request.log?.warn?.(
      { error_name: error instanceof Error ? error.name : 'unknown' },
      'Contacts list mail-metric cache attempt failed; reading without it'
    )
    return { value: await run(null), diagnostics: null }
  }
}

/** Principal-owned mailbox sources shared by the list projections. */
async function loadPrincipalMailAccounts(
  trx: Kysely<Database>,
  scope: ContactListScope
) {
  return trx
    .selectFrom('integration_account')
    .select(['id', 'provider', 'updated_at', 'last_full_sync_at', 'last_delta_sync_at'])
    .where('tenant_id', '=', scope.tenantId)
    .where('user_id', '=', scope.principalId)
    .where(mailboxReadAccountPredicate('integration_account', scope.principalId, false))
    .where('provider', 'in', [...MAIL_SOURCE_PROVIDERS])
    .$narrowType<{ provider: NotNull }>()
    .execute()
}

async function loadPrincipalMailContext(
  trx: Kysely<Database>,
  scope: ContactListScope,
  now: Date
) {
  const accounts = await loadPrincipalMailAccounts(trx, scope)
  const mail = await resolveMailCoverage(trx, {
    tenantId: scope.tenantId,
    principalId: scope.principalId,
    accounts,
    now,
  })
  return { accounts, mail }
}

/** A partly assessable view reports a lower bound; no assessable contacts means unknown. */
export function viewCountQuality(
  view: string | undefined,
  windows: MailWindowSummary,
  waitingAvailable: boolean,
  waitingAssessed: number
): MailQuality {
  const all = toNumber(windows.all_count)
  let assessed: number
  if (view === 'gone_quiet') assessed = toNumber(windows.quiet_assessable_count)
  else if (view === 'frequent' || view === 'never_answered_recorded')
    assessed = toNumber(windows.mail_complete_count)
  else if (view === 'last_from_contact' || view === 'last_from_us') {
    if (toNumber(windows.mail_known_count) === 0) return 'unknown'
    assessed = toNumber(windows.mail_complete_count)
    return assessed < all ? 'partial' : 'complete'
  } else if (view === 'waiting_on_us' || view === 'waiting_on_them') {
    if (!waitingAvailable) return 'unknown'
    assessed = waitingAssessed
  } else return 'complete'
  if (assessed === 0) return 'unknown'
  return assessed < all ? 'partial' : 'complete'
}

function responseCount(value: number, quality: MailQuality) {
  return quality === 'complete'
    ? exactCount(value)
    : quality === 'partial'
      ? lowerBoundCount(value)
      : unknownCount()
}

type ContactMailRow = Pick<
  ContactListRow,
  | 'inbound_count'
  | 'outbound_count'
  | 'cc_count'
  | 'bulk_count'
  | 'total_count'
  | 'last_contact_at'
  | 'last_sender'
  | 'mail_quality'
>

function contactMailFields(row: ContactMailRow) {
  const count = (value: number | null) =>
    value == null ? unknownCount() : responseCount(value, row.mail_quality)
  const total = row.total_count && row.total_count > 0 ? row.total_count : null
  return {
    copy_codes: ['contacts.list.display_name', `contacts.list.metrics.${row.mail_quality}`],
    ratio_bps: {
      inbound: total ? Math.round(((row.inbound_count ?? 0) * 10_000) / total) : null,
      outbound: total ? Math.round(((row.outbound_count ?? 0) * 10_000) / total) : null,
    },
    traffic: {
      inbound: count(row.inbound_count),
      outbound: count(row.outbound_count),
      total: count(row.total_count),
      copied: count(row.cc_count),
      bulk: count(row.bulk_count),
      last_sender: row.last_sender,
    },
    last_contact_at: row.last_contact_at?.toISOString() ?? null,
    relationship:
      row.mail_quality === 'unknown' || row.inbound_count === null || row.outbound_count === null
        ? null
        : relationshipPhrase(row.inbound_count, row.outbound_count),
  }
}

export class ContactListReadService {
  private readonly cursorSecret: Buffer
  private readonly now: () => Date

  constructor(
    private readonly db: Kysely<Database>,
    options: ContactListReadServiceOptions = {}
  ) {
    this.cursorSecret = options.cursorSecret ?? cursorSecretFromEnvironment()
    this.now = options.now ?? (() => new Date())
  }

  /**
   * Principal-scoped last-mail facts for the requested companies. The contact reader remains the owner of
   * mailbox authorization and coverage. A company direction is returned only when every linked
   * contact tied at the newest visible timestamp agrees; an ambiguous shared message stays unknown.
   * Message volume is deliberately absent because summing contact metrics would double-count a
   * message attributed to more than one linked contact.
   */
  async readCompanyMailProjection(
    request: FastifyRequest,
    companyIds: readonly string[]
  ): Promise<CompanyMailProjection> {
    const scope = await resolveAuthorizedContactListScope(this.db, request)
    const now = this.now()
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        const { accounts, mail } = await loadPrincipalMailContext(trx, scope, now)
        const quality = contractMailQuality(mail)
        const coverage = mailCoverageWire(mail)
        if (companyIds.length === 0 || quality === 'unknown') {
          return { quality, coverage, items: [] }
        }
        const predicate = buildContactListPredicate(scope, { company_ids: companyIds })
        const rows = (
          await sql<{
            company_id: string
            last_email_at: Date
            last_email_direction: 'inbound' | 'outbound' | null
          }>`with ${mailMetricCtes(scope, predicate, accounts, null)}, linked as (
            select cc.company_id, cc.contact_id, metric.last_contact_at, metric.last_sender
            from contact_company cc
            join contact p on p.id = cc.contact_id and p.tenant_id = cc.tenant_id
            join mail_metric metric on metric.person_id = p.id
            where cc.tenant_id = ${scope.tenantId}::uuid
              and cc.company_id = any(${companyIds}::uuid[])
              and cc.is_current = true
              and ${activeContactPredicate('p')}
              and metric.last_contact_at is not null
          ), latest as (
            select company_id, max(last_contact_at) as last_email_at
            from linked group by company_id
          )
          select latest.company_id, latest.last_email_at,
            case when count(distinct linked.last_sender) filter (
              where linked.last_contact_at = latest.last_email_at and linked.last_sender is not null
            ) = 1 then min(linked.last_sender) filter (
              where linked.last_contact_at = latest.last_email_at
            ) else null end as last_email_direction
          from latest
          join linked on linked.company_id = latest.company_id
          group by latest.company_id, latest.last_email_at
          order by latest.company_id`.execute(trx)
        ).rows
        return {
          quality,
          coverage,
          items: rows.map((row) => ({
            company_id: row.company_id,
            last_email_at: row.last_email_at.toISOString(),
            last_email_direction:
              row.last_email_direction === 'inbound' || row.last_email_direction === 'outbound'
                ? row.last_email_direction
                : null,
          })),
        }
      })
  }

  /**
   * Mail facts for one page of IDs, under the same contact and mailbox scope as overview.
   * Overview owns volume_bps because its scale uses the whole filtered list.
   */
  async readContactMailProjection(
    request: FastifyRequest,
    contactIds: readonly string[],
    activity?: ContactActivity
  ) {
    const scope = await resolveAuthorizedContactListScope(this.db, request)
    const now = this.now()
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        const { accounts, mail } = await loadPrincipalMailContext(trx, scope, now)
        const selfAddresses = await loadSelfAddresses(trx, scope)
        const predicate = sql`${buildContactListPredicate(scope, { activity })}
          and p.id = any(${contactIds}::uuid[])`
        const { rows } = await sql<ContactMailRow & { id: string }>`with
          ${mailMetricCtes(scope, predicate, accounts, selfAddresses)},
          ${contactAccountWindowCte(mail)}, contact_list_mail_v1 as (
            select p.id, ${contactMailColumns}
            from contact p
            ${contactMailJoins(selfAddresses)}
            where ${predicate}
          )
          select * from contact_list_mail_v1`.execute(trx)
        return {
          quality: contractMailQuality(mail),
          coverage: mailCoverageWire(mail),
          items: rows.map((row) => ({
            id: row.id,
            ...contactMailFields(row),
          })),
        }
      })
  }

  /** Reuses the list snapshot for the full-set mail counts and a continuation for this page. */
  async readContactMailPage(
    request: FastifyRequest,
    query: ContactsV2ListQuery,
    contactIds: readonly string[]
  ): Promise<ContactsV2ListMailPage> {
    if (!contactsListQueryDefersMail(query)) throw new ContactListReadError('invalid_query')
    const { value } = await withMailMetricCache(request, (mailMetricUse) =>
      this.readOnce(request, query, request.id, mailMetricUse, false, contactIds)
    )
    return value
  }

  async read(request: FastifyRequest, input: unknown, requestId = request.id) {
    const query = normalizeQuery(input)
    if (contactsListQueryDefersMail(query)) {
      return this.readOnce(request, query, requestId, null, true)
    }
    const startedAt = performance.now()
    const { value, diagnostics } = await withMailMetricCache(request, (mailMetricUse) =>
      this.readOnce(request, query, requestId, mailMetricUse)
    )
    if (diagnostics) {
      mailMetricDiagnosticsByRequest.set(request, diagnostics)
      // One line per list read: whether the mail pass ran and what the read cost. No personal data.
      request.log?.debug?.(
        {
          mail_metrics: diagnostics,
          read_ms: Math.round((performance.now() - startedAt) * 10) / 10,
        },
        'Contacts list mail metrics'
      )
    }
    return value
  }

  private readOnce(
    request: FastifyRequest,
    normalizedQuery: ContactsV2ListQuery,
    requestId: string,
    mailMetricUse: MailMetricCacheUse | null,
    deferMail?: boolean
  ): Promise<ContactsV2ListOverview>
  private readOnce(
    request: FastifyRequest,
    normalizedQuery: ContactsV2ListQuery,
    requestId: string,
    mailMetricUse: MailMetricCacheUse | null,
    deferMail: false,
    mailPageIds: readonly string[]
  ): Promise<ContactsV2ListMailPage>
  private async readOnce(
    request: FastifyRequest,
    normalizedQuery: ContactsV2ListQuery,
    requestId: string,
    mailMetricUse: MailMetricCacheUse | null,
    deferMail = false,
    mailPageIds?: readonly string[]
  ): Promise<ContactsV2ListOverview | ContactsV2ListMailPage> {
    // This read option changes enrichment, so filter identity and full-read cursors ignore it.
    const query = { ...normalizedQuery }
    delete query.mail_metrics
    const scope = await resolveAuthorizedContactListScope(this.db, request)
    const unavailable = (reason: string) => {
      if (mailPageIds) throw new ContactListReadError('stale_cursor')
      return this.unavailable(scope, query, requestId, reason)
    }
    if (query.record_domain !== 'active') return unavailable('record_domain_not_bound')
    if (query.view === 'label' && !query.label_ids?.length)
      throw new ContactListReadError('invalid_query')
    if (!(await organizationSourcesReady(this.db)))
      return unavailable('organization_source_not_bound')
    // A group filter on a database without the group tables would match nothing; that is not a
    // measured "no contacts", so the read says what is missing instead of answering an empty list.
    if (query.group_ids?.length && !(await contactGroupSourcesReady(this.db)))
      return unavailable('contact_group_schema_pending')
    const now = this.now()
    const appliedFilters = query
    const fingerprint = contactListQueryFingerprint({
      scope: scope.fingerprint,
      query: { ...appliedFilters, cursor: undefined },
      sort: query.sort,
      order: query.order,
    })
    const result = await this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        const {
          accounts,
          mail,
          waitingAvailable,
          waitingRunAvailable,
          preference,
          quietAfterDays,
          selfAddresses,
          mailMetricsJson,
        } = await loadListReadContext(trx, scope, now, mailMetricUse, deferMail)
        if (query.label_ids?.length) {
          const labels = (
            await sql<{ id: string }>`select id from public.contact_label
            where tenant_id = ${scope.tenantId}::uuid and archived_at is null
              and id in (${sql.join(query.label_ids.map((id) => sql`${id}::uuid`))})`.execute(trx)
          ).rows
          if (labels.length !== new Set(query.label_ids).size)
            throw new ContactListReadError('invalid_query')
        }
        // A cursor is checked for signature, query binding and expiry before the read, and for
        // the dataset revision after it: the revision and the page come from one statement.
        let after: { key: string; id: string; revision: unknown } | null = null
        if (query.cursor) {
          try {
            after = verifyContactListCursor(
              query.cursor,
              { fingerprint, sort: query.sort, order: query.order },
              this.cursorSecret
            )
          } catch (error) {
            if (error instanceof ContactListCursorError)
              throw new ContactListReadError(error.code, error.code === 'stale_cursor' ? 409 : 400)
            throw error
          }
        }
        const cte = buildCandidateCte(
          scope,
          query,
          accounts,
          mail,
          waitingAvailable,
          now,
          quietAfterDays,
          deferMail
            ? { mailMetrics: false, selfAddresses, waitingRunAvailable }
            : { selfAddresses, waitingRunAvailable, mailMetricsJson, mailProjection: !!mailPageIds }
        )
        const order = orderSql(query.order)
        const afterPredicate = after
          ? query.order === 'desc'
            ? sql`(sort_key < ${after.key} or (sort_key = ${after.key} and id < ${after.id}::uuid))`
            : sql`(sort_key > ${after.key} or (sort_key = ${after.key} and id > ${after.id}::uuid))`
          : sql`true`
        const offset = after ? 0 : (query.page - 1) * query.page_size
        const pageName = mailPageIds ? sql`contact_list_mail_v1` : sql`page`
        const pageColumns = mailPageIds
          ? sql`id, inbound_count, outbound_count, cc_count, bulk_count, total_count,
              last_contact_at, last_sender, mail_quality, sort_key`
          : sql`id, is_active, object_ref_id, display_name, initials, avatar_url, primary_channel,
              primary_email, emails, primary_phone, company_name, job_title, open_work_count,
              open_work_items, is_self, label_ids, is_favourite, tags, updated_at, record_version,
              waiting_quality, waiting_value, waiting_us_count, waiting_them_count,
              waiting_none_count, waiting_unknown_count, waiting_source, waiting_assessed_at,
              waiting_reason_code, inbound_count, outbound_count, cc_count, bulk_count, total_count,
              last_contact_at, last_sender, mail_quality, window_since, sort_key, group_key,
              group_label, ordinal`
        // One statement, so one evaluation of the materialized candidate set and its mail
        // metrics: rail facets count it before the view filter; the summary, the group counts and
        // the page count it after. Every row carries the one summary row; a page with no rows
        // still returns it, with null page columns.
        const statement = (
          await sql<OverviewStatementRow>`with ${cte},
          summary as (
            select count(*)::text as total, max(total_count) as max_total_count,
              max(updated_at) as max_updated_at,
              max(last_contact_at) as max_last_contact_at,
              concat(coalesce(sum(hashtext(id::text || coalesce(object_ref_id::text, '') || label_ids::text || is_favourite::text || is_active::text))::text, '0'),
                ':', coalesce(sum(hashtext('contacts-v2:' || id::text || label_ids::text ||
                  is_favourite::text || is_active::text || coalesce(object_ref_id::text, '')))::text, '0')) as projection_digest,
              coalesce(sum(hashtextextended(id::text || '=' || coalesce(sort_key, ''), 0))::text, '0') as order_digest
            from filtered
          ), facet_summary as (
            select ${mailWindowSummary(now, quietAfterDays)},
              count(*) filter (where is_favourite)::text as favourite_count,
              count(*) filter (where cardinality(label_ids) > 0)::text as labelled_count,
              count(*) filter (where mail_quality = 'complete' and total_count >= ${FREQUENT_THRESHOLD})::text as frequent_count,
              count(*) filter (where mail_quality = 'complete'
                and window_since <= ${quietCutoff(now, quietAfterDays)}::timestamptz
                and last_contact_at is not null and last_contact_at < ${quietCutoff(now, quietAfterDays)}::timestamptz)::text as gone_quiet_count,
              count(*) filter (where mail_quality <> 'unknown' and last_sender = 'inbound')::text as last_from_contact_count,
              count(*) filter (where mail_quality <> 'unknown' and last_sender = 'outbound')::text as last_from_us_count,
              count(*) filter (where mail_quality = 'complete' and inbound_count > 0 and outbound_count = 0)::text as never_answered_count,
              count(*) filter (where waiting_quality <> 'unknown' and waiting_us_count > 0)::text as waiting_on_us_count,
              count(*) filter (where waiting_quality <> 'unknown' and waiting_them_count > 0)::text as waiting_on_them_count,
              count(*) filter (where waiting_quality <> 'unknown')::text as waiting_assessed_count,
              count(*) filter (where open_work_count > 0)::text as open_work_facet_count
            from candidate
          )${mailPageIds ? sql`` : sql`, group_list as (
            select coalesce(json_agg(json_build_object('group_key', group_key,
              'group_label', group_label, 'count', count) order by group_key asc), '[]'::json) as groups
            from (
              select group_key, group_label, count(*)::text as count
              from filtered group by group_key, group_label
            ) group_count
          )`}, ${pageName} as (
            select ${pageColumns}
            from ranked where ${afterPredicate}
            order by sort_key ${order}, id ${order}
            limit ${query.page_size + 1} offset ${offset}
          )
          select summary.*, facet_summary.*, page.*${mailPageIds ? sql`` : sql`, group_list.groups`}
          from summary cross join facet_summary${mailPageIds ? sql`` : sql` cross join group_list`}
          left join ${pageName} page on true
          order by page.sort_key ${order}, page.id ${order}`.execute(trx)
        ).rows
        const head = statement[0]
        const summary: SummaryRow = head ?? {
          total: '0',
          max_total_count: null,
          max_updated_at: null,
          max_last_contact_at: null,
          projection_digest: '0:0',
          order_digest: '0',
        }
        const total = toNumber(summary.total)
        const facetSummary: FacetSummaryRow = head ?? {
          all_count: '0',
          mail_complete_count: '0',
          mail_known_count: '0',
          quiet_assessable_count: '0',
          favourite_count: '0',
          labelled_count: '0',
          frequent_count: '0',
          gone_quiet_count: '0',
          last_from_contact_count: '0',
          last_from_us_count: '0',
          never_answered_count: '0',
          waiting_on_us_count: '0',
          waiting_on_them_count: '0',
          waiting_assessed_count: '0',
          open_work_facet_count: '0',
        }
        const groups: GroupRow[] = head?.groups ?? []
        const revision = createHash('sha256')
          .update(
            JSON.stringify([
              scope.permissionRevision,
              total,
              summary.max_updated_at?.toISOString() ?? null,
              summary.max_last_contact_at?.toISOString() ?? null,
              summary.projection_digest,
              // A cursor continues one order. Mail that moves a contact without moving a count
              // or a maximum above (older mail imported under the volume sort) must end it.
              summary.order_digest,
              preference?.record_version ?? 0,
            ])
          )
          .digest('hex')
        if (after && after.revision !== revision)
          throw new ContactListReadError('stale_cursor', 409)
        const rows = statement.filter(
          (row): row is OverviewStatementRow & ContactListRow => row.id !== null
        )
        const hasMore = rows.length > query.page_size
        const pageRows = rows.slice(0, query.page_size)
        const last = pageRows.at(-1)
        const mailQuality = contractMailQuality(mail)
        const coverageQuality =
          hasMore || mailQuality !== 'complete' ? ('partial' as const) : ('complete' as const)
        const coverageReasons = [
          ...(deferMail
            ? ['communication_metrics_pending']
            : mailQuality === 'unknown' ? ['communication_source_unknown'] : []),
          ...(mailQuality === 'partial' ? ['communication_source_incomplete'] : []),
          ...(hasMore ? ['continuation_available'] : []),
          ...(!waitingAvailable ? ['waiting_assessment_source_unavailable'] : []),
        ]
        return {
          accounts,
          mail,
          quietAfterDays,
          waitingAvailable,
          mailQuality,
          sourceWatermark: sourceWatermark(accounts),
          revision,
          total,
          busiest: summary.max_total_count === null ? null : toNumber(summary.max_total_count),
          facetSummary,
          hasMore,
          pageRows,
          groups,
          coverageQuality,
          coverageReasons,
          cursor:
            !deferMail && last && hasMore
              ? encodeContactListCursor(
                  {
                    fingerprint,
                    revision,
                    sort: query.sort,
                    order: query.order,
                    key: last.sort_key,
                    id: last.id,
                  },
                  this.cursorSecret
                )
              : null,
        }
      })
    const mailQuality = result.mailQuality
    const mail = mailCoverageWire(result.mail)
    const countQuality = (view: string | undefined) => viewCountQuality(
      view, result.facetSummary, result.waitingAvailable,
      toNumber(result.facetSummary.waiting_assessed_count)
    )
    const responseScope = {
      tenant_id: scope.tenantId,
      workspace_id: null,
      principal_id: scope.principalId,
      perspective: scope.perspective,
      account_ids: [...scope.accountIds],
      permission_revision: scope.permissionRevision,
      applied_filters: appliedFilters,
    }
    const pageInfo = {
      mode: query.cursor ? ('cursor' as const) : ('page' as const),
      page: query.cursor ? null : query.page,
      page_size: query.page_size,
      dataset_revision: result.revision,
      has_more: result.hasMore,
      next_cursor: result.cursor,
      full_view_href: null,
    }
    const railCounts = {
      favourites: result.facetSummary.favourite_count,
      frequent: result.facetSummary.frequent_count,
      gone_quiet: result.facetSummary.gone_quiet_count,
      last_from_contact: result.facetSummary.last_from_contact_count,
      last_from_us: result.facetSummary.last_from_us_count,
      never_answered_recorded: result.facetSummary.never_answered_count,
      waiting_on_us: result.facetSummary.waiting_on_us_count,
      waiting_on_them: result.facetSummary.waiting_them_count,
      open_work: result.facetSummary.open_work_facet_count,
    }
    const rail = [
      ...CONTACT_RAIL_KEYS.map((key) => ({
        key,
        count:
          key === 'all'
            ? exactCount(toNumber(result.facetSummary.all_count))
            : responseCount(toNumber(railCounts[key]), countQuality(key)),
      })),
      { key: 'label', count: exactCount(toNumber(result.facetSummary.labelled_count)) },
    ]
    const coverage = {
      quality: result.coverageQuality,
      reason_codes: result.coverageReasons,
      sources: [
        { source: 'person', quality: 'complete' as const },
        { source: 'contact_label_membership', quality: 'complete' as const },
        { source: 'contact_favourite', quality: 'complete' as const },
        { source: 'contact_view_preference', quality: 'complete' as const },
        { source: 'email_message', quality: mailQuality },
        {
          source: 'contact_waiting_assessment',
          quality: result.waitingAvailable ? ('partial' as const) : ('unknown' as const),
        },
      ],
      from: null,
      to: now.toISOString(),
      mail,
    }
    const freshness = {
      state: mailQuality === 'complete' ? ('current' as const) : ('stale' as const),
      generated_at: now.toISOString(),
      source_watermark: result.sourceWatermark,
      projection_version: PROJECTION_VERSION,
    }
    const adjustments = [
      ...(deferMail
        ? ['communication_metrics_pending']
        : mailQuality === 'unknown' ? ['communication_metrics_unknown'] : []),
      // Why the waiting views can be empty: no relation at all, or a relation that no run has
      // filled yet for this principal. Neither is "nobody is waiting".
      ...(!result.waitingAvailable
        ? ['waiting_assessment_unknown']
        : toNumber(result.facetSummary.waiting_assessed_count) === 0
          ? ['waiting_assessment_not_produced']
          : []),
    ]
    if (mailPageIds) {
      const requested = new Set(mailPageIds)
      return {
        scope: responseScope,
        coverage,
        freshness,
        adjustments,
        max_total_count: result.busiest,
        rail,
        page_info: pageInfo,
        items: result.pageRows
          .filter((row) => requested.has(row.id))
          .map((row) => ({ id: row.id, ...contactMailFields(row) })),
      }
    }
    return {
      schema_version: 'sara.contacts.v2' as const,
      request_id: requestId,
      scope: responseScope,
      availability: { state: 'ready' as const, reason_code: null, binding_wave: 'W03' },
      coverage,
      freshness,
      server_now: now.toISOString(),
      data: {
        items: result.pageRows.map((row) => {
          const { relationship, ...mailFields } = contactMailFields(row)
          return {
            id: row.id,
            object_ref_id: row.object_ref_id,
            record_kind: 'contact' as const,
            // Older strict clients did not request the optional activity projection.
            ...(query.activity ? { is_active: row.is_active } : {}),
            display_name: row.display_name || 'Unnamed contact',
            initials: row.initials || '?',
            avatar_url: row.avatar_url ?? null,
            primary_channel: row.primary_channel,
            primary_email: row.primary_email,
            emails: row.emails ?? [],
            primary_phone: row.primary_phone,
            company_name: row.company_name,
            job_title: row.job_title,
            is_self: row.is_self,
            label_ids: row.label_ids,
            is_favourite: row.is_favourite,
            waiting:
              row.waiting_quality === 'unknown'
                ? {
                    quality: 'unknown' as const,
                    value: null,
                    // Conversations SARA looked at without being able to decide are still a
                    // measurement; nothing at all is a null, never a row of zeros.
                    counts: row.waiting_assessed_at
                      ? {
                          us: row.waiting_us_count,
                          them: row.waiting_them_count,
                          none: row.waiting_none_count,
                          unknown: row.waiting_unknown_count,
                        }
                      : null,
                    reason_code:
                      row.waiting_reason_code ??
                      (result.waitingAvailable ? 'not_assessed' : 'source_unavailable'),
                    source: row.waiting_source,
                    assessed_at: row.waiting_assessed_at?.toISOString() ?? null,
                  }
                : {
                    quality: row.waiting_quality as 'complete' | 'partial',
                    value: row.waiting_value as 'us' | 'them' | 'none',
                    counts: {
                      us: row.waiting_us_count,
                      them: row.waiting_them_count,
                      none: row.waiting_none_count,
                      unknown: row.waiting_unknown_count,
                    },
                    reason_code:
                      row.waiting_quality === 'partial'
                        ? (row.waiting_reason_code ?? 'assessment_incomplete')
                        : null,
                    source: row.waiting_source,
                    assessed_at: row.waiting_assessed_at?.toISOString() ?? null,
                  },
            updated_at: row.updated_at.toISOString(),
            record_version: row.record_version,
            group_key: row.group_key,
            group_label: row.group_label,
            ordinal: row.ordinal,
            ...mailFields,
            relationship: relationship && {
              ...relationship,
              volume_bps: contactsV2ListVolumeBps(row.total_count, result.busiest),
            },
            open_work: {
              quality: 'complete' as const,
              count: row.open_work_count,
              items: (row.open_work_items ?? []).map((entry) => ({
                id: entry.id,
                kind: entry.kind,
                label: entry.label,
                href: entry.href,
              })),
            },
          }
        }),
        page_info: pageInfo,
        // A view Core cannot evaluate on the available sources has an unknown size, not zero.
        // A waiting view whose assessments cover only part of the list has a floor, not a total.
        count: responseCount(result.total, countQuality(query.view)),
        applied_filters: appliedFilters,
        adjustments,
      },
      facets: {
        rail,
        groups: result.groups.map((group) => ({
          key: group.group_key,
          count: exactCount(toNumber(group.count)),
        })),
      },
      groups: result.groups.map((group) => ({
        key: group.group_key,
        label: labelForGroup(group.group_label),
        item_ids: result.pageRows
          .filter((row) => row.group_key === group.group_key)
          .map((row) => row.id),
        count: exactCount(toNumber(group.count)),
      })),
    }
  }

  /**
   * Every contact a view of the active list holds, for a whole-query selection: the same candidate
   * set, view predicate and principal context as the list read, without paging. A view whose
   * membership Core cannot establish on the available sources (for example Frequent before a
   * complete mail sync) reports `membershipUnknown` instead of a partial list.
   */
  async selectionTargets(
    request: FastifyRequest,
    input: unknown
  ): Promise<{ ids: string[]; membershipUnknown: boolean }> {
    return (
      await withMailMetricCache(request, (mailMetricUse) =>
        this.selectionTargetsOnce(request, input, mailMetricUse)
      )
    ).value
  }

  private async selectionTargetsOnce(
    request: FastifyRequest,
    input: unknown,
    mailMetricUse: MailMetricCacheUse | null
  ): Promise<{ ids: string[]; membershipUnknown: boolean }> {
    const query = normalizeQuery(input)
    if (query.record_domain !== 'active') throw new ContactListReadError('invalid_query')
    if (query.view === 'label' && !query.label_ids?.length)
      throw new ContactListReadError('invalid_query')
    // A selection over a filter Core cannot evaluate is unknown membership, never an empty set.
    if (query.group_ids?.length && !(await contactGroupSourcesReady(this.db)))
      return { ids: [], membershipUnknown: true }
    const scope = await resolveAuthorizedContactListScope(this.db, request)
    const now = this.now()
    return this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        const {
          accounts,
          mail,
          waitingAvailable,
          waitingRunAvailable,
          quietAfterDays,
          selfAddresses,
          mailMetricsJson,
        } = await loadListReadContext(trx, scope, now, mailMetricUse)
        const cte = buildCandidateCte(
          scope,
          query,
          accounts,
          mail,
          waitingAvailable,
          now,
          quietAfterDays,
          { selfAddresses, waitingRunAvailable, mailMetricsJson }
        )
        const assessed = (
          await sql<MailWindowSummary & { assessed: string }>`with ${cte}
          select ${mailWindowSummary(now, quietAfterDays)}, count(*) filter (where waiting_quality <> 'unknown')::text as assessed
          from candidate`.execute(trx)
        ).rows[0]
        const quality = assessed
          ? viewCountQuality(query.view, assessed, waitingAvailable, toNumber(assessed.assessed))
          : 'unknown'
        const mailView = ['frequent', 'gone_quiet', 'last_from_contact', 'last_from_us',
          'never_answered_recorded'].includes(query.view ?? '')
        if (quality === 'unknown' || (mailView && quality === 'partial'))
          return { ids: [], membershipUnknown: true }
        const rows = (
          await sql<{ id: string }>`with ${cte} select id from filtered order by id`.execute(trx)
        ).rows
        return { ids: rows.map((row) => row.id), membershipUnknown: false }
      })
  }

  async readFacets(request: FastifyRequest, input: unknown, requestId = request.id) {
    const query = normalizeFacetQuery(input)
    const scope = await resolveAuthorizedContactListScope(this.db, request)
    if (!(await organizationSourcesReady(this.db)))
      return this.facetsUnavailable(scope, query, requestId, 'organization_source_not_bound')
    // Groups are a later migration (M6): say the catalogue is not set up yet rather than
    // returning an empty one, which would read as "there are no groups".
    if (query.facet === 'group' && !(await contactGroupSourcesReady(this.db)))
      return this.facetsUnavailable(scope, query, requestId, 'contact_group_schema_pending')

    const now = this.now()
    const listQuery = ContactsV2ListQuerySchema.parse({
      activity: query.activity,
      // A label or group search names the label or the group, not the contact.
      search: query.facet === 'label' || query.facet === 'group' ? undefined : query.search,
      group: 'none',
      page: 1,
      page_size: 25,
      sort: 'name',
      order: 'asc',
    })
    const fingerprint = contactListQueryFingerprint({
      scope: scope.fingerprint,
      facet: query.facet,
      activity: query.activity ?? 'active',
      search: query.search ?? null,
      keys: query.keys ? [...query.keys].sort() : null,
    })
    const result = await this.db
      .transaction()
      .setIsolationLevel('repeatable read')
      .setAccessMode('read only')
      .execute(async (trx) => {
        const accounts = await loadPrincipalMailAccounts(trx, scope)
        const relation = await sql<{ relation: string | null; run_relation: string | null }>`
          select to_regclass('public.contact_waiting_assessment')::text as relation,
            to_regclass('public.contact_waiting_assessment_run')::text as run_relation
        `.execute(trx)
        const waitingAvailable = relation.rows[0]?.relation !== null
        const waitingRunAvailable = relation.rows[0]?.run_relation != null
        // Facet values read only identity, company, labels and tags, never mail metrics, so no
        // mail window is resolved here either: it could not change a single facet count.
        const cte = buildCandidateCte(
          scope,
          listQuery,
          accounts,
          NO_MAIL_ACCOUNT_COVERAGE,
          waitingAvailable,
          now,
          DEFAULT_QUIET_AFTER_DAYS,
          { mailMetrics: false, waitingRunAvailable }
        )
        // Every relation facet is keyed by the ID its list filter takes and counts over the same
        // relation that filter matches, so picking a value selects exactly the counted contacts.
        const facetValueSource =
          query.facet === 'company'
            ? sql`select filtered.id as contact_id, facet_company.id::text as key,
                coalesce(nullif(btrim(facet_company.name), ''), facet_company.id::text) as label
                from filtered
                join contact_company facet_cc on facet_cc.contact_id = filtered.id
                  and facet_cc.tenant_id = ${scope.tenantId}::uuid and facet_cc.is_current = true
                join company facet_company on facet_company.id = facet_cc.company_id
                  and facet_company.tenant_id = facet_cc.tenant_id`
            : query.facet === 'hat'
              ? sql`select filtered.id as contact_id, facet_hat.id::text as key,
                  coalesce(nullif(btrim(facet_hat.name), ''), facet_hat.id::text) as label
                  from filtered
                  join contact_hats facet_ch on facet_ch.contact_id = filtered.id
                    and facet_ch.tenant_id = ${scope.tenantId}::uuid and facet_ch.is_active = true
                  join hats facet_hat on facet_hat.id = facet_ch.hat_id
                    and facet_hat.tenant_id = facet_ch.tenant_id`
              : query.facet === 'initiative'
                ? sql`select filtered.id as contact_id, facet_initiative.id::text as key,
                    coalesce(nullif(btrim(facet_initiative.name), ''), facet_initiative.id::text) as label
                    from filtered
                    join initiative_stakeholder facet_stakeholder
                      on facet_stakeholder.person_id = filtered.id
                    join initiative facet_initiative
                      on facet_initiative.id = facet_stakeholder.initiative_id
                      and facet_initiative.tenant_id = ${scope.tenantId}::uuid
                      and facet_initiative.archived_at is null`
                : query.facet === 'label'
                  ? sql`select filtered.id as contact_id, label.id::text as key, label.name as label
                from filtered
                cross join lateral unnest(filtered.label_ids) as label_id(id)
                join public.contact_label label on label.tenant_id = ${scope.tenantId}::uuid
                  and label.id = label_id.id and label.archived_at is null`
                  : query.facet === 'group'
                    ? sql`select filtered.id as contact_id, facet_group.id::text as key,
                  facet_group.name as label
                  from filtered
                  join public.contact_group_membership facet_membership
                    on facet_membership.contact_id = filtered.id
                    and facet_membership.tenant_id = ${scope.tenantId}::uuid
                  join public.contact_group facet_group
                    on facet_group.tenant_id = facet_membership.tenant_id
                    and facet_group.id = facet_membership.group_id
                    and facet_group.archived_at is null`
                    : sql`select distinct filtered.id as contact_id,
                nullif(btrim(tag_value.value), '') as key,
                nullif(btrim(tag_value.value), '') as label
                from filtered
                cross join lateral jsonb_each(
                  case when jsonb_typeof(coalesce(filtered.tags, '{}'::jsonb)) = 'object'
                    then coalesce(filtered.tags, '{}'::jsonb) else '{}'::jsonb end
                ) as tag_group(group_name, values)
                cross join lateral jsonb_array_elements_text(
                  case when jsonb_typeof(tag_group.values) = 'array'
                    then tag_group.values else '[]'::jsonb end
                ) as tag_value(value)`
        const searchPredicate = sql`${
          query.search ? sql`and label ilike ${containsPattern(query.search)}` : sql``
        } ${
          query.keys?.length
            ? sql`and key in (${sql.join(query.keys.map((key) => sql`${key}`))})`
            : sql``
        }`
        const totalRow = (
          await sql<{
            total_count: string
            facet_digest: string
          }>`with ${cte}, facet_values as (${facetValueSource}),
            counted as (
              select key, label, count(distinct contact_id)::text as count from facet_values
              where key is not null ${searchPredicate}
              group by key, label
            )
            select count(*)::text as total_count,
              coalesce(sum(hashtext(key || label || count))::text, '0') as facet_digest
              from counted`.execute(trx)
        ).rows[0] ?? { total_count: '0', facet_digest: '0' }
        const total = toNumber(totalRow.total_count)
        const revision = createHash('sha256')
          .update(
            JSON.stringify([
              scope.permissionRevision,
              query.facet,
              query.search ?? null,
              total,
              totalRow.facet_digest,
            ])
          )
          .digest('hex')
        // Values read in name order; the continuation is the (name, key) position, so an ID key
        // still pages by what a person reads.
        let after: { sortLabel: string; key: string } | null = null
        if (query.cursor) {
          try {
            after = facetPosition(
              decodeContactListCursor(
                query.cursor,
                { fingerprint, revision, sort: 'name', order: 'asc' },
                this.cursorSecret
              ).key
            )
          } catch (error) {
            if (error instanceof ContactListCursorError)
              throw new ContactListReadError(error.code, error.code === 'stale_cursor' ? 409 : 400)
            throw error
          }
        }
        const afterPredicate = after
          ? sql`and (lower(label), key) > (${after.sortLabel}, ${after.key})`
          : sql``
        const offset = after ? 0 : (query.page - 1) * query.page_size
        const rows = (
          await sql<FacetValueRow>`with ${cte}, facet_values as (${facetValueSource}),
            counted as (
              select key, label, count(distinct contact_id)::text as count
              from facet_values
              where key is not null ${searchPredicate}
              group by key, label
            )
            select key, label, count, lower(label) as sort_label from counted
            where true ${afterPredicate}
            order by lower(label) asc, key asc
            limit ${query.page_size + 1} offset ${offset}`.execute(trx)
        ).rows
        const hasMore = rows.length > query.page_size
        const pageRows = rows.slice(0, query.page_size)
        const last = pageRows.at(-1)
        return {
          rows: pageRows,
          total,
          hasMore,
          revision,
          nextCursor:
            last && hasMore
              ? encodeContactListCursor(
                  {
                    fingerprint,
                    revision,
                    sort: 'name',
                    order: 'asc',
                    key: JSON.stringify([last.sort_label, last.key]),
                    id: '00000000-0000-4000-8000-000000000000',
                  },
                  this.cursorSecret
                )
              : null,
        }
      })

    return {
      schema_version: 'sara.contacts.v2' as const,
      request_id: requestId,
      scope: {
        tenant_id: scope.tenantId,
        workspace_id: null,
        principal_id: scope.principalId,
        perspective: scope.perspective,
        account_ids: scope.accountIds,
        permission_revision: scope.permissionRevision,
        applied_filters: { ...query },
      },
      availability: { state: 'ready' as const, reason_code: null, binding_wave: 'W03' },
      coverage: {
        quality: result.hasMore ? ('partial' as const) : ('complete' as const),
        reason_codes: result.hasMore ? ['continuation_available'] : [],
        sources: [
          { source: 'person', quality: 'complete' as const },
          ...(FACET_SOURCES[query.facet] !== 'person'
            ? [{ source: FACET_SOURCES[query.facet]!, quality: 'complete' as const }]
            : []),
        ],
        from: null,
        to: now.toISOString(),
      },
      freshness: {
        state: 'current' as const,
        generated_at: now.toISOString(),
        source_watermark: null,
        projection_version: PROJECTION_VERSION,
      },
      server_now: now.toISOString(),
      data: {
        items: result.rows.map((row) => ({
          key: row.key,
          label: row.label,
          count: exactCount(toNumber(row.count)),
        })),
        page_info: {
          mode: query.cursor ? ('cursor' as const) : ('page' as const),
          page: query.cursor ? null : query.page,
          page_size: query.page_size,
          dataset_revision: result.revision,
          has_more: result.hasMore,
          next_cursor: result.nextCursor,
          full_view_href: null,
        },
        count: exactCount(result.total),
        applied_filters: { ...query },
        adjustments: [],
      },
    }
  }

  private unavailable(
    scope: ContactListScope,
    query: ContactsV2ListQuery,
    requestId: string,
    reason: string
  ) {
    const now = this.now().toISOString()
    return {
      schema_version: 'sara.contacts.v2' as const,
      request_id: requestId,
      scope: {
        tenant_id: scope.tenantId,
        workspace_id: null,
        principal_id: scope.principalId,
        perspective: scope.perspective,
        account_ids: [...scope.accountIds],
        permission_revision: scope.permissionRevision,
        applied_filters: { ...query },
      },
      availability: { state: 'implementing' as const, reason_code: reason, binding_wave: 'W03' },
      coverage: {
        quality: 'unknown' as const,
        reason_codes: [reason],
        sources: [],
        from: null,
        to: null,
      },
      freshness: {
        state: 'current' as const,
        generated_at: now,
        source_watermark: null,
        projection_version: PROJECTION_VERSION,
      },
      server_now: now,
      facets: { rail: [], groups: [] },
      groups: [],
      data: null,
    }
  }

  private facetsUnavailable(
    scope: ContactListScope,
    query: ReturnType<typeof normalizeFacetQuery>,
    requestId: string,
    reason: string
  ) {
    const now = this.now().toISOString()
    return {
      schema_version: 'sara.contacts.v2' as const,
      request_id: requestId,
      scope: {
        tenant_id: scope.tenantId,
        workspace_id: null,
        principal_id: scope.principalId,
        perspective: scope.perspective,
        account_ids: scope.accountIds,
        permission_revision: scope.permissionRevision,
        applied_filters: { ...query },
      },
      availability: { state: 'implementing' as const, reason_code: reason, binding_wave: 'W03' },
      coverage: {
        quality: 'unknown' as const,
        reason_codes: [reason],
        sources: [],
        from: null,
        to: null,
      },
      freshness: {
        state: 'current' as const,
        generated_at: now,
        source_watermark: null,
        projection_version: PROJECTION_VERSION,
      },
      server_now: now,
      data: null,
    }
  }
}
