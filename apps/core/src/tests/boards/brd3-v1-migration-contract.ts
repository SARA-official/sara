/**
 * The static half of the BRD3 gate evidence, retargeted at the three Schema V1 migrations that
 * actually landed on `dev` (`V20260921190000__brd3_01_entity_registry_v1.sql` and its two
 * siblings), not the archived `database/forward/` chain this suite originally shipped against.
 *
 * `docs/plans/boards/B03-entity-and-field-system.md` splits BRD3's gate evidence in two: a
 * committed static/runtime contract suite, and an isolated PostgreSQL rehearsal. This module is
 * the first half — it asserts that the migration text *says what the frozen contract says*,
 * statically, without executing a single statement.
 *
 * Every assertion here is a named check that throws a `Brd3ContractViolation`. That shape is
 * deliberate and is the point of the file: `brd3-v1-migration-contract.spec.ts` runs every
 * check against the committed migrations and expects silence, and
 * `brd3-v1-migration-detector.spec.ts` runs the same checks against deliberately broken
 * variants of the same text and expects each named check to speak. A suite that can only pass has
 * not been shown to be able to fail.
 *
 * What is deliberately NOT here, and why: the archived-chain version of this suite also asserted
 * two things that had no Schema V1 counterpart when this was ported (2026-09-22) — that the
 * migrations were unregistered in `database/forward/manifest.json`, and that
 * `scripts/db-forward-shared/reviewed-migrations.mjs` declared a matching `atomicOwnerTransition`
 * entry. Schema V1's `database/migrations/` has no manifest file (Flyway's own history table is
 * the manifest) and the three landed migrations verify ownership inline, via their own preflight
 * `DO` blocks, rather than through that external JS registry — dev's `reviewed-migrations.mjs` has
 * no entry for either V1 migration under any name. Both checks were dropped rather than forced.
 *
 * Also dropped: every "reversible.*" check, which read the archived chain's separate rollback SQL
 * file for each migration (`database/forward/rollbacks/*.sql`). Schema V1 migrations are
 * Flyway-applied and forward-only; there is no rollback file to read. What a rehearsal database
 * proves about applying and reversing these migrations belongs to a live-PostgreSQL rehearsal this
 * port does not attempt — see the PR description for exactly what that leaves unproven.
 *
 * One more check was dropped during review, not during the port itself, because it was wrong
 * rather than merely archived-chain-specific:
 * `noforce.every-exemption-is-taken-under-a-retained-lock` demanded a `LOCK TABLE ... IN SHARE
 * MODE` (or a prior `ADD CONSTRAINT`) before any `NO FORCE ROW LEVEL SECURITY` exemption. Measured
 * against the committed `V20260921190000__brd3_01_entity_registry_v1.sql`: `ALTER TABLE ... NO
 * FORCE ROW LEVEL SECURITY` itself takes `ACCESS EXCLUSIVE` on the target and holds it to commit,
 * which is strictly stronger than the `SHARE` lock this check went looking for — there is no
 * window for a concurrent session to observe. The real, already-holding invariant —
 * every `NO FORCE` exemption gets a matching `FORCE` before the file ends — is what
 * `noforce.every-exemption-on-a-surviving-table-is-restored` (below) already asserts, and it holds
 * on the committed text without qualification.
 *
 * Frozen contract: `docs/plans/boards/BRD3-entity-and-field-contract.md`.
 */

import { existsSync, readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import {
  BOARD_ENTITY_FIELD_STORAGE_V1,
  BOARD_ENTITY_FIELD_TYPES_V1,
  BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1,
  BOARD_UNIQUE_CAPABLE_FIELD_TYPES_V1,
} from '@sara/contracts'

import { BOARD_NATIVE_ENTITY_ADAPTERS_V1 } from '../../services/BoardNativeEntityAdapters'

import {
  analyzeSqlFile,
  bareRelationName,
  normalizeWhitespace,
  parseForeignKeyDefinition,
  parseLiteralSet,
  splitTopLevelKeyword,
  type AnalyzedSqlFile,
  type ParsedForeignKey,
  type ParsedTable,
} from './brd3-v1-migration-sql'

export class Brd3ContractViolation extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'Brd3ContractViolation'
  }
}

function violate(message: string): never {
  throw new Brd3ContractViolation(message)
}

function demand(condition: unknown, message: string): asserts condition {
  if (!condition) {
    violate(message)
  }
}

/** The three landed Schema V1 migrations, in apply order (Flyway version order). */
export const BRD3_MIGRATION_IDS = [
  'V20260921190000__brd3_01_entity_registry_v1',
  'V20260921190100__brd3_02_typed_fields_and_values_v1',
  'V20260921190200__brd3_03_relation_field_graph_v1',
] as const

export type Brd3MigrationId = (typeof BRD3_MIGRATION_IDS)[number]
/**
 * Kept as a `forward:`-prefixed template literal, rather than a bare migration id, so every
 * `sources.files['forward:<id>']` lookup below reads the same after the port as before it. There
 * is no `rollback:` counterpart any more — see the file header.
 */
export type Brd3FileId = `forward:${Brd3MigrationId}`

export const BRD3_FORWARD_FILE_IDS: readonly Brd3FileId[] = BRD3_MIGRATION_IDS.map(
  (id) => `forward:${id}` as Brd3FileId
)

/** The eight tables the frozen contract names as Board-editable, tenant-owned schema. */
export const BRD3_CONTRACT_TABLES = [
  'entity_type_definition',
  'custom_entity_record',
  'entity_field_definition',
  'entity_field_option',
  'entity_field_value',
  'entity_field_value_option',
  'board_membership_field_value',
  'board_membership_field_value_option',
] as const

/** Relations BRD3 extends but does not own; their presence is a preflight obligation. */
const EXTERNAL_RELATIONS = [
  'public.tenant',
  'public.task_board',
  'public.board_membership',
  'public.object_ref',
  'public.object_relationship',
  'public.relationship_type_definition',
] as const

/** The pre-BRD3 uniqueness rule on the relation graph; the one existing constraint BRD3 replaces. */
const LEGACY_GRAPH_UNIQUE_COLUMNS = [
  'relationship_type',
  'source_object_ref_id',
  'target_object_ref_id',
  'tenant_id',
]

export interface Brd3MigrationSources {
  readonly files: Readonly<Record<Brd3FileId, AnalyzedSqlFile>>
}

export function repositoryRoot(): string {
  let candidate = process.cwd()
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(join(candidate, 'database', 'migrations'))) {
      return candidate
    }
    candidate = dirname(candidate)
  }
  throw new Error('cannot locate the repository root from the test working directory')
}

export function brd3MigrationFilePath(fileId: Brd3FileId): string {
  const [, id] = fileId.split(':') as ['forward', Brd3MigrationId]
  // Folded into the 2026-10-05 Schema V1 baseline; the BRD3 files are read from the archive.
  return resolve(
    repositoryRoot(),
    'database/archive/schema-v1-folded-2026-10-05/migrations',
    `${id}.sql`
  )
}

export function readBrd3MigrationTexts(): Record<Brd3FileId, string> {
  const texts: Partial<Record<Brd3FileId, string>> = {}
  for (const fileId of BRD3_FORWARD_FILE_IDS) {
    texts[fileId] = readFileSync(brd3MigrationFilePath(fileId), 'utf8')
  }
  return texts as Record<Brd3FileId, string>
}

export function buildBrd3MigrationSources(texts: Record<Brd3FileId, string>): Brd3MigrationSources {
  const files: Partial<Record<Brd3FileId, AnalyzedSqlFile>> = {}
  for (const [fileId, text] of Object.entries(texts) as [Brd3FileId, string][]) {
    files[fileId] = analyzeSqlFile(fileId, text)
  }
  return { files: files as Record<Brd3FileId, AnalyzedSqlFile> }
}

