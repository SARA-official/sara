import { createHash } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../../config/database'
import { connectorContactAiVisibilityPredicate } from '../../../../connectors/ConnectorSourceAuthorization'
import { activeContactPredicate } from '../selection/predicate'
import {
  NO_MAIL_ACCOUNT_COVERAGE,
  contractMailQuality,
  resolveMailCoverage,
  type MailCoverage,
} from './MailCoverage'
import { mailboxReadAccountPredicate } from '../../../MailboxReadAccess'

/** The W02 link table, which the shared `Database` type does not describe. */
interface CanonicalChannelTables {
  contact_channel_link: {
    tenant_id: string
    person_id: string
    contact_point_id: string
    type: string
  }
}

export class ContactScopeError extends Error {
  constructor(readonly code: 'unauthorized' | 'not_found' | 'forbidden' | 'invalid_selection') {
    super(code)
  }
}

export interface AuthorizedContactScope {
  readonly tenantId: string
  readonly principalId: string
  readonly contactId: string
  readonly perspective: 'personal'
  readonly accountIds: readonly string[]
  readonly addresses: readonly string[]
  readonly permissionRevision: string
  readonly sourceKnown: boolean
  readonly sourceCoverage: 'complete' | 'partial' | 'unknown'
  readonly sourceWatermark: string | null
  /**
   * The period the selected mailboxes are complete for (decision D2). `sourceCoverage` is its
   * three-state form; every reader that shows a number from it shows `mailCoverage.since` with it.
   */
  readonly mailCoverage: MailCoverage
  readonly fingerprint: string
}

export interface AuthorizedCompanyContactScope {
  readonly tenantId: string
  readonly principalId: string
  readonly companyId: string
  readonly contactIds: readonly string[]
  readonly perspective: 'personal'
  readonly accountIds: readonly string[]
  readonly addresses: readonly string[]
  readonly permissionRevision: string
  readonly sourceKnown: boolean
  readonly sourceCoverage: 'complete' | 'partial' | 'unknown'
  readonly sourceWatermark: string | null
  readonly mailCoverage: MailCoverage
  readonly fingerprint: string
}

const email = (value: unknown): string | null => {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized) ? normalized : null
}

function addressesFrom(value: unknown): string[] {
  if (typeof value === 'string') return email(value) ? [email(value)!] : []
  if (Array.isArray(value)) return value.flatMap(addressesFrom)
  if (value && typeof value === 'object') {
    const entry = value as Record<string, unknown>
    return addressesFrom(entry.value ?? entry.email ?? entry.address ?? entry.raw)
  }
  return []
}

/**
 * The providers whose accounts contain a person's mail, including read-only archive imports.
 * This read-source list does not grant sync, send, draft, or mailbox-action capabilities.
 * The `sara` account is not one: it is
 * "SARA Internal" (`IntegrationAccountService.ensureSaraAccount`), created for the in-app calendar
 * with `enabled_products.mail = false`, and no mail is ever stored under it. Counting it as a mail
 * source would make a user without a connected mailbox read as complete, an exact 0 where nothing
 * is known.
 */
export const MAIL_SOURCE_PROVIDERS = ['google', 'microsoft', 'imap', 'mail_import'] as const

async function resolveOwnedMailAccounts(
  db: Kysely<Database>,
  tenantId: string,
  principalId: string,
  requestedIds?: readonly string[]
) {
  const owned = await db
    .selectFrom('integration_account')
    .select(['id', 'provider', 'status', 'updated_at', 'last_full_sync_at', 'last_delta_sync_at'])
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', principalId)
    .where(mailboxReadAccountPredicate('integration_account', principalId, false))
    .where('provider', 'in', [...MAIL_SOURCE_PROVIDERS])
    .execute()
  const ownedIds = new Set(owned.map((row) => row.id))
  if (requestedIds?.some((id) => !ownedIds.has(id))) throw new ContactScopeError('forbidden')
  const accountIds = [...new Set(requestedIds ?? [...ownedIds])].sort()
  const selected = owned.filter((row) => accountIds.includes(row.id))
  const perAccountWatermarks = selected.map(
    (row) =>
      [row.last_full_sync_at, row.last_delta_sync_at]
        .filter((date): date is Date => date instanceof Date)
        .sort((a, b) => b.getTime() - a.getTime())[0] ?? null
  )
  const sourceWatermark = perAccountWatermarks.some((date) => date === null)
    ? null
    : ((perAccountWatermarks as Date[])
        .sort((a, b) => a.getTime() - b.getTime())[0]
        ?.toISOString() ?? null)
  return { accountIds, selected, sourceWatermark }
}

