import {
  TENANT_CONTEXT_PREDICATE,
  expectedTenantCheckDefinition,
  quoteIdentifier,
} from '../../../../../scripts/db-v1/plugin-installation-storage-template.mjs'

/**
 * PLAT-101 S3 hardening: the tenant binding the provisioner injects after every plugin migration
 * (decision D-C, W1-A contract). A plugin declares tables; it never chooses its tenant, its RLS
 * posture or who may read its rows. After the migration's own statements ran, and still inside
 * the same transaction as the installation's owner role (`plugin_o_<suffix>`), every relation of
 * the installation schema is brought into the one reviewed shape:
 *
 *   - every table must already carry `tenant_id uuid NOT NULL` (the plugin's half of the contract;
 *     a table without it is refused, never patched, because the provisioner cannot know what the
 *     column should hold for existing rows);
 *   - `CHECK (tenant_id = '<installation tenant>'::uuid)` is added (constraint
 *     `sara_tenant_binding`) unless an identical CHECK is already present;
 *   - ROW LEVEL SECURITY is enabled AND forced, so even the owner role cannot read across tenants
 *     by omission;
 *   - one permissive policy `sara_tenant_isolation` FOR ALL TO the runtime role `plugin_r_<suffix>`
 *     whose USING and WITH CHECK are exactly the inline tenant-context predicate;
 *   - the runtime role gets SELECT, INSERT, UPDATE, DELETE on each table and USAGE on each
 *     sequence, nothing else.
 *
 * Views, materialized views, partitioned or foreign tables and composite types are refused here
 * by relation kind. Anything this step does not normalize (extra policies, extra grants, other
 * object kinds, external references) is left for the catalog postflight to reject, which runs
 * after this step in the same transaction.
 *
 * Every step is idempotent, so an upgrade re-verifies the tables earlier migrations created.
 */

export const TENANT_BINDING_CONSTRAINT = 'sara_tenant_binding'
export const TENANT_ISOLATION_POLICY = 'sara_tenant_isolation'

export type HardeningErrorCode =
  | 'relation_kind_refused'
  | 'relation_name_unsupported'
  | 'tenant_column_missing'
  | 'tenant_binding_name_occupied'

export class InstallationHardeningError extends Error {
  readonly name = 'InstallationHardeningError'

  constructor(
    readonly code: HardeningErrorCode,
    message: string
  ) {
    super(message)
  }
}

/** Runs one statement in the installer's open transaction and returns its rows. */
export type SqlExecutor = <Row = Record<string, unknown>>(
  text: string,
  values?: readonly unknown[]
) => Promise<readonly Row[]>

interface RelationFacts {
  readonly name: string
  readonly kind: string
  readonly row_security: boolean
  readonly force_row_security: boolean
  readonly tenant_type: string | null
  readonly tenant_not_null: boolean | null
  readonly has_tenant_check: boolean
  readonly binding_name_taken: boolean
  readonly has_isolation_policy: boolean
}

const RELATION_FACTS_SQL = `
  SELECT relation.relname::text AS name,
         relation.relkind::text AS kind,
         relation.relrowsecurity AS row_security,
         relation.relforcerowsecurity AS force_row_security,
         pg_catalog.format_type(tenant.atttypid, tenant.atttypmod) AS tenant_type,
         tenant.attnotnull AS tenant_not_null,
         EXISTS (
           SELECT 1 FROM pg_catalog.pg_constraint AS constraint_record
           WHERE constraint_record.conrelid = relation.oid
             AND constraint_record.contype = 'c'
             AND pg_catalog.pg_get_constraintdef(constraint_record.oid) = $2
         ) AS has_tenant_check,
         EXISTS (
           SELECT 1 FROM pg_catalog.pg_constraint AS constraint_record
           WHERE constraint_record.conrelid = relation.oid
             AND constraint_record.conname = $3
         ) AS binding_name_taken,
         EXISTS (
           SELECT 1 FROM pg_catalog.pg_policy AS policy
           WHERE policy.polrelid = relation.oid AND policy.polname = $4
         ) AS has_isolation_policy
  FROM pg_catalog.pg_class AS relation
  LEFT JOIN pg_catalog.pg_attribute AS tenant
    ON tenant.attrelid = relation.oid
   AND tenant.attname = 'tenant_id'
   AND tenant.attnum > 0
   AND NOT tenant.attisdropped
  WHERE relation.relnamespace = pg_catalog.to_regnamespace($1)
  ORDER BY relation.relname
`