export function loadBrd3MigrationSources(): Brd3MigrationSources {
  return buildBrd3MigrationSources(readBrd3MigrationTexts())
}

export interface Brd3ContractCheck {
  readonly id: string
  readonly title: string
  run(sources: Brd3MigrationSources): void
}

function forwardFiles(sources: Brd3MigrationSources): AnalyzedSqlFile[] {
  return BRD3_FORWARD_FILE_IDS.map((fileId) => sources.files[fileId])
}

function persistentTables(file: AnalyzedSqlFile): ParsedTable[] {
  return file.tables.filter((table) => !table.temporary)
}

function createdTableNames(sources: Brd3MigrationSources): string[] {
  return forwardFiles(sources).flatMap((file) =>
    persistentTables(file).map((table) => bareRelationName(table.name))
  )
}

function allForeignKeys(file: AnalyzedSqlFile): ParsedForeignKey[] {
  const fromTables = persistentTables(file).flatMap((table) => table.foreignKeys)
  const fromAlters = file.addedConstraints
    .map((constraint) =>
      parseForeignKeyDefinition(constraint.table, constraint.name, constraint.definition)
    )
    .filter((key): key is ParsedForeignKey => key !== null)
  return [...fromTables, ...fromAlters]
}

function sortedColumns(columns: readonly string[]): string {
  return [...columns].sort().join(',')
}

const CHECKS: Brd3ContractCheck[] = []

function check(id: string, title: string, run: (sources: Brd3MigrationSources) => void): void {
  CHECKS.push({ id, title, run })
}

// ---------------------------------------------------------------------------------------------
// Additive. "It creates tables and columns and seeds rows." The only existing constraint touched
// is the object_relationship unique tuple, and that replacement preserves the pre-existing
// population's semantics exactly.
// ---------------------------------------------------------------------------------------------

check(
  'additive.no-destructive-statement-outside-the-rollbacks',
  'no forward migration drops, truncates or deletes anything beyond the idempotence guards',
  (sources) => {
    for (const file of forwardFiles(sources)) {
      for (const drop of file.drops) {
        if (drop.kind === 'trigger' || drop.kind === 'policy') {
          demand(
            drop.ifExists,
            `${file.id}: DROP ${drop.kind.toUpperCase()} ${drop.target} is not IF EXISTS, so it is a destructive statement rather than an idempotence guard`
          )
          continue
        }
        if (drop.kind === 'constraint' && drop.target === '%i') {
          continue
        }
        violate(
          `${file.id}: forward migration performs a destructive DROP ${drop.kind.toUpperCase()} on ${drop.target}; only the sanctioned object_relationship unique replacement may drop anything`
        )
      }
      for (const pattern of [
        /\bTRUNCATE\b/i,
        /\bDELETE\s+FROM\b/i,
        /\bALTER\s+COLUMN\b/i,
        /\bSET\s+NOT\s+NULL\b/i,
        /\bDROP\s+DEFAULT\b/i,
        /\bDROP\s+SCHEMA\b/i,
      ]) {
        demand(
          !pattern.test(file.ddl),
          `${file.id}: forward migration contains a destructive statement matching ${String(pattern)}; a forward BRD3 migration is additive`
        )
      }
    }
  }
)

check(
  'additive.every-added-column-is-nullable',
  'a column added to an existing table is nullable, so no existing row becomes invalid',
  (sources) => {
    for (const file of forwardFiles(sources)) {
      for (const column of file.addedColumns) {
        demand(
          !/\bNOT\s+NULL\b/i.test(column.definition),
          `${file.id}: ${column.table}.${column.column} is added NOT NULL; every pre-existing row would become invalid`
        )
      }
    }
  }
)

check(
  'additive.only-the-graph-unique-tuple-is-replaced',
  'the single replaced constraint is found by column set, and its replacement is created first',
  (sources) => {
    const graph = sources.files[`forward:${BRD3_MIGRATION_IDS[2]}`]
    const dynamicDrops = graph.drops.filter((drop) => drop.kind === 'constraint')
    demand(
      dynamicDrops.length === 1,
      `slice 3 drops ${dynamicDrops.length} constraints; exactly one, the pre-BRD3 unique tuple, is sanctioned`
    )
    demand(
      dynamicDrops[0].target === '%i',
      'slice 3 drops the pre-BRD3 unique tuple by literal name; PostgreSQL generated and truncated that name, so it must be found by column set'
    )
    const guard = graph.doBlocks.find((block) => block.body.includes('DROP CONSTRAINT %I'))
    demand(guard !== undefined, 'slice 3 has no DO block performing the sanctioned constraint drop')
    for (const column of LEGACY_GRAPH_UNIQUE_COLUMNS) {
      demand(
        guard.body.includes(`'${column}'`),
        `slice 3 selects the constraint to drop without naming ${column}; the column set is what identifies it`
      )
    }
    demand(
      /attname/i.test(guard.body) && /conkey/i.test(guard.body),
      'slice 3 does not resolve the constraint to drop through pg_attribute/conkey, so it is matching on something other than its column set'
    )
    const replacementOffsets = graph.indexes
      .filter((index) => index.name.startsWith('object_relationship_tenant_pair_type'))
      .map((index) => index.offset)
    demand(
      replacementOffsets.length === 2,
      `slice 3 creates ${replacementOffsets.length} partial unique replacements; the contract names two`
    )
    const dropOffset = dynamicDrops[0].offset
    for (const offset of replacementOffsets) {
      demand(
        offset < dropOffset,
        'slice 3 drops the pre-BRD3 unique tuple before its replacements exist, leaving the pre-existing population unprotected inside the transaction'
      )
    }
  }
)

// ---------------------------------------------------------------------------------------------
// Idempotent. "A double apply changes nothing and fails nothing."
// ---------------------------------------------------------------------------------------------

check(
  'idempotent.create-table-if-not-exists',
  'every persistent table is created IF NOT EXISTS and every temp table is ON COMMIT DROP',
  (sources) => {
    for (const file of forwardFiles(sources)) {
      for (const table of file.tables) {
        if (table.temporary) {
          continue
        }
        demand(
          table.ifNotExists,
          `${file.id}: CREATE TABLE ${table.name} is not IF NOT EXISTS, so a second apply fails`
        )
      }
      const temporary = file.tables.filter((table) => table.temporary).length
      const onCommitDrop = (file.ddl.match(/ON\s+COMMIT\s+DROP/gi) ?? []).length
      demand(
        temporary === onCommitDrop,
        `${file.id}: ${temporary} temp tables but ${onCommitDrop} ON COMMIT DROP clauses; a surviving temp table breaks the second apply`
      )
    }
  }
)

check(
  'idempotent.create-index-if-not-exists',
  'every index is created IF NOT EXISTS',
  (sources) => {
    for (const file of forwardFiles(sources)) {
      for (const index of file.indexes) {
        demand(
          index.ifNotExists,
          `${file.id}: CREATE INDEX ${index.name} is not IF NOT EXISTS, so a second apply fails`
        )
      }
    }
  }
)

check(
  'idempotent.add-column-if-not-exists',
  'every column added to an existing table is added IF NOT EXISTS',
  (sources) => {
    for (const file of forwardFiles(sources)) {
      for (const column of file.addedColumns) {
        demand(
          column.ifNotExists,
          `${file.id}: ADD COLUMN ${column.table}.${column.column} is not IF NOT EXISTS, so a second apply fails`
        )
      }
    }
  }
)