export async function resolveAuthorizedContactScope(
  db: Kysely<Database>,
  request: FastifyRequest,
  contactId: string,
  selection: { accountIds?: readonly string[]; addressIds?: readonly string[] } = {}
): Promise<AuthorizedContactScope> {
  const tenantId = request.tenantId
  const principalId = request.user?.id
  if (!tenantId || !principalId) throw new ContactScopeError('unauthorized')
  return resolveAuthorizedContactScopeForPrincipal(db, { tenantId, principalId }, contactId, selection)
}

/** Resolve personal contact scope for an already authenticated server principal. */
export async function resolveAuthorizedContactScopeForPrincipal(
  db: Kysely<Database>,
  { tenantId, principalId }: { tenantId: string; principalId: string },
  contactId: string,
  selection: { accountIds?: readonly string[]; addressIds?: readonly string[]; forAi?: boolean } = {}
): Promise<AuthorizedContactScope> {
  const contact = await db
    .selectFrom('contact')
    .select(['id', 'contacts', 'updated_at'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', contactId)
    .$if(selection.forAi === true, (query) => query
      .where(activeContactPredicate('contact'))
      .where(connectorContactAiVisibilityPredicate({ tenantIdColumn: 'contact.tenant_id', contactIdColumn: 'contact.id' }))
      .where(sql<boolean>`NOT EXISTS (
        SELECT 1 FROM public.object_ref source
        WHERE source.tenant_id = contact.tenant_id AND source.object_type = 'contact'
          AND source.object_id = contact.id AND (source.no_ai_usage OR source.deleted_at IS NOT NULL)
      )`))
    .executeTakeFirst()
  if (!contact) throw new ContactScopeError('not_found')

  // integration_account is the existing mailbox ownership authority. Team-wide
  // reads need a separate permission grant and are intentionally absent here.
  const { accountIds, selected, sourceWatermark } = await resolveOwnedMailAccounts(
    db,
    tenantId,
    principalId,
    selection.accountIds
  )

  const contacts = contact.contacts as Record<string, unknown> | null
  // The contact's addresses: the legacy record plus every canonical email link, current or
  // ended — an address the contact used to have still resolves the mail it was used in.
  const links = await (db as unknown as Kysely<CanonicalChannelTables>)
    .selectFrom('contact_channel_link')
    .select(['contact_point_id'])
    .where('tenant_id', '=', tenantId)
    .where('person_id', '=', contactId)
    .where('type', '=', 'email')
    .execute()
  const linkedPointIds = [...new Set(links.map((row) => row.contact_point_id))]
  const linkedPoints = linkedPointIds.length
    ? await db
        .selectFrom('contact_point')
        .select(['id', 'value_norm'])
        .where('tenant_id', '=', tenantId)
        .where('type', '=', 'email')
        .where('id', 'in', linkedPointIds)
        .execute()
    : []
  const linkedAddresses = [
    ...new Set([
      ...addressesFrom(contacts?.email),
      ...addressesFrom(contacts?.emails),
      ...linkedPoints.flatMap((point) => addressesFrom(point.value_norm)),
    ]),
  ].sort()
  let addresses = linkedAddresses
  if (selection.addressIds !== undefined) {
    const points = selection.addressIds.length
      ? await db
          .selectFrom('contact_point')
          .select(['id', 'value_norm'])
          .where('tenant_id', '=', tenantId)
          .where('type', '=', 'email')
          .where('id', 'in', [...new Set(selection.addressIds)])
          .execute()
      : []
    if (
      points.length !== new Set(selection.addressIds).size ||
      points.some((point) => !linkedAddresses.includes(point.value_norm))
    ) {
      throw new ContactScopeError('invalid_selection')
    }
    addresses = points.map((point) => point.value_norm).sort()
  }
  // A mailbox contributes what decides its rights (which one, connected or not), never what a sync
  // writes on its row. A new or changed mail moves the dataset revision of the read that pages it.
  const permissionRevision = createHash('sha256')
    .update(
      JSON.stringify([
        contact.updated_at.toISOString(),
        selected.map((row) => [row.id, row.provider, row.status]).sort(),
      ])
    )
    .digest('hex')
  // Nothing about this contact's mail can be read without a mailbox, a contact record and an
  // address to match on; only then does the mailboxes' own window decide (decision D2).
  const nothingToMatch = accountIds.length === 0 || contacts === null || addresses.length === 0
  const mailCoverage = nothingToMatch
    ? NO_MAIL_ACCOUNT_COVERAGE
    : await resolveMailCoverage(db, { tenantId, principalId, accounts: selected })
  const sourceCoverage = nothingToMatch ? 'unknown' : contractMailQuality(mailCoverage)
  const sourceKnown = sourceCoverage !== 'unknown'
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        tenantId,
        principalId,
        contactId,
        'personal',
        accountIds,
        addresses,
        permissionRevision,
      ])
    )
    .digest('hex')
  return {
    tenantId,
    principalId,
    contactId,
    perspective: 'personal',
    accountIds,
    addresses,
    permissionRevision,
    sourceKnown,
    sourceCoverage,
    sourceWatermark,
    mailCoverage,
    fingerprint,
  }
}

