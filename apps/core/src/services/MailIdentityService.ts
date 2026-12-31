import { accountNeedsOAuthReconnect, MAIL_RECONNECT_MESSAGE, OAUTH_RECONNECT_REQUIRED } from './OAuthReconnectRequired'
import { sql, type Kysely, type Transaction } from 'kysely'
import { classifyProviderEmail } from './externalSyncChanges'
import { getDatabase, type Database } from '../config/database'
import { executeReadOnlyDatabaseQuery } from '../config/database-query-access'
import { mailboxReadAccountPredicate, mailboxReadSourcePredicate, mailAccountContentRetainedPredicate } from './MailboxReadAccess'

export interface MailSourceIdentity {
  source_account_id: string
  provider: 'google' | 'microsoft' | 'imap' | 'mail_import'
  account_email: string
  account_label: string | null
  status: 'active' | 'revoked' | 'error' | 'paused'
  is_primary: boolean
  unavailable_reason?: string
}

/** The mailboxes that new mail arrives in: what is judged, reported as new or synchronized comes from these. */
export const SYNCED_MAIL_PROVIDERS: ReadonlyArray<MailSourceIdentity['provider']> = [
  'google',
  'microsoft',
  'imap',
]

/**
 * Every kind of mailbox whose stored mail can be read, an imported archive (Outlook export) included.
 * Who may read one is decided by `mailboxReadAccountPredicate` alone.
 */
export const MAIL_PROVIDERS: ReadonlyArray<MailSourceIdentity['provider']> = [...SYNCED_MAIL_PROVIDERS, 'mail_import']

export const MAIL_SYNC_UNAVAILABLE_PREFIX = 'Mail sync unavailable:'

function normalizeEmail(value: string | null | undefined): string | null {
  const normalized = value?.trim().toLowerCase()
  return normalized || null
}

const MAIL_IDENTITY_OWNER_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/**
 * The connected mailboxes ONE user may be told about: the mailboxes that user owns
 * (`integration_account.user_id`), the same ownership rule every mail read uses (see "Mailbox owner
 * scope" below; there is no delegation or shared-mailbox model). Trashed accounts are left out.
 *
 * The owner is a required argument on purpose. This list is rendered into model prompts
 * (`<mail_identity>`) and into research requests; a tenant-wide default told every user the
 * mailbox addresses of every other member. Without a usable owner nothing is returned: a run
 * without a requesting user has no mailbox of its own to name.
 *
 * A paused, revoked or failing mailbox of the owner is listed with its status: its stored mail stays
 * readable, and SARA can say why no new mail arrives there.
 */
async function loadMailSourceInventory(
  tenantId: string,
  ownerUserId: string | null | undefined,
  db: Kysely<Database> = getDatabase()
): Promise<Array<Omit<MailSourceIdentity, 'account_email'> & { account_email: string | null }>> {
  const owner = typeof ownerUserId === 'string' ? ownerUserId.trim().toLowerCase() : ''
  if (!MAIL_IDENTITY_OWNER_PATTERN.test(owner)) return []

  const query = db
    .selectFrom('integration_account')
    .select([
      'id',
      'provider',
      'account_email',
      'account_label',
      'status',
      'last_heartbeat_error',
      'is_primary',
      'updated_at',
    ])
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', owner)
    // `deleted_at` exists on the table (schema.sql) but not on the generated Kysely row type.
    .where(sql<boolean>`deleted_at IS NULL`)
    .where('provider', 'in', [...MAIL_PROVIDERS])
    .orderBy('is_primary', 'desc')
    .orderBy('updated_at', 'desc')
    .compile()
  // This exact inventory SELECT has no locks, write CTEs, or database functions.
  // Audit only this query; surrounding callers retain their own write/transaction scope.
  const { rows } = await executeReadOnlyDatabaseQuery(db, query)

  const identities: Array<Omit<MailSourceIdentity, 'account_email'> & { account_email: string | null }> = []

  for (const row of rows) {
    const accountEmail = normalizeEmail(row.account_email)
    if (row.provider !== 'google' && row.provider !== 'microsoft' && row.provider !== 'imap' && row.provider !== 'mail_import') {
      continue
    }

    const identity: Omit<MailSourceIdentity, 'account_email'> & { account_email: string | null } = {
      source_account_id: row.id,
      provider: row.provider,
      account_email: accountEmail,
      account_label: row.account_label ?? null,
      status: row.status,
      is_primary: Boolean(row.is_primary),
      ...(accountNeedsOAuthReconnect(row) ? { unavailable_reason: MAIL_RECONNECT_MESSAGE } : {}),
    }

    identities.push(identity)
  }

  return identities
}