check(
  'idempotent.add-constraint-is-catalogue-guarded',
  'every ALTER TABLE ... ADD CONSTRAINT sits inside a pg_constraint existence guard naming it',
  (sources) => {
    for (const file of forwardFiles(sources)) {
      for (const constraint of file.addedConstraints) {
        demand(
          constraint.doBody !== null,
          `${file.id}: ADD CONSTRAINT ${constraint.name} is not inside a DO block, so a second apply fails with "constraint already exists"`
        )
        demand(
          /pg_constraint/i.test(constraint.doBody),
          `${file.id}: the block adding ${constraint.name} does not read pg_constraint before altering`
        )
        demand(
          constraint.fragment.includes(`conname = '${constraint.name}'`),
          `${file.id}: the guard around ADD CONSTRAINT ${constraint.name} does not test for that constraint name`
        )
        demand(
          /NOT\s+EXISTS/i.test(constraint.fragment),
          `${file.id}: the guard around ADD CONSTRAINT ${constraint.name} is not a NOT EXISTS guard`
        )
      }
    }
  }
)

check(
  'idempotent.validate-constraint-is-catalogue-guarded',
  'every VALIDATE CONSTRAINT is guarded by a NOT convalidated test naming that constraint',
  (sources) => {
    for (const file of forwardFiles(sources)) {
      for (const validated of file.validatedConstraints) {
        demand(
          validated.doBody !== null,
          `${file.id}: VALIDATE CONSTRAINT ${validated.name} is not inside a DO block`
        )
        demand(
          validated.fragment.includes(`conname = '${validated.name}'`) &&
            /NOT\s+convalidated/i.test(validated.fragment),
          `${file.id}: VALIDATE CONSTRAINT ${validated.name} is not guarded by a NOT convalidated test naming it`
        )
      }
    }
  }
)

check(
  'idempotent.create-policy-preceded-by-drop',
  'every CREATE POLICY is preceded by DROP POLICY IF EXISTS for the same policy and table',
  (sources) => {
    for (const file of forwardFiles(sources)) {
      for (const policy of file.policies) {
        const guard = file.drops.find(
          (drop) =>
            drop.kind === 'policy' &&
            drop.target === policy.name &&
            drop.table === policy.table &&
            drop.ifExists &&
            drop.offset < policy.offset
        )
        demand(
          guard !== undefined,
          `${file.id}: CREATE POLICY ${policy.name} ON ${policy.table} has no preceding DROP POLICY IF EXISTS, so a second apply fails`
        )
      }
    }
  }
)

check(
  'idempotent.create-trigger-preceded-by-drop',
  'every CREATE TRIGGER is preceded by DROP TRIGGER IF EXISTS for the same trigger and table',
  (sources) => {
    for (const file of forwardFiles(sources)) {
      for (const trigger of file.triggers) {
        const guard = file.drops.find(
          (drop) =>
            drop.kind === 'trigger' &&
            drop.target === trigger.name &&
            drop.table === trigger.table &&
            drop.ifExists &&
            drop.offset < trigger.offset
        )
        demand(
          guard !== undefined,
          `${file.id}: CREATE TRIGGER ${trigger.name} ON ${trigger.table} has no preceding DROP TRIGGER IF EXISTS, so a second apply fails`
        )
      }
    }
  }
)

check(
  'idempotent.functions-are-create-or-replace',
  'every function is CREATE OR REPLACE and none is SECURITY DEFINER',
  (sources) => {
    for (const file of forwardFiles(sources)) {
      for (const routine of file.functions) {
        demand(
          routine.orReplace,
          `${file.id}: CREATE FUNCTION ${routine.name} is not CREATE OR REPLACE, so a second apply fails`
        )
        demand(
          !routine.securityDefiner,
          `${file.id}: ${routine.name} is SECURITY DEFINER; every BRD3 and BRD2 Board routine is SECURITY INVOKER, because the writer and the row are in the same tenant`
        )
      }
    }
  }
)

check(
  'idempotent.seeds-are-upserts',
  'every seed INSERT into a persistent relation carries an ON CONFLICT clause',
  (sources) => {
    for (const file of forwardFiles(sources)) {
      for (const insert of file.inserts) {
        if (!insert.target.startsWith('public.')) {
          continue
        }
        demand(
          insert.onConflict !== null,
          `${file.id}: the seed INSERT INTO ${insert.target} has no ON CONFLICT clause, so a second apply fails`
        )
      }
    }
  }
)

// ---------------------------------------------------------------------------------------------
// Forced RLS. "ENABLE plus FORCE ROW LEVEL SECURITY and one sara_app_tenant_isolation policy per
// new table, with REVOKE ALL FROM PUBLIC before the sara_app grant."
// ---------------------------------------------------------------------------------------------

check(
  'rls.every-new-table-is-enabled-and-forced',
  'every new table gets ENABLE and FORCE ROW LEVEL SECURITY, not merely ENABLE',
  (sources) => {
    for (const file of forwardFiles(sources)) {
      for (const table of persistentTables(file)) {
        const statements = file.rowSecurity.filter((entry) => entry.table === table.name)
        demand(
          statements.some((entry) => entry.action === 'ENABLE'),
          `${file.id}: ${table.name} is created but never gets ENABLE ROW LEVEL SECURITY`
        )
        demand(
          statements.some((entry) => entry.action === 'FORCE'),
          `${file.id}: ${table.name} gets row level security but never FORCE ROW LEVEL SECURITY, so the table owner is exempt from its own tenant policy`
        )
      }
    }
  }
)

check(
  'rls.every-new-table-revokes-public-and-grants-only-sara-app',
  'the runtime reachability of a new table is REVOKE ALL FROM PUBLIC plus one sara_app grant',
  (sources) => {
    for (const file of forwardFiles(sources)) {
      for (const table of persistentTables(file)) {
        const tablePrivileges = file.privileges.filter(
          (privilege) => privilege.objectKind === 'TABLE' && privilege.object === table.name
        )
        demand(
          tablePrivileges.some(
            (privilege) =>
              privilege.kind === 'REVOKE' &&
              privilege.privileges === 'ALL' &&
              privilege.role === 'public'
          ),
          `${file.id}: ${table.name} never REVOKEs ALL FROM PUBLIC`
        )
        const grants = tablePrivileges.filter((privilege) => privilege.kind === 'GRANT')
        demand(
          grants.length === 1 && grants[0].role === 'sara_app',
          `${file.id}: ${table.name} is granted to ${grants.map((grant) => grant.role).join(', ') || 'nobody'}; the runtime role is sara_app and nothing else`
        )
        demand(
          grants[0].privileges === 'SELECT, INSERT, UPDATE, DELETE',
          `${file.id}: ${table.name} grants "${grants[0].privileges}" to sara_app rather than the reviewed SELECT, INSERT, UPDATE, DELETE`
        )
      }
    }
  }
)

check(
  'rls.every-new-table-carries-the-reviewed-tenant-isolation-policy',
  'one sara_app_tenant_isolation policy FOR ALL TO sara_app using app_can_access_tenant, both sides',
  (sources) => {
    for (const file of forwardFiles(sources)) {
      for (const table of persistentTables(file)) {
        const policies = file.policies.filter((policy) => policy.table === table.name)
        demand(
          policies.length === 1,
          `${file.id}: ${table.name} carries ${policies.length} policies; the contract names exactly one`
        )
        const policy = policies[0]
        demand(
          policy.name === 'sara_app_tenant_isolation',
          `${file.id}: the policy on ${table.name} is named ${policy.name}, not sara_app_tenant_isolation`
        )
        demand(
          policy.command === 'ALL',
          `${file.id}: the policy on ${table.name} is FOR ${policy.command ?? 'nothing'}, not FOR ALL`
        )
        demand(
          policy.roles.length === 1 && policy.roles[0] === 'sara_app',
          `${file.id}: the policy on ${table.name} names roles ${policy.roles.join(', ') || 'none'}, not sara_app alone`
        )
        demand(
          policy.using === 'public.app_can_access_tenant(tenant_id)',
          `${file.id}: the policy on ${table.name} reads with "${policy.using}", not public.app_can_access_tenant(tenant_id)`
        )
        demand(
          policy.withCheck === 'public.app_can_access_tenant(tenant_id)',
          `${file.id}: the policy on ${table.name} writes with "${policy.withCheck}"; a missing WITH CHECK lets a tenant write outside itself`
        )
      }
    }
  }
)

