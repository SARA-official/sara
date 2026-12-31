import type { FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'

export class ContactPreferenceError extends Error {
  constructor(
    readonly code:
      | 'unauthorized'
      | 'forbidden'
      | 'not_found'
      | 'version_conflict'
      | 'schema_pending'
  ) {
    super(code)
  }
}

export type PreferenceSortKey =
  | 'name'
  | 'last_name'
  | 'updated'
  | 'last_contact'
  | 'company'
  | 'volume'
export type PreferenceGroupKey = 'none' | 'alphabetical' | 'activity_age' | 'company' | 'favourites'

/**
 * The stored personal list defaults. `null` means "not chosen": the list then uses its own
 * default (favourites first, then A–Z, 100 per page, side panel open). Only `quiet_after_days`
 * could be chosen before the list-defaults migration, so until it is applied the other four read as
 * not chosen and cannot be saved (`choices: 'schema_pending'`).
 */
export interface ViewPreference {
  quiet_after_days: number
  view_mode: 'list' | 'grid'
  column_set: string[]
  sort_key: PreferenceSortKey | null
  group_key: PreferenceGroupKey | null
  page_size: 25 | 50 | 100 | null
  rail_state: 'expanded' | 'collapsed' | null
  record_version: number
}

export const DEFAULT_VIEW_PREFERENCE: ViewPreference = {
  quiet_after_days: 90,
  view_mode: 'list',
  column_set: ['name', 'company', 'last_contact'],
  sort_key: null,
  group_key: null,
  page_size: null,
  rail_state: null,
  record_version: 0,
}

const SCHEMA_CACHE_READY_MS = 60_000
const SCHEMA_CACHE_PENDING_MS = 15_000
let cachedVocabulary: { at: number; ready: boolean } | null = null

export function resetContactPreferenceSchemaCache(): void {
  cachedVocabulary = null
}

/**
 * Whether the list-default columns (`list_*`, NULL = not chosen, in the list's whole sort and
 * group vocabulary) exist: the additive view-preference list-defaults migration. Read from the catalog, never by file name, and
 * cached briefly, so applying the migration needs no restart.
 */
export async function preferenceChoicesReady(
  db: Kysely<Database>,
  now: number = Date.now()
): Promise<boolean> {
  if (
    cachedVocabulary &&
    now - cachedVocabulary.at <
      (cachedVocabulary.ready ? SCHEMA_CACHE_READY_MS : SCHEMA_CACHE_PENDING_MS)
  )
    return cachedVocabulary.ready
  const row = (
    await sql<{ ready: boolean }>`select
      (select count(*) from information_schema.columns
        where table_schema = 'public' and table_name = 'contact_view_preference'
          and column_name in ('list_sort_key', 'list_group_key', 'list_page_size',
            'list_rail_state', 'list_defaults_chosen_at')) = 5
      and exists (
        select 1 from pg_catalog.pg_constraint c
        join pg_catalog.pg_class t on t.oid = c.conrelid
        join pg_catalog.pg_namespace n on n.oid = t.relnamespace
        where n.nspname = 'public' and t.relname = 'contact_view_preference' and c.contype = 'c'
          and c.conname = 'contact_view_preference_list_group_key_check'
          and pg_get_constraintdef(c.oid) like '%''favourites''%'
      ) as ready`.execute(db)
  ).rows[0]
  const ready = row?.ready === true
  cachedVocabulary = { at: now, ready }
  return ready
}

function actor(request: FastifyRequest, write = false) {
  const tenantId = request.tenantId
  const userId = request.user?.id
  if (!tenantId || !userId) throw new ContactPreferenceError('unauthorized')
  if (write && !['admin', 'user'].includes(request.tenantRole ?? request.user?.tenant_role ?? ''))
    throw new ContactPreferenceError('forbidden')
  return { tenantId, userId }
}

/**
 * The four list defaults are a person's choice only once saved after the list-defaults migration
 * (`chosen`); before that the columns hold table defaults and read as not chosen.
 */
function present(
  row: ViewPreference & { chosen: boolean },
  ready: boolean
): ViewPreference & { choices: 'ready' | 'schema_pending' } {
  const { chosen, ...stored } = row
  const view: ViewPreference = {
    ...stored,
    column_set: Array.isArray(stored.column_set) ? stored.column_set : [],
  }
  return ready && chosen
    ? { ...view, choices: 'ready' }
    : {
        ...view,
        sort_key: null,
        group_key: null,
        page_size: null,
        rail_state: null,
        choices: ready ? 'ready' : 'schema_pending',
      }
}

export class ContactPreferenceService {
  constructor(private readonly db: Kysely<Database>) {}

  async read(
    request: FastifyRequest
  ): Promise<ViewPreference & { choices: 'ready' | 'schema_pending' }> {
    const { tenantId, userId } = actor(request)
    const ready = await preferenceChoicesReady(this.db)
    const stored = (
      ready
        ? await sql<ViewPreference & { chosen: boolean }>`select quiet_after_days, view_mode,
          column_set, list_sort_key as sort_key, list_group_key as group_key,
          list_page_size as page_size, list_rail_state as rail_state, record_version,
          list_defaults_chosen_at is not null as chosen from public.contact_view_preference
          where tenant_id = ${tenantId}::uuid and user_id = ${userId}::uuid`.execute(this.db)
        : await sql<ViewPreference & { chosen: boolean }>`select quiet_after_days, view_mode,
          column_set, sort_key, group_key, page_size, rail_state, record_version,
          false as chosen from public.contact_view_preference
          where tenant_id = ${tenantId}::uuid and user_id = ${userId}::uuid`.execute(this.db)
    ).rows[0]
    return present(stored ?? { ...DEFAULT_VIEW_PREFERENCE, chosen: false }, ready)
  }

  async update(
    request: FastifyRequest,
    input: ViewPreference
  ): Promise<ViewPreference & { choices: 'ready' | 'schema_pending' }> {
    const { tenantId, userId } = actor(request, true)
    const ready = await preferenceChoicesReady(this.db)
    const choices = [input.sort_key, input.group_key, input.page_size, input.rail_state]
    if (!ready && choices.some((value) => value !== null))
      throw new ContactPreferenceError('schema_pending')
    const columns = JSON.stringify(input.column_set)
    const returning = ready
      ? sql`returning quiet_after_days, view_mode, column_set, list_sort_key as sort_key,
          list_group_key as group_key, list_page_size as page_size,
          list_rail_state as rail_state, record_version,
          list_defaults_chosen_at is not null as chosen`
      : sql`returning quiet_after_days, view_mode, column_set, sort_key, group_key, page_size,
          rail_state, record_version, false as chosen`
    let row: (ViewPreference & { chosen: boolean }) | undefined
    if (input.record_version === 0) {
      row = (
        ready
          ? await sql<
              ViewPreference & { chosen: boolean }
            >`insert into public.contact_view_preference
            (tenant_id, user_id, quiet_after_days, view_mode, column_set, list_sort_key,
              list_group_key, list_page_size, list_rail_state, list_defaults_chosen_at)
            values (${tenantId}::uuid, ${userId}::uuid, ${input.quiet_after_days}, ${input.view_mode},
              ${columns}::jsonb, ${input.sort_key}, ${input.group_key}, ${input.page_size},
              ${input.rail_state}, now())
            on conflict (tenant_id, user_id) do nothing ${returning}`.execute(this.db)
          : // The four list defaults keep their column defaults until they can be "not chosen".
            await sql<
              ViewPreference & { chosen: boolean }
            >`insert into public.contact_view_preference
            (tenant_id, user_id, quiet_after_days, view_mode, column_set)
            values (${tenantId}::uuid, ${userId}::uuid, ${input.quiet_after_days}, ${input.view_mode},
              ${columns}::jsonb)
            on conflict (tenant_id, user_id) do nothing ${returning}`.execute(this.db)
      ).rows[0]
    } else {
      const listDefaults = ready
        ? sql`, list_sort_key = ${input.sort_key}, list_group_key = ${input.group_key},
            list_page_size = ${input.page_size}, list_rail_state = ${input.rail_state},
            list_defaults_chosen_at = now()`
        : sql``
      row = (
        await sql<ViewPreference & { chosen: boolean }>`update public.contact_view_preference set
        quiet_after_days = ${input.quiet_after_days}, view_mode = ${input.view_mode},
        column_set = ${columns}::jsonb ${listDefaults},
        record_version = record_version + 1, updated_at = now()
        where tenant_id = ${tenantId}::uuid and user_id = ${userId}::uuid
          and record_version = ${input.record_version} ${returning}`.execute(this.db)
      ).rows[0]
    }
    if (!row) throw new ContactPreferenceError('version_conflict')
    return present(row, ready)
  }

  async favourite(request: FastifyRequest, contactId: string) {
    const { tenantId, userId } = actor(request)
    const contact = (
      await sql<{ id: string }>`select id from public.contact
      where tenant_id = ${tenantId}::uuid and id = ${contactId}::uuid`.execute(this.db)
    ).rows[0]
    if (!contact) throw new ContactPreferenceError('not_found')
    return (
      (
        await sql<{
          is_favourite: boolean
          record_version: number
        }>`select is_favourite, record_version
      from public.contact_favourite where tenant_id = ${tenantId}::uuid and user_id = ${userId}::uuid
        and contact_id = ${contactId}::uuid`.execute(this.db)
      ).rows[0] ?? { is_favourite: false, record_version: 0 }
    )
  }

  async setFavourite(
    request: FastifyRequest,
    contactId: string,
    value: boolean,
    expectedVersion: number
  ) {
    const { tenantId, userId } = actor(request, true)
    const contact = (
      await sql<{ id: string }>`select id from public.contact
      where tenant_id = ${tenantId}::uuid and id = ${contactId}::uuid`.execute(this.db)
    ).rows[0]
    if (!contact) throw new ContactPreferenceError('not_found')
    if (expectedVersion === 0) {
      const inserted = (
        await sql<{
          is_favourite: boolean
          record_version: number
        }>`insert into public.contact_favourite
        (tenant_id, user_id, contact_id, is_favourite)
        values (${tenantId}::uuid, ${userId}::uuid, ${contactId}::uuid, ${value})
        on conflict (tenant_id, user_id, contact_id) do nothing
        returning is_favourite, record_version`.execute(this.db)
      ).rows[0]
      if (inserted) return inserted
    } else {
      const updated = (
        await sql<{ is_favourite: boolean; record_version: number }>`update public.contact_favourite
        set is_favourite = ${value}, record_version = record_version + 1, updated_at = now()
        where tenant_id = ${tenantId}::uuid and user_id = ${userId}::uuid
          and contact_id = ${contactId}::uuid and record_version = ${expectedVersion}
        returning is_favourite, record_version`.execute(this.db)
      ).rows[0]
      if (updated) return updated
    }
    throw new ContactPreferenceError('version_conflict')
  }

  async companyFavourite(request: FastifyRequest, companyId: string) {
    const { tenantId, userId } = actor(request)
    const company = await this.db
      .selectFrom('company')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', companyId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!company) throw new ContactPreferenceError('not_found')

    return (
      (
        await sql<{ is_favourite: boolean; record_version: number }>`select is_favourite, record_version
          from public.company_favourite
          where tenant_id = ${tenantId}::uuid and user_id = ${userId}::uuid
            and company_id = ${companyId}::uuid`.execute(this.db)
      ).rows[0] ?? { is_favourite: false, record_version: 0 }
    )
  }

  async setCompanyFavourite(
    request: FastifyRequest,
    companyId: string,
    value: boolean,
    expectedVersion: number
  ) {
    const { tenantId, userId } = actor(request, true)
    const company = await this.db
      .selectFrom('company')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', companyId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!company) throw new ContactPreferenceError('not_found')

    if (expectedVersion === 0) {
      const inserted = (
        await sql<{ is_favourite: boolean; record_version: number }>`insert into public.company_favourite
          (tenant_id, user_id, company_id, is_favourite)
          values (${tenantId}::uuid, ${userId}::uuid, ${companyId}::uuid, ${value})
          on conflict (tenant_id, user_id, company_id) do nothing
          returning is_favourite, record_version`.execute(this.db)
      ).rows[0]
      if (inserted) return inserted
    } else {
      const updated = (
        await sql<{ is_favourite: boolean; record_version: number }>`update public.company_favourite
          set is_favourite = ${value}, record_version = record_version + 1, updated_at = now()
          where tenant_id = ${tenantId}::uuid and user_id = ${userId}::uuid
            and company_id = ${companyId}::uuid and record_version = ${expectedVersion}
          returning is_favourite, record_version`.execute(this.db)
      ).rows[0]
      if (updated) return updated
    }
    throw new ContactPreferenceError('version_conflict')
  }
}