/** Research inventories retain real mail accounts even when their address is unavailable. */
export const loadResearchMailSourceIdentities = loadMailSourceInventory

/** Existing consumers still receive only identities with an actual address. */
export async function loadMailSourceIdentities(
  tenantId: string, ownerUserId: string | null | undefined, db: Kysely<Database> = getDatabase()
): Promise<MailSourceIdentity[]> {
  return (await loadMailSourceInventory(tenantId, ownerUserId, db))
    .filter((identity): identity is MailSourceIdentity => identity.account_email !== null)
}

export function mailSourceAccountIds(identities: MailSourceIdentity[]): string[] {
  return Array.from(new Set(identities.map((identity) => identity.source_account_id)))
}

export function mailSourceAccountEmails(identities: MailSourceIdentity[]): string[] {
  return Array.from(new Set(identities.map((identity) => identity.account_email)))
}

// ---------------------------------------------------------------------------
// Mailbox owner scope
//
// A tenant is a workspace with several users, and a mailbox belongs to one of them:
// `integration_account.user_id` owns the mailbox, and `email_message.user_id` /
// `email_attachment.user_id` carry the owner every row was ingested for. There is no delegation or
// shared-mailbox model, so a model-facing read runs under the acting user and covers only that
// user's own mailboxes with retained content, whatever their connection status. The account lookup runs on the executor the read itself uses, so a
// caller that passes its transaction gets the lookup and the read on the same snapshot.
// ---------------------------------------------------------------------------

export type MailboxOwnerScopeOutcome =
  | 'scoped'
  | 'no_active_mailbox'
  | 'requested_mailboxes_not_owned'

export interface MailboxOwnerScope {
  /** The acting user, lower-cased. */
  userId: string
  outcome: MailboxOwnerScopeOutcome
  /** False when the scope covers no mailbox: nothing may be read at all. */
  readable: boolean
  /** Readable mailboxes the acting user owns, whatever their connection status. */
  ownedSourceAccountIds: string[]
  /** Mailboxes a read under this scope covers. Never empty when `readable`. */
  sourceAccountIds: string[]
  /** Requested source accounts that are not a readable mailbox of the acting user, and were not read. */
  droppedSourceAccountIds: string[]
  reconnectRequiredCount?: number
}

/** A mail read asked for without a usable acting user. Nothing was queried. */
export class MailboxOwnerScopeError extends Error {
  readonly name = 'MailboxOwnerScopeError'
}

const MAILBOX_OWNER_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const MAX_DROPPED_SOURCE_ACCOUNT_IDS = 20

/**
 * The acting user, or a typed refusal. Called before any statement is issued, so a read without an
 * owner fails closed instead of reaching a predicate that would silently widen to the tenant.
 */
export function requireMailboxOwner(userId: unknown): string {
  const candidate = typeof userId === 'string' ? userId.trim() : ''
  if (!MAILBOX_OWNER_PATTERN.test(candidate)) {
    throw new MailboxOwnerScopeError(
      'Email reads require the acting workspace user as mailbox owner; no email was read.'
    )
  }
  return candidate.toLowerCase()
}

/**
 * The acting user's own readable mailboxes (any connection status, not removed),
 * intersected with the source accounts a caller asked for. An empty request means every owned
 * mailbox; a requested account the user does not own is dropped and reported, never read.
 */