const quoteRelation = (schemaName: string, relationName: string): string => {
  try {
    return `${quoteIdentifier(schemaName)}.${quoteIdentifier(relationName)}`
  } catch {
    throw new InstallationHardeningError(
      'relation_name_unsupported',
      `relation name ${JSON.stringify(relationName)} is not a lowercase SQL identifier`
    )
  }
}

export interface HardeningTarget {
  readonly schemaName: string
  readonly runtimeRoleName: string
  readonly tenantId: string
}

export interface HardeningSummary {
  readonly tables: readonly string[]
  readonly sequences: readonly string[]
}

/** Bring every relation of one installation schema into the reviewed tenant-bound shape. */
export const hardenInstallationSchema = async (
  execute: SqlExecutor,
  target: HardeningTarget
): Promise<HardeningSummary> => {
  const tenantCheck = expectedTenantCheckDefinition(target.tenantId)
  const runtime = quoteIdentifier(target.runtimeRoleName)
  const relations = await execute<RelationFacts>(RELATION_FACTS_SQL, [
    target.schemaName,
    tenantCheck,
    TENANT_BINDING_CONSTRAINT,
    TENANT_ISOLATION_POLICY,
  ])
  const tables: string[] = []
  const sequences: string[] = []
  for (const relation of relations) {
    if (relation.kind === 'i') continue
    const qualified = quoteRelation(target.schemaName, relation.name)
    if (relation.kind === 'S') {
      await execute(`GRANT USAGE ON SEQUENCE ${qualified} TO ${runtime}`)
      sequences.push(relation.name)
      continue
    }
    if (relation.kind !== 'r') {
      throw new InstallationHardeningError(
        'relation_kind_refused',
        `relation ${relation.name} has kind ${JSON.stringify(relation.kind)}; plugin storage accepts tables, indexes and sequences only`
      )
    }
    if (relation.tenant_type !== 'uuid' || relation.tenant_not_null !== true) {
      throw new InstallationHardeningError(
        'tenant_column_missing',
        `table ${relation.name} must declare tenant_id uuid NOT NULL`
      )
    }
    if (!relation.has_tenant_check) {
      if (relation.binding_name_taken) {
        throw new InstallationHardeningError(
          'tenant_binding_name_occupied',
          `table ${relation.name} already has a constraint named ${TENANT_BINDING_CONSTRAINT} that is not the tenant binding`
        )
      }
      await execute(
        `ALTER TABLE ${qualified} ADD CONSTRAINT ${quoteIdentifier(TENANT_BINDING_CONSTRAINT)} ` +
          `${tenantCheck}`
      )
    }
    if (!relation.row_security) await execute(`ALTER TABLE ${qualified} ENABLE ROW LEVEL SECURITY`)
    if (!relation.force_row_security) {
      await execute(`ALTER TABLE ${qualified} FORCE ROW LEVEL SECURITY`)
    }
    if (!relation.has_isolation_policy) {
      await execute(
        `CREATE POLICY ${quoteIdentifier(TENANT_ISOLATION_POLICY)} ON ${qualified} ` +
          `AS PERMISSIVE FOR ALL TO ${runtime} ` +
          `USING (${TENANT_CONTEXT_PREDICATE}) WITH CHECK (${TENANT_CONTEXT_PREDICATE})`
      )
    }
    await execute(`GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE ${qualified} TO ${runtime}`)
    tables.push(relation.name)
  }
  return { tables, sequences }
}
