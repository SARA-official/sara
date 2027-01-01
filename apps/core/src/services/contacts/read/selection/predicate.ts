import { MAIL_SOURCE_PROVIDERS } from '../scope/AuthorizedContactScope'
import { createHash } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import { sql, type Kysely, type RawBuilder } from 'kysely'
import type { Database } from '../../../../config/database'
import { mailboxReadAccountPredicate } from '../../../MailboxReadAccess'

export interface ContactListScope {
  readonly tenantId: string
  readonly principalId: string
  readonly perspective: 'personal'
  readonly accountIds: readonly string[]
  readonly permissionRevision: string
  readonly fingerprint: string
}

export type ContactActivity = 'active' | 'inactive' | 'all'

export interface ContactListPredicateQuery {
  readonly activity?: ContactActivity
  readonly search?: string
  readonly company_ids?: readonly string[]
  readonly initiative_ids?: readonly string[]
  readonly hat_ids?: readonly string[]
  readonly label_ids?: readonly string[]
  /** Maintained contact groups (F-3/M6); the caller has already established that M6 is applied. */
  readonly group_ids?: readonly string[]
  readonly tags?: readonly string[]
  readonly formality?: 'du' | 'Sie' | 'unknown'
  readonly introduced_by?: string
}

/**
 * The active contact domain over a `public.contact` row: not in the trash and not merged away
 * into another contact. A merged source stays as a historical identity and its redirect is the
 * active resolution, so no active read lists it. Every reader of the active domain uses this.
 */
export function activeContactPredicate(alias = 'p'): RawBuilder<boolean> {
  return sql<boolean>`(${sql.ref(`${alias}.deleted_at`)} is null
    and not exists (select 1 from public.contact_merge_redirect merged_away
      where merged_away.tenant_id = ${sql.ref(`${alias}.tenant_id`)}
        and merged_away.source_id = ${sql.ref(`${alias}.id`)}))`
}

/**
 * The same domain for readers of the Schema-V1 `public.contact` view, which has no lifecycle
 * columns and is not changed: the physical person row decides.
 */
export function activeContactViewPredicate(alias = 'contact'): RawBuilder<boolean> {
  return sql<boolean>`exists (select 1 from public.contact lifecycle
    where lifecycle.id = ${sql.ref(`${alias}.id`)}
      and lifecycle.tenant_id = ${sql.ref(`${alias}.tenant_id`)}
      and ${activeContactPredicate('lifecycle')})`
}

/** User-list activity only: identity, evidence and merge readers keep their lifecycle domain. */
export function contactActivityPredicate(
  activity: ContactActivity = 'active',
  alias = 'p'
): RawBuilder<boolean> {
  return activity === 'all'
    ? sql<boolean>`true`
    : sql<boolean>`${sql.ref(`${alias}.is_active`)} = ${activity === 'active'}`
}

/** A literal ILIKE needle: `%`, `_` and `\` in what a person typed match themselves. */
export function containsPattern(search: string): string {
  return `%${search.replace(/[\\%_]/g, (character) => `\\${character}`)}%`
}

/**
 * Search matches what a person can see of a contact: names, the current company and role, and
 * channel values. It never matches the JSON document itself, whose key names ("email", "phone",
 * "role") are in nearly every row.
 */