export async function resolveMailboxOwnerScope(
  executor: Kysely<Database> | Transaction<Database>,
  input: {
    tenantId: string
    userId: string
    requestedSourceAccountIds?: ReadonlyArray<string | null | undefined>
  }
): Promise<MailboxOwnerScope> {
  const userId = requireMailboxOwner(input.userId)
  const rows = await sql<{ id: string }>`
    SELECT ia.id
    FROM public.integration_account ia
    WHERE ia.tenant_id = ${input.tenantId}::uuid
      AND ${mailboxReadAccountPredicate('ia', userId, false)}
    ORDER BY ia.id
  `.execute(executor)
  const owned = [...new Set(rows.rows.map((row) => String(row.id).toLowerCase()))]
  const ownedSet = new Set(owned)
  const requested = [
    ...new Set(
      (input.requestedSourceAccountIds ?? [])
        .filter((id): id is string => typeof id === 'string')
        .map((id) => id.trim().toLowerCase())
        .filter(Boolean)
    ),
  ]
  const dropped = requested.filter((id) => !ownedSet.has(id))
  const effective = requested.length > 0 ? requested.filter((id) => ownedSet.has(id)) : owned
  const outcome: MailboxOwnerScopeOutcome =
    owned.length === 0
      ? 'no_active_mailbox'
      : effective.length === 0
        ? 'requested_mailboxes_not_owned'
        : 'scoped'
  return {
    userId,
    outcome,
    readable: outcome === 'scoped',
    ownedSourceAccountIds: owned,
    sourceAccountIds: outcome === 'scoped' ? effective : [],
    droppedSourceAccountIds: dropped.slice(0, MAX_DROPPED_SOURCE_ACCOUNT_IDS),
  }
}

/** Read-only counterpart. Ownership checks used by writes and registration remain unchanged. */
export interface MailboxReadScope extends MailboxOwnerScope {
  tenantId: string
}

export async function resolveMailboxReadScope(
  executor: Kysely<Database> | Transaction<Database>,
  input: {
    tenantId: string
    userId: string
    requestedSourceAccountIds?: ReadonlyArray<string | null | undefined>
  }
): Promise<MailboxReadScope> {
  const userId = requireMailboxOwner(input.userId)
  const rows = await sql<{ id: string; reconnect_required: boolean }>`
    SELECT ia.id, (ia.user_id = ${userId}::uuid AND ia.status = 'error'
      AND ia.last_heartbeat_error ->> 'code' = ${OAUTH_RECONNECT_REQUIRED}) AS reconnect_required
    FROM public.integration_account ia
    WHERE ia.tenant_id = ${input.tenantId}::uuid
      AND ${mailboxReadAccountPredicate('ia', userId)}
    ORDER BY ia.id
  `.execute(executor)
  const owned = [...new Set(rows.rows.map(row => String(row.id).toLowerCase()))]
  const ownedSet = new Set(owned)
  const requested = [
    ...new Set(
      (input.requestedSourceAccountIds ?? [])
        .filter((id): id is string => typeof id === 'string')
        .map((id) => id.trim().toLowerCase())
        .filter(Boolean)
    ),
  ]
  const dropped = requested.filter((id) => !ownedSet.has(id))
  const effective = requested.length > 0 ? requested.filter((id) => ownedSet.has(id)) : owned
  const outcome: MailboxOwnerScopeOutcome =
    owned.length === 0
      ? 'no_active_mailbox'
      : effective.length === 0
        ? 'requested_mailboxes_not_owned'
        : 'scoped'
  return {
    reconnectRequiredCount: rows.rows.filter(row => row.reconnect_required &&
      (requested.length === 0 || requested.includes(String(row.id).toLowerCase()))).length,
    tenantId: input.tenantId,
    userId,
    outcome,
    readable: outcome === 'scoped',
    ownedSourceAccountIds: owned,
    sourceAccountIds: outcome === 'scoped' ? effective : [],
    droppedSourceAccountIds: dropped.slice(0, MAX_DROPPED_SOURCE_ACCOUNT_IDS),
  }
}

/** What a scope says about itself, so an empty answer never reads as an empty mailbox. */
export function mailboxOwnerScopeLimitations(scope: MailboxOwnerScope): string[] {
  const limitations = mailboxOwnerScopeBaseLimitations(scope)
  return scope.reconnectRequiredCount ? [MAIL_RECONNECT_MESSAGE, ...limitations] : limitations
}