check(
  'rls.postcheck-reasserts-forced-rls-from-the-catalogue',
  'each migration closes by re-reading relforcerowsecurity for the tables it created',
  (sources) => {
    for (const file of forwardFiles(sources)) {
      const tables = persistentTables(file)
      if (tables.length === 0) {
        continue
      }
      const postcheck = file.doBlocks.find((block) => block.tag.endsWith('postcheck'))
      demand(postcheck !== undefined, `${file.id}: has no postcheck DO block`)
      demand(
        /relforcerowsecurity/i.test(postcheck.body),
        `${file.id}: the postcheck does not re-read relforcerowsecurity, so it trusts the statement that set it`
      )
      for (const table of tables) {
        demand(
          postcheck.body.includes(`'${bareRelationName(table.name)}'`),
          `${file.id}: the postcheck never names ${table.name}, so that table's forced RLS is unasserted`
        )
      }
    }
  }
)

// ---------------------------------------------------------------------------------------------
// The NO FORCE / never-DISABLE discipline, and the silent-zero seed refusal. public.tenant is
// FORCE RLS with sara_app-only policies, so an owner-run seed selects zero rows and reports
// success. This is the highest-value property in these migrations.
// ---------------------------------------------------------------------------------------------

check(
  'noforce.no-file-ever-disables-row-level-security',
  'the owner exemption is NO FORCE, never DISABLE, so sara_app stays policy-bound throughout',
  (sources) => {
    for (const fileId of BRD3_FORWARD_FILE_IDS) {
      const file = sources.files[fileId]
      const disabled = file.rowSecurity.filter((entry) => entry.action === 'DISABLE')
      demand(
        disabled.length === 0,
        `${fileId}: DISABLE ROW LEVEL SECURITY on ${disabled.map((entry) => entry.table).join(', ')}; DISABLE suspends row security for sara_app too, NO FORCE exempts the table owner alone`
      )
      demand(
        !/DISABLE\s+ROW\s+LEVEL\s+SECURITY/i.test(file.code),
        `${fileId}: the text contains DISABLE ROW LEVEL SECURITY; only NO FORCE is sanctioned`
      )
    }
  }
)

check(
  'noforce.every-exemption-on-a-surviving-table-is-restored',
  'a NO FORCE on a table the file does not drop is followed by FORCE in the same file',
  (sources) => {
    for (const fileId of BRD3_FORWARD_FILE_IDS) {
      const file = sources.files[fileId]
      const droppedTables = new Set(
        file.drops.filter((drop) => drop.kind === 'table').map((drop) => drop.target)
      )
      for (const exemption of file.rowSecurity.filter((entry) => entry.action === 'NO FORCE')) {
        if (droppedTables.has(exemption.table)) {
          continue
        }
        const restored = file.rowSecurity.some(
          (entry) =>
            entry.table === exemption.table &&
            entry.action === 'FORCE' &&
            entry.offset > exemption.offset
        )
        demand(
          restored,
          `${fileId}: ${exemption.table} is taken off FORCE ROW LEVEL SECURITY and never put back, so the transaction commits an unprotected table`
        )
      }
    }
  }
)

check(
  'noforce.forward-migrations-assert-the-restored-flag',
  'a forward migration that takes an exemption re-reads the restored flag from the catalogue',
  (sources) => {
    for (const file of forwardFiles(sources)) {
      const exemptions = file.rowSecurity.filter((entry) => entry.action === 'NO FORCE')
      if (exemptions.length === 0) {
        continue
      }
      for (const exemption of exemptions) {
        const relation = bareRelationName(exemption.table)
        const asserted = file.doBlocks.some(
          (block) =>
            /relforcerowsecurity/i.test(block.body) &&
            (block.body.includes(`'${relation}'`) || block.body.includes(`'public.${relation}'`)) &&
            /RAISE\s+EXCEPTION/i.test(block.body)
        )
        demand(
          asserted,
          `${file.id}: the exemption on ${exemption.table} is restored by a statement but never re-read from pg_class, so a failed restore would commit silently`
        )
      }
    }
  }
)

check(
  'seed.a-zero-row-seed-is-proved-rather-than-reported',
  'every seed taken under an owner exemption refuses when its source has rows and it seeded none',
  (sources) => {
    for (const file of forwardFiles(sources)) {
      // A seed that runs inside a DO block is the shape that can silently seed nothing: it reads a
      // relation the migration owner is policy-filtered out of. Slice 3 takes an exemption for a
      // preflight scan rather than a seed, and is deliberately not in scope here.
      const seedBlocks = file.doBlocks.filter((block) =>
        /INSERT\s+INTO\s+public\./i.test(block.body)
      )
      for (const block of seedBlocks) {
        const refusal =
          /IF\s+EXISTS\s*\(\s*SELECT\s+1\s+FROM\s+(public\.\w+)[^()]*\)\s+AND\s+(\w+)\s*=\s*0\s+THEN\s+RAISE\s+EXCEPTION/i.exec(
            normalizeWhitespace(block.body)
          )
        demand(
          refusal !== null,
          `${file.id}: the seed does not refuse when its source relation holds rows and nothing was seeded; public.tenant is FORCE RLS with sara_app-only policies, so an owner-run seed that selects zero rows reports success and commits an empty registry that reads exactly like a correct one`
        )
        demand(
          /SELECT\s+count\(\*\)/i.test(block.body),
          `${file.id}: the seed's zero-row refusal is not backed by a count of what it actually wrote`
        )
      }
    }
  }
)

// ---------------------------------------------------------------------------------------------
// Cross-tenant refusal at the database boundary. "Cross-tenant references fail at the database
// boundary by composite foreign key on every reference this contract introduces."
// ---------------------------------------------------------------------------------------------

check(
  'tenant.every-new-table-is-anchored-to-the-tenant',
  'every new table carries tenant_id NOT NULL REFERENCES tenant(id) and a tenant-composite identity',
  (sources) => {
    for (const file of forwardFiles(sources)) {
      for (const table of persistentTables(file)) {
        const tenantColumn = table.columns.find((column) => column.name === 'tenant_id')
        demand(tenantColumn !== undefined, `${file.id}: ${table.name} has no tenant_id column`)
        demand(
          /UUID\s+NOT\s+NULL\s+REFERENCES\s+public\.tenant\(id\)\s+ON\s+DELETE\s+CASCADE/i.test(
            tenantColumn.definition
          ),
          `${file.id}: ${table.name}.tenant_id is "${tenantColumn.definition}", not the contract's UUID NOT NULL REFERENCES public.tenant(id) ON DELETE CASCADE`
        )
        const composite =
          table.uniques.some(
            (unique) => sortedColumns(unique.columns) === sortedColumns(['tenant_id', 'id'])
          ) || table.primaryKey.includes('tenant_id')
        demand(
          composite,
          `${file.id}: ${table.name} declares neither UNIQUE (tenant_id, id) nor a tenant-composite primary key, so a reference into it cannot be tenant-qualified`
        )
      }
    }
  }
)