export function contactSearchPredicate(
  scope: Pick<ContactListScope, 'tenantId'>,
  search: string,
  alias = 'p'
): RawBuilder<boolean> {
  const pattern = containsPattern(search)
  const ref = (column: string) => sql.ref(`${alias}.${column}`)
  // Keys are fixed identifiers, inlined so the operator never resolves against an untyped value.
  const scalar = (key: string) =>
    sql`case when jsonb_typeof(${ref('contacts')}->${sql.lit(key)}) in ('string', 'number')
      then ${ref('contacts')}->>${sql.lit(key)} end`
  const list = (key: string) =>
    sql`case when jsonb_typeof(${ref('contacts')}->${sql.lit(key)}) = 'array'
      then ${ref('contacts')}->${sql.lit(key)} else '[]'::jsonb end`
  return sql<boolean>`(
    ${ref('first_name')} ilike ${pattern}
    or ${ref('last_name')} ilike ${pattern}
    or coalesce(${ref('nickname')}, '') ilike ${pattern}
    or concat_ws(' ', nullif(btrim(${ref('first_name')}), ''),
      nullif(btrim(${ref('last_name')}), '')) ilike ${pattern}
    or exists (
      select 1 from (
        select ${scalar('email')} as value
        union all select ${scalar('phone')}
        union all select ${scalar('mobile')}
        union all select ${scalar('role')}
        union all select ${scalar('organization')}
        union all select case when jsonb_typeof(entry.value) in ('string', 'number')
            then entry.value #>> '{}'
            else coalesce(entry.value->>'value', entry.value->>'email',
              entry.value->>'address', entry.value->>'number') end
          from jsonb_array_elements(${list('emails')} || ${list('phones')}) entry(value)
      ) channel(value)
      where channel.value ilike ${pattern}
    )
    or exists (
      select 1 from public.contact_channel_link channel_link
      where channel_link.tenant_id = ${scope.tenantId}::uuid
        and channel_link.person_id = ${ref('id')}
        and channel_link.valid_to is null
        and channel_link.value_raw ilike ${pattern}
    )
    or exists (
      select 1 from contact_company search_cc
      join company search_company on search_company.id = search_cc.company_id
        and search_company.tenant_id = search_cc.tenant_id
      where search_cc.contact_id = ${ref('id')}
        and search_cc.tenant_id = ${scope.tenantId}::uuid
        and search_cc.is_current = true
        and (search_company.name ilike ${pattern}
          or coalesce(search_cc.role_title, '') ilike ${pattern})
    )
  )`
}

export async function resolveAuthorizedContactListScope(
  db: Kysely<Database>,
  request: FastifyRequest
): Promise<ContactListScope> {
  const tenantId = request.tenantId
  const principalId = request.user?.id
  if (!tenantId || !principalId) throw new ContactListScopeError('unauthorized')

  const accounts = await db
    .selectFrom('integration_account')
    .select(['id', 'provider', 'status'])
    .where('tenant_id', '=', tenantId)
    .where('user_id', '=', principalId)
    .where(mailboxReadAccountPredicate('integration_account', principalId, false))
    .where('provider', 'in', ['sara', ...MAIL_SOURCE_PROVIDERS])
    .execute()
  const accountIds = accounts.map((account) => account.id).sort()
  // The state of the RIGHTS: which mailboxes are read and whether each is connected. A removed
  // or deleted one drops out of the set above. Nothing a sync writes belongs here (`updated_at`
  // moves on every write of the row): whether the values moved is `dataset_revision`'s question.
  const permissionRevision = createHash('sha256')
    .update(
      JSON.stringify(
        accounts.map((account) => [account.id, account.provider, account.status]).sort()
      )
    )
    .digest('hex')
  const fingerprint = createHash('sha256')
    .update(JSON.stringify([tenantId, principalId, 'personal', accountIds, permissionRevision]))
    .digest('hex')
  return {
    tenantId,
    principalId,
    perspective: 'personal',
    accountIds,
    permissionRevision,
    fingerprint,
  }
}

export class ContactListScopeError extends Error {
  constructor(readonly code: 'unauthorized') {
    super(code)
  }
}