function mailboxOwnerScopeBaseLimitations(scope: MailboxOwnerScope, readGrants = false): string[] {
  const available = scope.ownedSourceAccountIds.length
  const selected = scope.sourceAccountIds.length
  const mailboxes = readGrants ? 'eigene oder ausdrücklich zum Lesen freigegebene Postfächer' : 'eigene Postfächer'
  const excluded = scope.droppedSourceAccountIds.length
  // The scope intentionally carries at most 20 IDs, not an uncapped requested-account total.
  const excludedCount = `${excluded >= MAX_DROPPED_SOURCE_ACCOUNT_IDS ? 'mindestens ' : ''}${excluded}`
  const excludedScope = `${excludedCount} angefragte${excluded === 1 ? 's Postfach ist' : ' Postfächer sind'} nicht lesbar`
  switch (scope.outcome) {
    case 'no_active_mailbox':
      return [`0 ${mailboxes} sind für diese Suche verfügbar; es wurden 0 Mails gelesen. Das belegt nicht, dass es keine passenden Mails gibt.`]
    case 'requested_mailboxes_not_owned':
      return [`0 von ${available} verfügbaren Postfächern sind für diese Suche ausgewählt; ${excludedScope}. Es wurden 0 Mails gelesen. Das belegt nicht, dass es keine passenden Mails gibt.`]
    case 'scoped':
      return [
        `Der Suchumfang umfasst ${selected} von ${available} verfügbaren Postfächern (${mailboxes}); alle anderen Postfächer sind außerhalb dieser Suche.`,
        ...(excluded > 0
          ? [`${excludedScope} und ${excluded === 1 ? 'wurde' : 'wurden'} nicht durchsucht.`]
          : []),
      ]
  }
}

/** Read-specific disclosure; selection and authorization remain with the existing scope resolver. */
export function mailboxReadScopeLimitations(scope: MailboxReadScope): string[] {
  const limitations = mailboxOwnerScopeBaseLimitations(scope, true)
  return scope.reconnectRequiredCount ? [MAIL_RECONNECT_MESSAGE, ...limitations] : limitations
}

/** The facts a result carries about the mailbox scope it was read under. */
export function mailboxOwnerScopeFacts(scope: MailboxOwnerScope) {
  return {
    kind: 'owner' as const,
    outcome: scope.outcome,
    ...(scope.reconnectRequiredCount ? { reconnect_required_count: scope.reconnectRequiredCount } : {}),
    active_mailbox_count: scope.ownedSourceAccountIds.length,
    effective_source_account_count: scope.sourceAccountIds.length,
    dropped_source_account_ids: scope.droppedSourceAccountIds,
  }
}

/**
 * A model-facing result for a read whose scope covers no mailbox. Typed as insufficient, never as
 * an empty result: no mail was read, which says nothing about whether such mail exists.
 */
export function mailboxOwnerScopeInsufficientResult(scope: MailboxOwnerScope) {
  return {
    status: 'insufficient' as const,
    insufficient_reason: scope.outcome,
    items: [] as never[],
    mailbox_scope: mailboxOwnerScopeFacts(scope),
    limitations: mailboxOwnerScopeLimitations(scope),
  }
}

function uuidArray(values: readonly string[]) {
  return values.length > 0
    ? sql`ARRAY[${sql.join(values.map((value) => sql`${value}`))}]::uuid[]`
    : sql`'{}'::uuid[]`
}

/**
 * The owner predicate for a mail row under `alias` (`email_message` or `email_attachment`): the
 * acting user's rows, from the covered mailboxes only. Refuses an unreadable scope, because an
 * empty account set is exactly the widening an unreadable scope must never get.
 */
export function mailboxOwnerPredicate(scope: MailboxOwnerScope, alias: string) {
  if (!scope.readable || scope.sourceAccountIds.length === 0) {
    throw new MailboxOwnerScopeError('A mailbox scope that covers no mailbox cannot be read.')
  }
  return sql<boolean>`(${sql.ref(`${alias}.user_id`)} = ${scope.userId}::uuid AND ${sql.ref(
    `${alias}.source_account_id`
  )} = ANY(${uuidArray(scope.sourceAccountIds)}))`
}

/** Current read authority, in addition to the source-account subset captured for this read. */
export function mailboxReadPredicate(scope: MailboxReadScope, alias: string) {
  if (!scope.readable || scope.sourceAccountIds.length === 0) {
    throw new MailboxOwnerScopeError('A mailbox scope that covers no mailbox cannot be read.')
  }
  return sql<boolean>`(${sql.ref(`${alias}.tenant_id`)} = ${scope.tenantId}::uuid
    AND ${sql.ref(`${alias}.source_account_id`)} = ANY(${uuidArray(scope.sourceAccountIds)})
    AND ${mailboxReadSourcePredicate(
      {
        tenantId: `${alias}.tenant_id`,
        ownerUserId: `${alias}.user_id`,
        sourceAccountId: `${alias}.source_account_id`,
      },
      scope.userId
    )})`
}