/**
 * The same personal mailbox authority as a contact read, widened only to every current active
 * contact linked to one active company. No team mailbox or client-supplied tenant scope enters.
 */
export async function resolveAuthorizedCompanyContactScope(
  db: Kysely<Database>,
  request: FastifyRequest,
  companyId: string,
  selection: { accountIds?: readonly string[] } = {}
): Promise<AuthorizedCompanyContactScope> {
  const tenantId = request.tenantId
  const principalId = request.user?.id
  if (!tenantId || !principalId) throw new ContactScopeError('unauthorized')

  const company = await db
    .selectFrom('company')
    .select(['id', 'updated_at'])
    .where('tenant_id', '=', tenantId)
    .where('id', '=', companyId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  if (!company) throw new ContactScopeError('not_found')

  const contacts = await db
    .selectFrom('contact_company as link')
    .innerJoin('contact as contact', (join) =>
      join
        .onRef('contact.tenant_id', '=', 'link.tenant_id')
        .onRef('contact.id', '=', 'link.contact_id')
    )
    .select(['contact.id', 'contact.contacts', 'contact.updated_at'])
    .where('link.tenant_id', '=', tenantId)
    .where('link.company_id', '=', companyId)
    .where('link.is_current', '=', true)
    .where('contact.deleted_at', 'is', null)
    .execute()
  const contactIds = [...new Set(contacts.map((contact) => contact.id))].sort()
  const links = contactIds.length
    ? await (db as unknown as Kysely<CanonicalChannelTables>)
        .selectFrom('contact_channel_link')
        .select(['person_id', 'contact_point_id'])
        .where('tenant_id', '=', tenantId)
        .where('person_id', 'in', contactIds)
        .where('type', '=', 'email')
        .execute()
    : []
  const pointIds = [...new Set(links.map((link) => link.contact_point_id))]
  const points = pointIds.length
    ? await db
        .selectFrom('contact_point')
        .select(['id', 'value_norm'])
        .where('tenant_id', '=', tenantId)
        .where('type', '=', 'email')
        .where('id', 'in', pointIds)
        .execute()
    : []
  const addresses = [
    ...new Set([
      ...contacts.flatMap((contact) => {
        const legacy = contact.contacts as Record<string, unknown> | null
        return [...addressesFrom(legacy?.email), ...addressesFrom(legacy?.emails)]
      }),
      ...points.flatMap((point) => addressesFrom(point.value_norm)),
    ]),
  ].sort()
  const { accountIds, selected, sourceWatermark } = await resolveOwnedMailAccounts(
    db,
    tenantId,
    principalId,
    selection.accountIds
  )
  const permissionRevision = createHash('sha256')
    .update(
      JSON.stringify([
        company.updated_at.toISOString(),
        contacts.map((contact) => [contact.id, contact.updated_at.toISOString()]).sort(),
        selected.map((row) => [row.id, row.provider, row.status]).sort(),
      ])
    )
    .digest('hex')
  const nothingToMatch = accountIds.length === 0 || addresses.length === 0
  const mailCoverage = nothingToMatch
    ? NO_MAIL_ACCOUNT_COVERAGE
    : await resolveMailCoverage(db, { tenantId, principalId, accounts: selected })
  const sourceCoverage = nothingToMatch ? 'unknown' : contractMailQuality(mailCoverage)
  const sourceKnown = sourceCoverage !== 'unknown'
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify([
        tenantId,
        principalId,
        companyId,
        'personal',
        contactIds,
        accountIds,
        addresses,
        permissionRevision,
      ])
    )
    .digest('hex')
  return {
    tenantId,
    principalId,
    companyId,
    contactIds,
    perspective: 'personal',
    accountIds,
    addresses,
    permissionRevision,
    sourceKnown,
    sourceCoverage,
    sourceWatermark,
    mailCoverage,
    fingerprint,
  }
}