check(
  'tenant.every-foreign-key-is-tenant-composite',
  'every foreign key BRD3 introduces carries tenant_id on both sides',
  (sources) => {
    for (const file of forwardFiles(sources)) {
      for (const key of allForeignKeys(file)) {
        const label = `${key.constraintName ?? 'an unnamed key'} on ${key.table}`
        demand(
          key.columns.includes('tenant_id'),
          `${file.id}: ${label} references ${key.targetRelation} as (${key.columns.join(', ')}) without tenant_id, so a cross-tenant reference is representable`
        )
        demand(
          key.targetColumns.includes('tenant_id'),
          `${file.id}: ${label} targets ${key.targetRelation} (${key.targetColumns.join(', ')}) without tenant_id, so the tenant is not carried into the referenced side`
        )
      }
    }
  }
)

check(
  'tenant.every-brd3-reference-target-declares-a-matching-unique',
  'a foreign key into a BRD3 table has a unique constraint over exactly its referenced columns',
  (sources) => {
    const uniquesByTable = new Map<string, string[]>()
    for (const file of forwardFiles(sources)) {
      for (const table of persistentTables(file)) {
        const declared = [
          ...table.uniques.map((unique) => sortedColumns(unique.columns)),
          sortedColumns(table.primaryKey),
        ]
        uniquesByTable.set(table.name, declared)
      }
    }
    for (const file of forwardFiles(sources)) {
      for (const key of allForeignKeys(file)) {
        const declared = uniquesByTable.get(key.targetRelation)
        if (!declared) {
          continue
        }
        demand(
          declared.includes(sortedColumns(key.targetColumns)),
          `${file.id}: ${key.constraintName ?? 'a key'} references ${key.targetRelation} (${key.targetColumns.join(', ')}), which declares no unique constraint over exactly those columns, so the key cannot be created`
        )
      }
    }
  }
)

check(
  'tenant.external-reference-targets-are-preflighted',
  'every relation BRD3 references but does not own is proved present by that file preflight',
  (sources) => {
    const owned = new Set(createdTableNames(sources).map((name) => `public.${name}`))
    for (const file of forwardFiles(sources)) {
      const preflight = file.doBlocks.find((block) => /to_regclass/i.test(block.body))
      const targets = new Set<string>()
      for (const key of allForeignKeys(file)) {
        if (!owned.has(key.targetRelation)) {
          targets.add(key.targetRelation)
        }
        if (!owned.has(key.table)) {
          targets.add(key.table)
        }
      }
      for (const table of persistentTables(file)) {
        const tenantColumn = table.columns.find((column) => column.name === 'tenant_id')
        if (tenantColumn && /REFERENCES\s+public\.tenant/i.test(tenantColumn.definition)) {
          targets.add('public.tenant')
        }
      }
      if (targets.size === 0) {
        continue
      }
      demand(preflight !== undefined, `${file.id}: has no to_regclass preflight`)
      for (const target of targets) {
        demand(
          preflight.body.includes(target),
          `${file.id}: references ${target} without proving it exists in the preflight, so a missing dependency fails opaquely mid-migration`
        )
      }
      for (const relation of EXTERNAL_RELATIONS) {
        if (targets.has(relation)) {
          continue
        }
      }
    }
  }
)

check(
  'tenant.board-local-values-cannot-leak-between-boards',
  'both Board-local composite keys carry board_id, and field_board_id is pinned to board_id',
  (sources) => {
    const file = sources.files[`forward:${BRD3_MIGRATION_IDS[1]}`]
    const table = persistentTables(file).find(
      (candidate) => candidate.name === 'public.board_membership_field_value'
    )
    demand(table !== undefined, 'slice 2 does not create public.board_membership_field_value')

    const membershipKey = table.foreignKeys.find(
      (key) => key.targetRelation === 'public.board_membership'
    )
    demand(
      membershipKey !== undefined,
      'the Board-local value table does not reference board_membership'
    )
    demand(
      membershipKey.columns.includes('board_id') &&
        membershipKey.targetColumns.includes('board_id'),
      `the membership key is (${membershipKey.columns.join(', ')}) -> (${membershipKey.targetColumns.join(', ')}); without board_id a value can name a membership on another Board`
    )

    const definitionKey = table.foreignKeys.find(
      (key) => key.targetRelation === 'public.entity_field_definition'
    )
    demand(
      definitionKey !== undefined,
      'the Board-local value table does not reference entity_field_definition'
    )
    demand(
      definitionKey.columns.includes('field_board_id') &&
        definitionKey.targetColumns.includes('board_id'),
      `the field-definition key is (${definitionKey.columns.join(', ')}) -> (${definitionKey.targetColumns.join(', ')}); without board_id a Board A value can name a Board B field, which is what makes non-leaking conventional rather than declarative`
    )

    const pinned = table.checks.find(
      (candidate) => candidate.constraintName === 'board_membership_field_value_board_check'
    )
    demand(
      pinned !== undefined &&
        normalizeWhitespace(pinned.expression).replace(/\s/g, '') === 'field_board_id=board_id',
      'the Board-local value table does not pin field_board_id to board_id, so the two composite keys can name two different Boards'
    )
  }
)

check(
  'tenant.the-relation-graph-gains-its-tenant-composite-keys',
  'the source and target keys are added NOT VALID and then validated in the same migration',
  (sources) => {
    const graph = sources.files[`forward:${BRD3_MIGRATION_IDS[2]}`]
    for (const side of ['source', 'target']) {
      const name = `object_relationship_${side}_object_ref_tenant_fkey`
      const added = graph.addedConstraints.find((constraint) => constraint.name === name)
      demand(
        added !== undefined,
        `slice 3 never adds ${name}, so the graph keeps its unqualified reference`
      )
      const parsed = parseForeignKeyDefinition(added.table, added.name, added.definition)
      demand(parsed !== null, `${name} is not a parseable foreign key`)
      demand(
        sortedColumns(parsed.columns) === sortedColumns(['tenant_id', `${side}_object_ref_id`]),
        `${name} references object_ref as (${parsed.columns.join(', ')}) rather than the tenant-composite pair`
      )
      demand(
        /NOT\s+VALID/i.test(added.definition),
        `${name} is added without NOT VALID, so a pre-existing cross-tenant row fails with a count and no identity`
      )
      demand(
        graph.validatedConstraints.some((constraint) => constraint.name === name),
        `${name} is added NOT VALID and never validated, leaving a tenant boundary enforced for new rows only`
      )
    }
    const preflight = graph.doBlocks.find((block) => /string_agg/i.test(block.body))
    demand(
      preflight !== undefined,
      'slice 3 validates the tenant-composite keys without a preflight that NAMES the offending rows'
    )
  }
)

// ---------------------------------------------------------------------------------------------
// Stable-keyed and schema-versioned.
// ---------------------------------------------------------------------------------------------

check(
  'stable.no-environment-row-id-is-written-anywhere',
  'no migration carries a UUID literal; seeded rows are addressed by stable key',
  (sources) => {
    for (const file of forwardFiles(sources)) {
      const literal =
        /'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'/.exec(
          file.code
        )
      demand(
        literal === null,
        `${file.id}: contains the row id literal ${literal?.[0]}; a seed addressed by an environment row id does not resolve the same rows on a re-run`
      )
    }
  }
)

check(
  'stable.every-seed-resolves-by-its-natural-key',
  'each seed upserts on a stable natural key rather than on a primary key',
  (sources) => {
    const expected: Record<string, string> = {
      'public.entity_type_definition': '(tenant_id, key)',
      'public.entity_field_definition': '(tenant_id, entity_type_id, key)',
      'public.relationship_type_definition': '(relationship_type)',
    }
    for (const file of forwardFiles(sources)) {
      for (const insert of file.inserts) {
        if (!insert.target.startsWith('public.')) {
          continue
        }
        const conflictTarget = expected[insert.target]
        demand(
          conflictTarget !== undefined,
          `${file.id}: seeds ${insert.target}, which the contract does not name as a seeded relation`
        )
        demand(
          (insert.onConflict ?? '').startsWith(conflictTarget),
          `${file.id}: the ${insert.target} seed conflicts on "${insert.onConflict}" rather than the stable ${conflictTarget}`
        )
      }
    }
  }
)