/**
 * The same authority as mailboxReadPredicate, for reads over many rows: the readable mailboxes are
 * determined once in the source statement, then every row is only compared with them. `IS TRUE`
 * keeps PostgreSQL from turning the comparison into a join that starts at the mailboxes.
 */
export function mailboxReadSetPredicate(scope: MailboxReadScope, alias: string) {
  if (!scope.readable || scope.sourceAccountIds.length === 0) {
    throw new MailboxOwnerScopeError('A mailbox scope that covers no mailbox cannot be read.')
  }
  const readable = sql`FROM public.integration_account readable_mailbox
    WHERE readable_mailbox.tenant_id = ${scope.tenantId}::uuid
      AND readable_mailbox.id = ANY(${uuidArray(scope.sourceAccountIds)})
      AND ${mailboxReadAccountPredicate('readable_mailbox', scope.userId)}`
  const account = sql.ref(`${alias}.source_account_id`)
  return sql<boolean>`(${sql.ref(`${alias}.tenant_id`)} = ${scope.tenantId}::uuid
    AND ${account} = ANY(ARRAY(SELECT readable_mailbox.id ${readable}))
    AND ((${sql.ref(`${alias}.user_id`)}, ${account}) IN (
      SELECT readable_mailbox.user_id, readable_mailbox.id ${readable})) IS TRUE)`
}

/** The covered mailboxes as a uuid[] argument, for set-returning lookups that take one. */
export function mailboxOwnerSourceAccountArray(scope: MailboxOwnerScope) {
  if (!scope.readable || scope.sourceAccountIds.length === 0) {
    throw new MailboxOwnerScopeError('A mailbox scope that covers no mailbox cannot be read.')
  }
  return uuidArray(scope.sourceAccountIds)
}

/** Native metadata remains readable while old rows are NULL pending the bounded admin backfill. */
export const EMAIL_CORRESPONDENCE_KINDS = ['received', 'sent'] as const

export function emailMessageKindSql(alias: string) {
  const m = (column: string) => sql.ref(`${alias}.${column}`)
  return sql<'received' | 'sent' | 'draft' | 'sara_draft'>`CASE
    WHEN ${m('message_kind')} IN ('received','sent','draft','sara_draft') THEN ${m('message_kind')}
    ELSE public.email_message_effective_kind_v1(
    ${m('message_kind')},${m('direction')},${m('flags')},${m('raw')},${m('folder_role')},
    CASE ${m('source_provider')}
      WHEN 'sara'::public.provider_enum THEN 'sara'::text
      WHEN 'google'::public.provider_enum THEN 'google'::text
      WHEN 'microsoft'::public.provider_enum THEN 'microsoft'::text
      WHEN 'imap'::public.provider_enum THEN 'imap'::text
      ELSE NULL::text END) END`
}

export function emailMessageProviderStateSql(alias: string) {
  const m = (column: string) => sql.ref(`${alias}.${column}`)
  // A materialized kind identifies rows whose writer/backfill resolved raw deletion evidence;
  // legacy rows have a NULL kind even though provider_state defaulted to 'active'.
  // Keep cheap affirmative deletion markers authoritative even before another metadata write.
  return sql<'active' | 'draft' | 'deleted'>`CASE
    WHEN ${m('deleted_at')} IS NOT NULL OR ${m('folder_role')}='trash'
      OR ${m('flags')}->>'deleted'='true'
      OR COALESCE(${m('flags')}->'labels','[]'::jsonb) @> '["TRASH"]'::jsonb
      OR COALESCE(${m('flags')}->'raw','[]'::jsonb) @> '["\\\\Deleted"]'::jsonb THEN 'deleted'
    WHEN ${m('message_kind')} IN ('received','sent','draft','sara_draft')
      AND ${m('provider_state')} IN ('active','draft','deleted') THEN ${m('provider_state')}
    ELSE public.email_message_effective_provider_state_v1(
      ${m('provider_state')},${m('deleted_at')},${m('flags')},${m('raw')},${m('folder_role')},${emailMessageKindSql(alias)}) END`
}