/** The one predicate used by rows, totals, and group/facet counts. */
export function buildContactListPredicate(
  scope: ContactListScope,
  query: ContactListPredicateQuery,
  alias = 'p'
): RawBuilder<unknown> {
  const predicates: RawBuilder<unknown>[] = [
    sql`${sql.ref(`${alias}.tenant_id`)} = ${scope.tenantId}::uuid`,
    // The list, its counts and every selection read the active domain; trashed contacts live
    // in the trash read until they are restored or purged, merged sources behind their redirect.
    activeContactPredicate(alias),
    contactActivityPredicate(query.activity, alias),
  ]
  const search = query.search?.trim()
  if (search) predicates.push(contactSearchPredicate(scope, search, alias))
  if (query.formality) {
    // No recorded formality is the same "not known" the legacy filter meant by `unknown`.
    predicates.push(
      query.formality === 'unknown'
        ? sql`coalesce(${sql.ref(`${alias}.formality`)}, 'unknown') = 'unknown'`
        : sql`${sql.ref(`${alias}.formality`)} = ${query.formality}`
    )
  }
  if (query.introduced_by) {
    predicates.push(sql`exists (
      select 1 from public.contact_relation introduced
      where introduced.tenant_id = ${scope.tenantId}::uuid
        and introduced.contact_id = ${sql.ref(`${alias}.id`)}
        and introduced.related_contact_id = ${query.introduced_by}::uuid
        and introduced.type = 'introduced_by'
    )`)
  }
  if (query.company_ids?.length) {
    predicates.push(sql`exists (
      select 1 from contact_company cc
      where cc.contact_id = ${sql.ref(`${alias}.id`)}
        and cc.tenant_id = ${scope.tenantId}::uuid
        and cc.company_id = any(${query.company_ids}::uuid[])
        and cc.is_current = true
    )`)
  }
  if (query.initiative_ids?.length) {
    predicates.push(sql`exists (
      select 1 from initiative_stakeholder stakeholder
      join initiative i on i.id = stakeholder.initiative_id
      where stakeholder.person_id = ${sql.ref(`${alias}.id`)}
        and stakeholder.initiative_id in (${sql.join(query.initiative_ids.map((id) => sql`${id}::uuid`))})
        and i.tenant_id = ${scope.tenantId}::uuid
        and i.archived_at is null
    )`)
  }
  if (query.hat_ids?.length) {
    predicates.push(sql`exists (
      select 1 from contact_hats ch
      where ch.contact_id = ${sql.ref(`${alias}.id`)}
        and ch.tenant_id = ${scope.tenantId}::uuid
        and ch.hat_id in (${sql.join(query.hat_ids.map((id) => sql`${id}::uuid`))})
        and ch.is_active = true
    )`)
  }
  if (query.label_ids?.length) {
    predicates.push(sql`exists (
      select 1 from public.contact_label_membership membership
      join public.contact_label label on label.tenant_id = membership.tenant_id
        and label.id = membership.label_id
      where membership.tenant_id = ${scope.tenantId}::uuid
        and membership.contact_id = ${sql.ref(`${alias}.id`)}
        and membership.label_id in (${sql.join(query.label_ids.map((id) => sql`${id}::uuid`))})
        and label.archived_at is null
    )`)
  }
  if (query.group_ids?.length) {
    // An archived group is history; it still names the contacts that were put in it by hand.
    predicates.push(sql`exists (
      select 1 from public.contact_group_membership membership
      where membership.tenant_id = ${scope.tenantId}::uuid
        and membership.contact_id = ${sql.ref(`${alias}.id`)}
        and membership.group_id in (${sql.join(query.group_ids.map((id) => sql`${id}::uuid`))})
    )`)
  }
  for (const tag of query.tags ?? []) {
    predicates.push(sql`exists (
      select 1
      from jsonb_each(coalesce(${sql.ref(`${alias}.tags`)}, '{}'::jsonb)) as tag_group(group_name, values)
      where jsonb_typeof(tag_group.values) = 'array'
        and exists (
          select 1 from jsonb_array_elements_text(tag_group.values) tag_value(value)
          where lower(tag_value.value) = lower(${tag})
        )
    )`)
  }
  return sql.join(predicates, sql` and `)
}
