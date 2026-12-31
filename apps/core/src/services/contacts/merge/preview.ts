import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { referenceInventory } from './reference-inventory'
import { ContactMergeError, digest, orderedGroup, signPreview } from './types'

export const FIELD_PATHS = [
  'first_name',
  'last_name',
  'title_before',
  'title_after',
  'nickname',
  'linkedin_url',
  'preferred_language',
  'formality',
  'gender',
  'notes',
  'contacts.email',
  'contacts.phone',
  'contacts.role',
  'contacts.organization',
] as const
export type FieldPath = (typeof FIELD_PATHS)[number]

export interface MergeContact {
  id: string
  tenant_id: string
  first_name: string
  last_name: string
  title_before: string | null
  title_after: string | null
  nickname: string | null
  linkedin_url: string | null
  preferred_language: string | null
  formality: string | null
  gender: string | null
  notes: string | null
  contacts: Record<string, unknown> | null
  tags: Record<string, unknown> | null
  metadata: Record<string, unknown> | null
  record_version: number
}

interface ChannelRow {
  id: string
  contact_id: string
  type: string
  value_raw: string
  is_primary: boolean
  verified: boolean | null
  ambiguous: boolean
}
interface SourceRow {
  id: string
  contact_id: string
  external_contact_id: string | null
  uconnector_record_id: string | null
  source_provider: string
  source_object_id: string
}
interface LabelRow {
  contact_id: string
  label_id: string
}
interface FavouriteRow {
  contact_id: string
  user_id: string
  is_favourite: boolean
}
interface RelationRow {
  id: string
  contact_id: string
  related_contact_id: string
  type: string
}
interface ConfirmedRow {
  contact_id: string
  field_path: string
  value_raw: unknown
  source_ref: string
}

export interface MergePlan {
  target_contact: MergeContact
  source_contacts: MergeContact[]
  versions: Record<string, number>
  field_conflicts: Array<{
    field: FieldPath
    values: Array<{ contact_id: string; value: unknown }>
  }>
  channels: ChannelRow[]
  sources: SourceRow[]
  labels: LabelRow[]
  favourites: FavouriteRow[]
  relationships: RelationRow[]
  confirmed_values: ConfirmedRow[]
  reference_impact: Awaited<ReturnType<typeof referenceInventory>>
  /** Every row the merge would relink, counted once here instead of in each reader (C070). */
  reference_total: { value: number; relation: 'exact' }
  derived_impact: { knowledge_refresh: string[]; list_and_facet_invalidation: boolean }
  digest: string
}

export function fieldValue(person: MergeContact, field: FieldPath): unknown {
  if (field.startsWith('contacts.')) return person.contacts?.[field.slice(9)] ?? null
  return person[field as Exclude<FieldPath, `contacts.${string}`>] ?? null
}

function present(value: unknown): boolean {
  return value !== null && value !== undefined && value !== '' && value !== 'unknown'
}

export function conflictsFor(rows: readonly MergeContact[]): MergePlan['field_conflicts'] {
  return FIELD_PATHS.flatMap((field) => {
    const values = rows
      .map((person) => ({ contact_id: person.id, value: fieldValue(person, field) }))
      .filter((entry) => present(entry.value))
    return new Set(values.map((entry) => JSON.stringify(entry.value))).size > 1
      ? [{ field, values }]
      : []
  })
}

