import { sql, type Kysely } from 'kysely'
import type { Database } from '../../../config/database'

export interface ReferenceImpact {
  table: string
  column: string
  count: number
  handling: 'relink' | 'preserve_historical_source'
  coverage_reason?: 'tenant_validated_source_ids_rls_only'
}

/**
 * The physical contact table's OID, whichever of its two names it carries: before
 * V20261005010100 the table is `public.person` and `public.contact` a view over it; after it the
 * table is `public.contact` and the legacy name is the compatibility view. A `::regclass` cast of
 * one fixed name would resolve to the view on one side of that migration, and a view has no
 * foreign keys pointing at it, so every catalog question about references must ask this instead.
 */
export const physicalContactTableOid = sql<number>`(select relation.oid
  from pg_catalog.pg_class relation
  where relation.relnamespace = 'public'::regnamespace and relation.relkind = 'r'
    and relation.relname in ('contact', 'person'))`

/**
 * The `table.column` references a confirmed merge carries to the target (`transferLinks` in
 * `./service`). Every other reference to a source stays with the historical source row.
 */
export const MERGE_RELINKED_REFERENCES: ReadonlySet<string> = new Set([
  'contact_channel_link.person_id',
  'contact_source_link.person_id',
  'contact_label_membership.contact_id',
  'contact_favourite.contact_id',
  'contact_postal_address.person_id',
  'person_relation.person_id',
  'person_relation.related_person_id',
  'person_company.person_id',
  'person_hats.person_id',
  'person_project.person_id',
  // The same four satellites under their canonical names, from V20261005010000 on.
  'contact_relation.contact_id',
  'contact_relation.related_contact_id',
  'contact_company.contact_id',
  'contact_hats.contact_id',
  'contact_project.contact_id',
  'initiative_stakeholder.person_id',
  'email_contact_link.contact_id',
  'hat_links.entity_id',
  'task.person_id',
  'thread_participant.contact_id',
])

const handlingFor = (table: string, column: string): ReferenceImpact['handling'] =>
  MERGE_RELINKED_REFERENCES.has(`${table}.${column}`) ? 'relink' : 'preserve_historical_source'

interface RefColumn {
  table_name: string
  column_name: string
  has_tenant_id: boolean
  parent_table: string | null
  parent_column: string | null
  parent_key: string | null
}

/** Includes newly introduced FKs without silently deleting rows owned by another domain. */
export async function referenceInventory(
  db: Kysely<Database>,
  tenantId: string,
  sourceIds: readonly string[]
): Promise<ReferenceImpact[]> {
  const columns = (
    await sql<RefColumn>`
    select c.relname as table_name, a.attname as column_name,
      exists (select 1 from pg_attribute tenant_col
        where tenant_col.attrelid = c.oid and tenant_col.attname = 'tenant_id'
          and tenant_col.attnum > 0 and not tenant_col.attisdropped) as has_tenant_id,
      owner.relname as parent_table, owner_key.attname as parent_column,
      parent_key.attname as parent_key
    from pg_constraint fk
    join pg_class c on c.oid = fk.conrelid
    join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid and a.attnum = fk.conkey[1]
    left join lateral (
      select parent.oid, parent.relname, parent_fk.conkey[1] as child_key,
        parent_fk.confkey[1] as owner_key
      from pg_constraint parent_fk
      join pg_class parent on parent.oid = parent_fk.confrelid
      join pg_namespace parent_ns on parent_ns.oid = parent.relnamespace
      where parent_fk.contype = 'f' and parent_fk.conrelid = c.oid
        and parent_fk.confrelid <> ${physicalContactTableOid}
        and array_length(parent_fk.conkey, 1) = 1
        and parent_ns.nspname = 'public'
        and exists (select 1 from pg_attribute tenant_col
          where tenant_col.attrelid = parent.oid and tenant_col.attname = 'tenant_id'
            and tenant_col.attnum > 0 and not tenant_col.attisdropped)
      order by case when c.relname like parent.relname || '_%' then 0 else 1 end,
        parent.relname
      limit 1
    ) owner on true
    left join pg_attribute owner_key on owner_key.attrelid = owner.oid
      and owner_key.attnum = owner.owner_key
    left join pg_attribute parent_key on parent_key.attrelid = c.oid
      and parent_key.attnum = owner.child_key
    where fk.contype = 'f' and fk.confrelid = ${physicalContactTableOid}
      and array_length(fk.conkey, 1) = 1 and n.nspname = 'public'
    order by c.relname, a.attname
  `.execute(db)
  ).rows
  const result: ReferenceImpact[] = []
  for (const ref of columns) {
    const scope = ref.has_tenant_id
      ? sql`and child.tenant_id = ${tenantId}::uuid`
      : ref.parent_table && ref.parent_column && ref.parent_key
        ? sql`and exists (select 1 from ${sql.id('public', ref.parent_table)} owner
            where owner.${sql.id(ref.parent_column)} = child.${sql.id(ref.parent_key)}
              and owner.tenant_id = ${tenantId}::uuid)`
        : sql``
    const count = (
      await sql<{ count: string }>`
      select count(*)::text as count from ${sql.id('public', ref.table_name)} child
      where child.${sql.id(ref.column_name)} in (${sql.join(sourceIds.map((id) => sql`${id}::uuid`))})
        ${scope}
    `.execute(db)
    ).rows[0]
    result.push({
      table: ref.table_name,
      column: ref.column_name,
      count: Number(count?.count ?? 0),
      handling: handlingFor(ref.table_name, ref.column_name),
      ...(!ref.has_tenant_id && !(ref.parent_table && ref.parent_column && ref.parent_key)
        ? { coverage_reason: 'tenant_validated_source_ids_rls_only' as const }
        : {}),
    })
  }
  // These are polymorphic references and therefore absent from pg_constraint.
  for (const [table, column, typeColumn] of [
    ['entity_association', 'crm_entity_id', 'crm_entity_type'],
    ['hat_links', 'entity_id', 'entity_type'],
  ] as const) {
    const count = (
      await sql<{ count: string }>`
      select count(*)::text as count from ${sql.id('public', table)}
      where tenant_id = ${tenantId}::uuid and ${sql.id(typeColumn)} in ('person', 'contact')
        and ${sql.id(column)} in (${sql.join(sourceIds.map((id) => sql`${id}::uuid`))})
    `.execute(db)
    ).rows[0]
    result.push({
      table,
      column,
      count: Number(count?.count ?? 0),
      handling: handlingFor(table, column),
    })
  }
  return result
}