check(
  'versioned.the-seed-starts-at-schema-version-one',
  'the entity type seed sets schema_version = 1 and every seeded field introduced_in = 1',
  (sources) => {
    const registry = sources.files[`forward:${BRD3_MIGRATION_IDS[0]}`]
    const typeSeed = registry.inserts.find(
      (insert) => insert.target === 'public.entity_type_definition'
    )
    demand(typeSeed !== undefined, 'slice 1 does not seed public.entity_type_definition')
    demand(
      typeSeed.columns.includes('schema_version'),
      'the entity type seed does not set schema_version, so the manifest cannot stamp a version'
    )
    demand(
      /'native_table',\s*registry\.backing_object_type,\s*registry\.backing_table,\s*1,/i.test(
        normalizeWhitespace(typeSeed.sql)
      ),
      'the entity type seed does not set schema_version = 1'
    )

    const fields = sources.files[`forward:${BRD3_MIGRATION_IDS[1]}`]
    const fieldSeed = fields.inserts.find(
      (insert) => insert.target === 'public.entity_field_definition'
    )
    demand(fieldSeed !== undefined, 'slice 2 does not seed public.entity_field_definition')
    demand(
      fieldSeed.columns.includes('introduced_in_schema_version'),
      'the native field seed does not set introduced_in_schema_version'
    )
    demand(
      /registry\.sort_order,\s*1\s*FROM/i.test(normalizeWhitespace(fieldSeed.sql)),
      'the native field seed does not set introduced_in_schema_version = 1, so it disagrees with the schema_version the type seed wrote'
    )
  }
)

check(
  'versioned.the-entity-type-version-is-declarable-and-monotonic',
  'schema_version is > 0, defaults to 1, and is available to a composite reference',
  (sources) => {
    const registry = sources.files[`forward:${BRD3_MIGRATION_IDS[0]}`]
    const table = persistentTables(registry).find(
      (candidate) => candidate.name === 'public.entity_type_definition'
    )
    demand(table !== undefined, 'slice 1 does not create public.entity_type_definition')
    const version = table.columns.find((column) => column.name === 'schema_version')
    demand(
      version !== undefined && /INTEGER\s+NOT\s+NULL\s+DEFAULT\s+1/i.test(version.definition),
      'entity_type_definition.schema_version is not INTEGER NOT NULL DEFAULT 1'
    )
    demand(
      table.checks.some((candidate) => /schema_version\s*>\s*0/i.test(candidate.expression)),
      'entity_type_definition does not constrain schema_version > 0'
    )
    demand(
      table.uniques.some(
        (unique) =>
          sortedColumns(unique.columns) === sortedColumns(['tenant_id', 'id', 'schema_version'])
      ),
      'entity_type_definition declares no UNIQUE (tenant_id, id, schema_version), so a versioned reference cannot be declarative'
    )

    const fields = sources.files[`forward:${BRD3_MIGRATION_IDS[1]}`]
    const definition = persistentTables(fields).find(
      (candidate) => candidate.name === 'public.entity_field_definition'
    )
    demand(definition !== undefined, 'slice 2 does not create public.entity_field_definition')
    demand(
      definition.checks.some(
        (candidate) =>
          /introduced_in_schema_version\s*>\s*0/i.test(candidate.expression) &&
          /retired_in_schema_version\s*>\s*introduced_in_schema_version/i.test(candidate.expression)
      ),
      'entity_field_definition does not require a retirement version strictly after the introduction version, so the effective schema at a version is not reconstructable'
    )
  }
)

// ---------------------------------------------------------------------------------------------
// Parity with the committed sources the migrations transcribe. Each migration states that the
// TypeScript is the source and the seed is the defect if they disagree; these checks are what
// makes that statement enforceable rather than aspirational.
// ---------------------------------------------------------------------------------------------

function tableByName(sources: Brd3MigrationSources, name: string): ParsedTable {
  for (const file of forwardFiles(sources)) {
    const found = persistentTables(file).find((table) => table.name === `public.${name}`)
    if (found) {
      return found
    }
  }
  return violate(`no forward migration creates public.${name}`)
}

function checkExpression(table: ParsedTable, constraintName: string): string {
  const found = table.checks.find((candidate) => candidate.constraintName === constraintName)
  demand(found !== undefined, `${table.name} declares no check named ${constraintName}`)
  return normalizeWhitespace(found.expression)
}

check(
  'parity.the-field-type-enum-is-the-committed-closed-enum',
  'the field_type check is exactly BOARD_ENTITY_FIELD_TYPES_V1',
  (sources) => {
    const definition = tableByName(sources, 'entity_field_definition')
    const declared = parseLiteralSet(
      checkExpression(definition, 'entity_field_definition_field_type_check'),
      'field_type'
    )
    demand(declared !== null, 'the field_type check declares no literal set')
    demand(
      sortedColumns(declared) === sortedColumns(BOARD_ENTITY_FIELD_TYPES_V1),
      `the migration field_type enum is [${declared.join(', ')}] but BOARD_ENTITY_FIELD_TYPES_V1 is [${BOARD_ENTITY_FIELD_TYPES_V1.join(', ')}]`
    )
    demand(
      declared.length === BOARD_ENTITY_FIELD_TYPES_V1.length,
      'the migration repeats a field type in its closed enum'
    )
  }
)

check(
  'parity.the-typed-column-mapping-is-the-committed-storage-table',
  'both value tables map exactly the columns BOARD_ENTITY_FIELD_STORAGE_V1 assigns to each type',
  (sources) => {
    const expected = new Map<string, string[]>()
    for (const column of BOARD_ENTITY_FIELD_VALUE_COLUMNS_V1) {
      expected.set(
        column,
        BOARD_ENTITY_FIELD_TYPES_V1.filter((fieldType) =>
          BOARD_ENTITY_FIELD_STORAGE_V1[fieldType].columns.includes(column)
        )
      )
    }

    for (const [tableName, constraintName] of [
      ['entity_field_value', 'entity_field_value_typed_shape_check'],
      ['board_membership_field_value', 'board_membership_field_value_typed_shape_check'],
    ] as const) {
      const table = tableByName(sources, tableName)
      const expression = checkExpression(table, constraintName)
      const observed = new Map<string, string[]>()
      for (const conjunct of splitTopLevelKeyword(expression, 'AND')) {
        const nullOnly = /^\(?\s*(\w+)\s+IS\s+NULL\s*\)?$/i.exec(conjunct.trim())
        if (nullOnly) {
          observed.set(nullOnly[1].toLowerCase(), [])
          continue
        }
        const equality = /^\(?\s*(\w+)\s+IS\s+NOT\s+NULL\s*\)\s*=\s*([\s\S]+)$/i.exec(
          conjunct.trim()
        )
        if (!equality) {
          continue
        }
        const types = parseLiteralSet(equality[2], 'field_type')
        demand(
          types !== null,
          `${tableName}: the branch for ${equality[1]} names no field types, so the column is unmapped`
        )
        observed.set(equality[1].toLowerCase(), types)
      }

      for (const [column, types] of expected) {
        const declared = observed.get(column)
        demand(
          declared !== undefined,
          `${tableName}: the typed-shape check says nothing about ${column}, so a value of any type may fill it`
        )
        demand(
          sortedColumns(declared) === sortedColumns(types),
          `${tableName}: ${column} is claimed by [${declared.join(', ')}] but BOARD_ENTITY_FIELD_STORAGE_V1 assigns it to [${types.join(', ')}]`
        )
      }
    }
  }
)