export function emailMessageDirectionSql(alias: string) {
  return sql<'inbound' | 'outbound' | null>`CASE ${emailMessageKindSql(alias)}
    WHEN 'received' THEN 'inbound' WHEN 'sent' THEN 'outbound' ELSE NULL END`
}

export function emailMessageCorrespondencePredicate(
  alias: string,
  options: { includeDeleted?: boolean; boundAccountAlias?: string; retainedTenantValue?: string } = {}
) {
  const current = options.includeDeleted ? sql<boolean>`TRUE` : sql<boolean>`${sql.ref(`${alias}.deleted_at`)} IS NULL
    AND ${emailMessageProviderStateSql(alias)} <> 'deleted'`
  // The discovery page already binds the account by tenant and source id in the same EXISTS.
  const accountScope = options.boundAccountAlias
    ? mailboxReadAccountPredicate(options.boundAccountAlias, sql.ref<string>(`${alias}.user_id`), false)
    : mailAccountContentRetainedPredicate({
        tenantId: `${alias}.tenant_id`,
        sourceAccountId: `${alias}.source_account_id`,
        tenantValue: options.retainedTenantValue,
      })
  return sql<boolean>`(${current} AND ${accountScope}
    AND ${sql.ref(`${alias}.superseded_by_message_id`)} IS NULL
    AND ${emailMessageKindSql(alias)} IN ('received', 'sent'))`
}

/**
 * The visible mail of a tenant, for counting only: word for word the condition of idx_email_message_visible_coverage_v1.
 * The predicate above asks the stored kind first, and PostgreSQL no longer recognises the index in it. Both name the same
 * mail; this one also trusts a deletion mark that stands only in the raw provider data. Change it only with the index.
 */
export function emailMessageVisibleCountPredicate(alias: string) {
  const m = (column: string) => sql.ref(`${alias}.${column}`)
  const kind = sql`public.email_message_effective_kind_v1(
    ${m('message_kind')},${m('direction')},${m('flags')},${m('raw')},${m('folder_role')},
    CASE ${m('source_provider')}
      WHEN 'sara'::public.provider_enum THEN 'sara'::text
      WHEN 'google'::public.provider_enum THEN 'google'::text
      WHEN 'microsoft'::public.provider_enum THEN 'microsoft'::text
      WHEN 'imap'::public.provider_enum THEN 'imap'::text
      ELSE NULL::text END)`
  return sql<boolean>`(${m('deleted_at')} IS NULL AND ${m('superseded_by_message_id')} IS NULL
    AND public.email_message_effective_provider_state_v1(
      ${m('provider_state')},${m('deleted_at')},${m('flags')},${m('raw')},${m('folder_role')},${kind}) <> 'deleted'
    AND ${kind} IN ('received','sent')
    AND ${mailAccountContentRetainedPredicate({ tenantId: `${alias}.tenant_id`, sourceAccountId: `${alias}.source_account_id` })})`
}

interface StoredMailKindInput {
  message_kind?: string | null
  deleted_at?: unknown
  superseded_by_message_id?: unknown
  provider_state?: string | null
  folder_role?: string | null
  source_provider?: string | null
  direction?: string | null
  flags?: Record<string, any> | null
  raw?: unknown
}

export function effectiveEmailMessageKind(message: StoredMailKindInput) {
  if (['received', 'sent', 'draft', 'sara_draft'].includes(message.message_kind ?? '')) return message.message_kind!
  return classifyProviderEmail({ provider: message.source_provider ?? '', flags: message.flags ?? {},
    raw: message.raw, folderRole: message.folder_role, direction: message.direction === 'outbound' ? 'outbound' : 'inbound' }).messageKind
}

/** Already queued jobs use the same native fallback before any pipeline claim or egress. */
export function isEmailMessageCorrespondence(message: StoredMailKindInput): boolean {
  const native = classifyProviderEmail({ provider: message.source_provider ?? '', flags: message.flags ?? {},
    raw: message.raw, folderRole: message.folder_role, direction: message.direction === 'outbound' ? 'outbound' : 'inbound' })
  return !message.deleted_at && !message.superseded_by_message_id && message.provider_state !== 'deleted'
    && native.providerState !== 'deleted' && EMAIL_CORRESPONDENCE_KINDS.some(kind => kind === effectiveEmailMessageKind(message))
}