export async function buildMergePlan(
  db: Kysely<Database>,
  tenantId: string,
  targetId: string,
  sourceIds: readonly string[]
): Promise<MergePlan> {
  const ids = orderedGroup(targetId, sourceIds)
  const rows = (
    await sql<MergeContact>`
    select id, tenant_id, first_name, last_name, title_before, title_after, nickname,
      linkedin_url, preferred_language, formality, gender, notes, contacts, tags, metadata,
      record_version
    from public.contact where tenant_id = ${tenantId}::uuid
      and id in (${sql.join(ids.map((id) => sql`${id}::uuid`))})
    order by id
  `.execute(db)
  ).rows
  if (rows.length !== ids.length) throw new ContactMergeError('not_found')
  if (rows.some((row) => row.metadata?.merged_into_contact_id))
    throw new ContactMergeError('conflict')
  // Only active contacts merge: a trashed one is restored first, a merged-away one already
  // resolves through its redirect.
  const lifecycle = (
    await sql<{ id: string; trashed: boolean; merged: boolean }>`
    select p.id, p.deleted_at is not null as trashed,
      exists (select 1 from public.contact_merge_redirect r
        where r.tenant_id = p.tenant_id and r.source_id = p.id) as merged
    from public.contact p where p.tenant_id = ${tenantId}::uuid
      and p.id in (${sql.join(ids.map((id) => sql`${id}::uuid`))})
  `.execute(db)
  ).rows
  if (lifecycle.some((row) => row.trashed)) throw new ContactMergeError('in_trash')
  if (lifecycle.some((row) => row.merged)) throw new ContactMergeError('conflict')
  const target = rows.find((row) => row.id === targetId)!
  const sources = rows.filter((row) => row.id !== targetId)
  const [channels, sourceLinks, labels, favourites, relations, confirmed, impacts] =
    await Promise.all([
      sql<ChannelRow>`select id, person_id as contact_id, type, value_raw, is_primary, verified, ambiguous
      from public.contact_channel_link where tenant_id = ${tenantId}::uuid
        and person_id in (${sql.join(ids.map((id) => sql`${id}::uuid`))}) and valid_to is null
      order by person_id, type, id`.execute(db),
      sql<SourceRow>`select id, person_id as contact_id, external_contact_id,
        uconnector_record_id, source_provider, source_object_id
      from public.contact_source_link where tenant_id = ${tenantId}::uuid
        and person_id in (${sql.join(ids.map((id) => sql`${id}::uuid`))})
        and unlinked_at is null
      order by person_id, id`.execute(db),
      sql<LabelRow>`select contact_id, label_id from public.contact_label_membership
      where tenant_id = ${tenantId}::uuid
        and contact_id in (${sql.join(ids.map((id) => sql`${id}::uuid`))})
      order by contact_id, label_id`.execute(db),
      sql<FavouriteRow>`select contact_id, user_id, is_favourite from public.contact_favourite
      where tenant_id = ${tenantId}::uuid
        and contact_id in (${sql.join(ids.map((id) => sql`${id}::uuid`))})
      order by contact_id, user_id`.execute(db),
      sql<RelationRow>`select r.id, r.contact_id, r.related_contact_id, r.type
      from public.contact_relation r
      join public.contact a on a.id = r.contact_id and a.tenant_id = ${tenantId}::uuid
      join public.contact b on b.id = r.related_contact_id and b.tenant_id = ${tenantId}::uuid
      where r.tenant_id = ${tenantId}::uuid and
        (r.contact_id in (${sql.join(ids.map((id) => sql`${id}::uuid`))}) or
         r.related_contact_id in (${sql.join(ids.map((id) => sql`${id}::uuid`))}))
      order by r.id`.execute(db),
      sql<ConfirmedRow>`select person_id as contact_id, field_path, value_raw, source_ref
      from public.contact_field_observation where tenant_id = ${tenantId}::uuid
        and person_id in (${sql.join(ids.map((id) => sql`${id}::uuid`))})
        and confirmation = 'confirmed' order by person_id, field_path, id`.execute(db),
      referenceInventory(db, tenantId, sourceIds),
    ])
  const withoutDigest = {
    target_contact: target,
    source_contacts: sources,
    versions: Object.fromEntries(rows.map((row) => [row.id, row.record_version])),
    field_conflicts: conflictsFor(rows),
    channels: channels.rows,
    sources: sourceLinks.rows,
    labels: labels.rows,
    favourites: favourites.rows,
    relationships: relations.rows,
    confirmed_values: confirmed.rows,
    reference_impact: impacts,
    derived_impact: { knowledge_refresh: ids, list_and_facet_invalidation: true },
  }
  // The rows a merge would relink, as one number. It sits outside the digest on purpose: the
  // digest identifies what the user reviewed, and a derived total must not change it -- a preview
  // opened a minute earlier would otherwise fail to confirm. The page states this instead of
  // adding the array up itself (C070).
  const referenceTotal = impacts.reduce((sum, impact) => sum + Number(impact.count), 0)
  return {
    ...withoutDigest,
    digest: digest(withoutDigest),
    reference_total: { value: referenceTotal, relation: 'exact' as const },
  }
}

export async function previewMerge(
  db: Kysely<Database>,
  tenantId: string,
  userId: string,
  targetId: string,
  sourceIds: readonly string[]
) {
  const plan = await buildMergePlan(db, tenantId, targetId, sourceIds)
  const preview_token = signPreview({
    v: 1,
    tenantId,
    userId,
    targetId,
    sourceIds: [...sourceIds].sort(),
    versions: plan.versions,
    digest: plan.digest,
    expiresAt: Date.now() + 10 * 60_000,
  })
  return { ...plan, preview_token, expires_at: new Date(Date.now() + 10 * 60_000).toISOString() }
}