check(
  'parity.is-unique-is-restricted-to-the-committed-capable-types',
  'is_unique is object-scope only and only on BOARD_UNIQUE_CAPABLE_FIELD_TYPES_V1',
  (sources) => {
    const definition = tableByName(sources, 'entity_field_definition')
    const expression = checkExpression(definition, 'entity_field_definition_unique_scope_check')
    const declared = parseLiteralSet(expression, 'field_type')
    demand(declared !== null, 'the is_unique check names no field types')
    demand(
      sortedColumns(declared) === sortedColumns(BOARD_UNIQUE_CAPABLE_FIELD_TYPES_V1),
      `is_unique is permitted on [${declared.join(', ')}] but BOARD_UNIQUE_CAPABLE_FIELD_TYPES_V1 is [${BOARD_UNIQUE_CAPABLE_FIELD_TYPES_V1.join(', ')}]`
    )
    demand(
      /scope\s*=\s*'object'/i.test(expression),
      'is_unique is not restricted to object scope, which BRD2 derived memberships cannot satisfy'
    )
  }
)

/**
 * The three BRD3 seed migrations are immutable and contain the original eleven native types.
 * Contact was registered later by an additive V1 migration, so the BRD3 text must continue to
 * match the original registry slice while the active seed suite checks the combined twelve.
 */
function immutableBrd3SeedAdapters() {
  const adapters = BOARD_NATIVE_ENTITY_ADAPTERS_V1.filter(
    (adapter) => adapter.object_type !== 'contact'
  )
  demand(
    adapters.length === 11,
    `the immutable BRD3 seed expects 11 original adapters, but the registry has ${adapters.length}`
  )
  return adapters
}

check(
  'parity.the-native-entity-seed-is-the-committed-adapter-registry',
  'the seeded entity types are exactly BOARD_NATIVE_ENTITY_ADAPTERS_V1',
  (sources) => {
    const registry = sources.files[`forward:${BRD3_MIGRATION_IDS[0]}`]
    const seed = registry.inserts.find((insert) => insert.target === 'brd3_native_entity_registry')
    demand(seed !== undefined, 'slice 1 declares no native entity registry')
    demand(
      seed.columns.join(',') === 'key,name_singular,name_plural,backing_object_type,backing_table',
      `the native entity registry columns are [${seed.columns.join(', ')}], not the transcribed shape`
    )
    const observed = seed.values.map((tuple) => tuple.join(' :: ')).sort()
    const expected = immutableBrd3SeedAdapters()
      .map((adapter) =>
        [
          adapter.entity_type_key,
          adapter.name_singular,
          adapter.name_plural,
          adapter.object_type,
          adapter.backing_table,
        ].join(' :: ')
      )
      .sort()
    demand(
      observed.length === expected.length,
      `the seed transcribes ${observed.length} native entity types but BOARD_NATIVE_ENTITY_ADAPTERS_V1 holds ${expected.length}`
    )
    for (let index = 0; index < expected.length; index += 1) {
      demand(
        observed[index] === expected[index],
        `the seeded entity type "${observed[index]}" disagrees with the registry entry "${expected[index]}"; the TypeScript is the source and the seed is the defect`
      )
    }
  }
)

check(
  'parity.the-native-field-seed-is-the-committed-adapter-registry',
  'the seeded native fields and title columns are exactly the registry native_fields',
  (sources) => {
    const fields = sources.files[`forward:${BRD3_MIGRATION_IDS[1]}`]
    const fieldSeed = fields.inserts.find(
      (insert) => insert.target === 'brd3_native_field_registry'
    )
    demand(fieldSeed !== undefined, 'slice 2 declares no native field registry')
    const observedFields = fieldSeed.values.map((tuple) => tuple.join(' :: ')).sort()
    const expectedFields = immutableBrd3SeedAdapters()
      .flatMap((adapter) =>
        adapter.native_fields.map((nativeField, index) =>
          [
            adapter.entity_type_key,
            nativeField.native_column,
            nativeField.name,
            nativeField.field_type,
            String(index),
          ].join(' :: ')
        )
      )
      .sort()
    demand(
      observedFields.length === expectedFields.length,
      `the seed transcribes ${observedFields.length} native fields but the registry declares ${expectedFields.length}`
    )
    for (let index = 0; index < expectedFields.length; index += 1) {
      demand(
        observedFields[index] === expectedFields[index],
        `the seeded native field "${observedFields[index]}" disagrees with the registry "${expectedFields[index]}"`
      )
    }

    const titleSeed = fields.inserts.find(
      (insert) => insert.target === 'brd3_native_title_registry'
    )
    demand(titleSeed !== undefined, 'slice 2 declares no native title registry')
    const observedTitles = titleSeed.values.map((tuple) => tuple.join(' :: ')).sort()
    const expectedTitles = immutableBrd3SeedAdapters()
      .map((adapter) => [adapter.entity_type_key, adapter.title_column].join(' :: '))
      .sort()
    demand(
      observedTitles.join(' ; ') === expectedTitles.join(' ; '),
      `the seeded title columns [${observedTitles.join(', ')}] disagree with the registry [${expectedTitles.join(', ')}]`
    )
  }
)

// ---------------------------------------------------------------------------------------------
// The contract's own shape: which tables exist, what a value table may hold, and what BRD3
// refuses to build a second of.
// ---------------------------------------------------------------------------------------------

check(
  'contract.the-created-tables-are-exactly-the-eight-named-tables',
  'the migrations create the eight Board-editable tenant-owned tables and nothing else',
  (sources) => {
    const created = createdTableNames(sources).sort()
    const expected = [...BRD3_CONTRACT_TABLES].sort()
    demand(
      created.join(', ') === expected.join(', '),
      `the migrations create [${created.join(', ')}]; the frozen contract names [${expected.join(', ')}]`
    )
  }
)

check(
  'contract.no-relation-value-is-storable-in-a-value-table',
  'both value tables make relation, formula and rollup unrepresentable, and neither carries a reference column',
  (sources) => {
    for (const tableName of ['entity_field_value', 'board_membership_field_value']) {
      const table = tableByName(sources, tableName)
      const storable = table.checks.find((candidate) =>
        /field_type\s+NOT\s+IN/i.test(candidate.expression)
      )
      demand(
        storable !== undefined,
        `${tableName} does not exclude any field type from storage, so a relation value can be written to a value row`
      )
      const excluded = parseLiteralSet(
        normalizeWhitespace(storable.expression).replace(/field_type\s+NOT\s+IN/i, 'field_type IN'),
        'field_type'
      )
      demand(excluded !== null, `${tableName} excludes no named field types`)
      demand(
        sortedColumns(excluded) === sortedColumns(['relation', 'formula', 'rollup']),
        `${tableName} excludes [${excluded.join(', ')}] rather than relation, formula and rollup`
      )
      demand(
        !table.columns.some((column) => column.name === 'referenced_object_ref_id'),
        `${tableName} carries referenced_object_ref_id, which is a second source of truth for a relation and exactly the second relationship framework the milestone forbids`
      )
    }
  }
)