/** Native provider proof is available before materialized flag/header columns are backfilled. */
export function emailMessageProviderFlagsSql(alias: string) {
  const m = (column: string) => sql.ref(`${alias}.${column}`)
  const stored = sql`COALESCE(${m('provider_flags')},'{}'::jsonb)`
  const flags = sql`COALESCE(${m('flags')},'{}'::jsonb)`
  const raw = sql`COALESCE(${m('raw')},'{}'::jsonb)`
  const nativeFlags = sql`COALESCE(${flags}->'raw',${raw}#>'{flags,raw}',${raw}->'flags','[]'::jsonb)`
  const verb = sql`COALESCE(CASE WHEN ${stored}->>'last_verb_executed' ~ '^[0-9]{1,9}$'
      THEN (${stored}->>'last_verb_executed')::integer END,
    CASE WHEN ${flags}->>'last_verb_executed' ~ '^[0-9]{1,9}$' THEN (${flags}->>'last_verb_executed')::integer END,
    (SELECT CASE WHEN property->>'value' ~ '^[0-9]{1,9}$' THEN (property->>'value')::integer END
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(${raw}->'singleValueExtendedProperties')='array'
        THEN ${raw}->'singleValueExtendedProperties' ELSE '[]'::jsonb END) property
      WHERE lower(property->>'id')='integer 0x1081' LIMIT 1))`
  return sql<Record<string, unknown>>`(${flags} || ${stored} || jsonb_build_object(
    'last_verb_executed',${verb},
    'answered',COALESCE(${stored}->>'answered','false')='true' OR COALESCE(${flags}->>'answered','false')='true'
      OR COALESCE(${flags}->>'isAnswered','false')='true'
      OR ${nativeFlags} @> jsonb_build_array(chr(92)||'Answered') OR COALESCE(${verb},0) IN (102,103),
    'forwarded',COALESCE(${stored}->>'forwarded','false')='true' OR COALESCE(${flags}->>'forwarded','false')='true'
      OR ${nativeFlags} @> '["$Forwarded"]'::jsonb OR ${nativeFlags} @> jsonb_build_array(chr(92)||'Forwarded') OR COALESCE(${verb},0)=104))`
}

function emailMessageNativeHeaderSql(alias: string, name: 'in-reply-to' | 'references') {
  const headers = sql`CASE WHEN jsonb_typeof(${sql.ref(`${alias}.raw_headers`)}) IN ('array','object')
      AND ${sql.ref(`${alias}.raw_headers`)} NOT IN ('[]'::jsonb,'{}'::jsonb) THEN ${sql.ref(`${alias}.raw_headers`)}
    ELSE ${sql.ref(`${alias}.raw`)}->'internetMessageHeaders' END`
  return sql<string | null>`CASE WHEN jsonb_typeof(${headers})='array' THEN (
      SELECT string_agg(header->>'value',' ') FROM jsonb_array_elements(${headers}) header
      WHERE lower(header->>'name')=${name})
    WHEN jsonb_typeof(${headers})='object' THEN (
      SELECT string_agg(value #>> '{}',' ') FROM jsonb_each(${headers}) header(key,value)
      WHERE lower(key)=${name}) END`
}

export function emailMessageInReplyToSql(alias: string) {
  return sql<string | null>`COALESCE(NULLIF(${sql.ref(`${alias}.in_reply_to`)},''),${emailMessageNativeHeaderSql(alias,'in-reply-to')})`
}

export function emailMessageReferencesSql(alias: string) {
  return sql<string[]>`CASE WHEN COALESCE(cardinality(${sql.ref(`${alias}.references`)}),0)>0
    THEN ${sql.ref(`${alias}.references`)} ELSE COALESCE(regexp_split_to_array(
      NULLIF(btrim(${emailMessageNativeHeaderSql(alias,'references')}),''),'[[:space:]]+'),'{}'::text[]) END`
}

/** AI policy without a mail-kind filter, for an explicitly requested unsent-draft read only. */
export function emailMessageAiAllowedPredicate(alias: string) {
  return sql<boolean>`NOT EXISTS (
    SELECT 1 FROM public.object_ref mr
    WHERE mr.tenant_id = ${sql.ref(`${alias}.tenant_id`)}
      AND mr.object_type = 'email_message'
      AND mr.object_id = ${sql.ref(`${alias}.id`)}
      AND (mr.no_ai_usage = TRUE OR mr.deleted_at IS NOT NULL)
  )`
}

/** Normal AI reads also require current correspondence; a draft is never research evidence. */
export function emailMessageAiUsablePredicate(alias: string) {
  return sql<boolean>`(${emailMessageCorrespondencePredicate(alias)}
    AND ${emailMessageAiAllowedPredicate(alias)})`
}

/** Exact sender ownership: manual address roles win over a mailbox/alias/user identity. */
export function emailMessageOwnedReplySenderPredicate(alias: string) {
  const m = (column: string) => sql.ref(`${alias}.${column}`)
  const sender = sql`lower(NULLIF(btrim(COALESCE(${m('from_email_norm')},
    ${m('from_addr')}->>'email',${m('from_addr')}->>'address',
    ${m('from_addr')}#>>'{0,email}',${m('from_addr')}#>>'{0,address}','')), ''))`
  const manual = sql`SELECT entry.value->>'state' AS state
    FROM public.tenant_settings settings
    CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(settings.value->'entries')='array'
      THEN settings.value->'entries' ELSE '[]'::jsonb END) WITH ORDINALITY entry(value, position)
    WHERE settings.tenant_id=${m('tenant_id')} AND settings.key='workspace_own_identity'
      AND entry.value->>'kind'='address'
      AND entry.value->>'state' IN ('own','not_own','test_sender')
      AND jsonb_typeof(entry.value->'changed_at')='string'
      AND (entry.value->>'user_id' IS NULL OR entry.value->>'user_id'=${m('user_id')}::text)
      AND lower(btrim(entry.value->>'value'))=${sender}
    ORDER BY entry.position DESC LIMIT 1`
  return sql<boolean>`(${sender} IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM (${manual}) address_role WHERE address_role.state IN ('not_own','test_sender'))
    AND (EXISTS (SELECT 1 FROM (${manual}) address_role WHERE address_role.state='own')
      OR EXISTS (SELECT 1 FROM public.integration_account account
        WHERE account.tenant_id=${m('tenant_id')} AND account.user_id=${m('user_id')}
          AND account.deleted_at IS NULL
          AND lower(btrim(account.account_email))=${sender})
      OR EXISTS (SELECT 1 FROM public.mailbox_identity_profile identity
        JOIN public.integration_account account ON account.tenant_id=identity.tenant_id
          AND account.id=identity.source_account_id AND account.user_id=${m('user_id')}
        WHERE identity.tenant_id=${m('tenant_id')}
          AND account.deleted_at IS NULL AND identity.is_owned_reply_identity
          AND lower(btrim(identity.identity_email_norm))=${sender})
      OR EXISTS (SELECT 1 FROM public.user_profiles profile
        WHERE profile.tenant_id=${m('tenant_id')} AND profile.user_id=${m('user_id')}
          AND profile.is_active IS NOT FALSE AND lower(btrim(profile.email))=${sender})))`
}

/**
 * Whether a stored participant row really names its contact: the contact wrote from that address, or the
 * address stands on the contact card or was confirmed by the user. Older rows gave a contact every
 * recipient of its mails, the owner's own addresses included. `participant` is the row's alias.
 */
export function participantNamesItsContact(participant: string) {
  const column = (name: string) => sql.ref(`${participant}.${name}`)
  return sql<boolean>`(${column('role')} IN ('sender', 'from')
    OR EXISTS (SELECT 1 FROM public.contact participant_card WHERE participant_card.id = ${column('contact_id')}
      AND (${column('email_norm')} IN (lower(participant_card.contacts->>'email'), lower(participant_card.contacts->>'work_email'),
          lower(participant_card.contacts->>'personal_email'))
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(participant_card.contacts->'emails') = 'array'
            THEN participant_card.contacts->'emails' ELSE '[]'::jsonb END) card_email
          WHERE lower(COALESCE(card_email->>'value', card_email->>'email', card_email #>> '{}')) = ${column('email_norm')})))
    OR EXISTS (SELECT 1 FROM public.contact_channel_link confirmed
      JOIN public.contact_point confirmed_point ON confirmed_point.id = confirmed.contact_point_id
      WHERE confirmed.person_id = ${column('contact_id')} AND confirmed.type = 'email' AND confirmed.valid_to IS NULL
        AND confirmed_point.value_norm = ${column('email_norm')}))`
}