check(
  'contract.a-value-row-cannot-name-an-adapter-projected-native-field',
  'the object value table pins field_scope to object and field_is_system to false',
  (sources) => {
    const table = tableByName(sources, 'entity_field_value')
    demand(
      /field_scope\s*=\s*'object'/i.test(checkExpression(table, 'entity_field_value_scope_check')),
      'entity_field_value does not pin field_scope to object, so a Board-local value can be written to the object table'
    )
    demand(
      /field_is_system\s*=\s*FALSE/i.test(
        checkExpression(table, 'entity_field_value_native_check')
      ),
      'entity_field_value does not pin field_is_system to FALSE, so an adapter-projected native field gains a second copy of its value'
    )
    const definitionKey = table.foreignKeys.find(
      (key) => key.targetRelation === 'public.entity_field_definition'
    )
    demand(
      definitionKey !== undefined,
      'entity_field_value does not reference entity_field_definition'
    )
    demand(
      sortedColumns(definitionKey.targetColumns) ===
        sortedColumns(['tenant_id', 'id', 'field_type', 'scope', 'is_system']),
      `the value key targets (${definitionKey.targetColumns.join(', ')}); type, scope and "is an adapter field" all have to travel inside one key or the checks above are decoration`
    )
  }
)

check(
  'contract.board-local-scope-rejects-required-unique-and-relation',
  'a Board-local field cannot be required, unique or relation-typed, by check',
  (sources) => {
    const definition = tableByName(sources, 'entity_field_definition')
    demand(
      /NOT\s+is_required\s+OR\s+scope\s*=\s*'object'/i.test(
        checkExpression(definition, 'entity_field_definition_required_scope_check')
      ),
      'is_required is not rejected for board_membership scope; a derived BRD2 membership would be unsatisfiable'
    )
    demand(
      /scope\s*=\s*'object'\s+OR\s+field_type\s*<>\s*'relation'/i.test(
        checkExpression(definition, 'entity_field_definition_board_relation_check')
      ),
      'a Board-local field may be relation-typed; a membership is not an object, so this needs a second relation framework'
    )
    demand(
      /scope\s*=\s*'object'\s+AND\s+board_id\s+IS\s+NULL/i.test(
        checkExpression(definition, 'entity_field_definition_scope_board_check')
      ),
      'object scope does not require a null board_id, so the two partial key indexes no longer partition the population'
    )
    demand(
      /is_system\s+AND\s+scope\s*=\s*'object'\s+AND\s+native_column\s+IS\s+NOT\s+NULL/i.test(
        checkExpression(definition, 'entity_field_definition_system_shape_check')
      ),
      'an adapter-projected field is not required to be object-scoped and to name its column'
    )
  }
)

check(
  'contract.the-bridge-is-extended-by-exactly-one-nullable-column',
  'object_ref and object_relationship each gain one nullable column and no parallel table',
  (sources) => {
    const registry = sources.files[`forward:${BRD3_MIGRATION_IDS[0]}`]
    demand(
      registry.addedColumns.length === 1 &&
        registry.addedColumns[0].table === 'public.object_ref' &&
        registry.addedColumns[0].column === 'entity_type_definition_id',
      `slice 1 adds [${registry.addedColumns.map((column) => `${column.table}.${column.column}`).join(', ')}] to existing tables; the contract names exactly object_ref.entity_type_definition_id`
    )
    const graph = sources.files[`forward:${BRD3_MIGRATION_IDS[2]}`]
    demand(
      graph.addedColumns.length === 1 &&
        graph.addedColumns[0].table === 'public.object_relationship' &&
        graph.addedColumns[0].column === 'entity_field_definition_id',
      `slice 3 adds [${graph.addedColumns.map((column) => `${column.table}.${column.column}`).join(', ')}] to existing tables; the contract names exactly object_relationship.entity_field_definition_id`
    )
    for (const forbidden of ['canonical_ref']) {
      for (const file of forwardFiles(sources)) {
        demand(
          !new RegExp(`\\b${forbidden}\\b`).test(file.ddl),
          `${file.id}: names ${forbidden}, which the frozen contract rejects because object_ref already carries UNIQUE (tenant_id, object_type, object_id)`
        )
      }
    }
  }
)

check(
  'contract.no-second-reference-or-relationship-framework-is-introduced',
  'no new table stands in for object_ref or object_relationship, and one catalogue row is seeded',
  (sources) => {
    for (const name of createdTableNames(sources)) {
      demand(
        !/object_ref|relationship/.test(name),
        `${name} is a parallel object-reference or relation table, which is the milestone binding non-goal`
      )
    }
    const catalogueSeeds = forwardFiles(sources).flatMap((file) =>
      file.inserts.filter((insert) => insert.target === 'public.relationship_type_definition')
    )
    demand(
      catalogueSeeds.length === 1 && catalogueSeeds[0].values.length === 1,
      `the global relationship catalogue is written ${catalogueSeeds.reduce((total, seed) => total + seed.values.length, 0)} times; BRD0 keeps it platform-admin writable and BRD3 seeds exactly one row`
    )
  }
)

check(
  'contract.every-file-opens-with-timeouts-and-a-preflight-and-closes-with-a-postcheck',
  'a contested run fails closed rather than waiting, and each migration re-asserts what it claimed',
  (sources) => {
    for (const fileId of BRD3_FORWARD_FILE_IDS) {
      const file = sources.files[fileId]
      demand(
        /SET\s+LOCAL\s+lock_timeout/i.test(file.ddl),
        `${fileId}: does not set a lock_timeout, so a contested run waits instead of failing closed`
      )
      demand(
        /SET\s+LOCAL\s+statement_timeout/i.test(file.ddl),
        `${fileId}: does not set a statement_timeout`
      )
    }
    for (const file of forwardFiles(sources)) {
      demand(
        file.doBlocks.some((block) => block.tag.endsWith('preflight')),
        `${file.id}: has no preflight block`
      )
      demand(
        file.doBlocks.some((block) => block.tag.endsWith('postcheck')),
        `${file.id}: has no postcheck block`
      )
    }
  }
)

check(
  'contract.the-uniqueness-and-cardinality-guards-are-the-reviewed-mechanism',
  'is_unique is an immediate constraint trigger and single cardinality is a deferred one',
  (sources) => {
    const fields = sources.files[`forward:${BRD3_MIGRATION_IDS[1]}`]
    const uniqueGuard = fields.triggers.find(
      (trigger) => trigger.name === 'entity_field_value_unique_guard'
    )
    demand(uniqueGuard !== undefined, 'slice 2 installs no is_unique guard')
    demand(
      uniqueGuard.constraintTrigger,
      'the is_unique guard is a plain trigger; a per-field partial unique index would mean DDL at tenant-write time, which is why it is a constraint trigger'
    )
    demand(
      !uniqueGuard.initiallyDeferred,
      'the is_unique guard is INITIALLY DEFERRED; the ordinary case must fail at the offending statement'
    )

    const graph = sources.files[`forward:${BRD3_MIGRATION_IDS[2]}`]
    const cardinality = graph.triggers.find(
      (trigger) => trigger.name === 'object_relationship_single_cardinality'
    )
    demand(cardinality !== undefined, 'slice 3 installs no single-cardinality guard')
    demand(
      cardinality.constraintTrigger && cardinality.initiallyDeferred,
      'the single-cardinality guard is not a DEFERRABLE INITIALLY DEFERRED constraint trigger; the governed replace path deactivates and activates inside one transaction, and an immediate count would see both'
    )
  }
)

/** Every check the static half of the BRD3 evidence contract runs. */
export const BRD3_MIGRATION_CONTRACT_CHECKS: readonly Brd3ContractCheck[] = Object.freeze(CHECKS)

export function runBrd3ContractCheck(
  checkId: string,
  sources: Brd3MigrationSources
): { ok: true } | { ok: false; message: string } {
  const found = BRD3_MIGRATION_CONTRACT_CHECKS.find((candidate) => candidate.id === checkId)
  if (!found) {
    throw new Error(`unknown BRD3 contract check: ${checkId}`)
  }
  try {
    found.run(sources)
    return { ok: true }
  } catch (error) {
    if (error instanceof Brd3ContractViolation) {
      return { ok: false, message: error.message }
    }
    throw error
  }
}
