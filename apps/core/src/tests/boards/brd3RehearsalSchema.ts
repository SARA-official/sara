import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { resolve } from 'node:path'
import { sql, type Kysely } from 'kysely'

import type { Database } from '../../config/database'

/**
 * Seed a disposable rehearsal database with the BRD3 tables, from E07's own migration files.
 *
 * ## Why this exists at all
 *
 * The BRD4 Query Engine compiler reads `entity_field_value`. That table is defined by three
 * migrations that are not in `database/migrations/` yet: they live on the unmerged an internal task branch
 * `feat/ai-e07-brd3-migration-prep`. Phase 2 is explicitly buildable and testable ahead of that
 * PR landing, against a disposable rehearsal database seeded from the PR's own files — the same
 * pattern E08 Phase B used. So this helper reads the real migration SQL rather than re-declaring a
 * convenient subset of the schema, which would let the compiler be proven against a table shape
 * nobody is going to ship.
 *
 * ## Where the files come from, in order
 *
 * 1. `database/migrations/*brd3*.sql` — once an internal task lands, this is the only source used, and
 *    this helper becomes a thin wrapper over the committed files. Nothing here needs changing at
 *    that point.
 * 2. `git show <BRD3_SOURCE_REF>:database/migrations/<file>` — while the PR is open. The ref is
 *    overridable through `SARA_BRD3_SOURCE_REF` so a CI runner or a later branch rename does not
 *    need this file edited.
 *
 * If neither source is reachable the caller gets a thrown error naming the exact external step,
 * not a silently skipped suite that would read as a pass.
 *
 * ## The one thing that is not executed verbatim
 *
 * Each migration ends with a `DO $brd3_NN_postcheck$ … $brd3_NN_postcheck$;` block. Those blocks
 * verify the *governed environment's* grant surface — that no `anon`, `authenticated`,
 * `service_role` or `PUBLIC` privilege exists on a new relation. They are stripped here, because
 * the disposable Supabase image carries an `ALTER DEFAULT PRIVILEGES … FOR ROLE postgres` entry in
 * `public` granting `service_role`, which SARA's own Schema V1 baseline
 * (`database/schema-v1/platform-and-roles.sql`) does not create and which the governed Flyway path
 * (`flyway.initSql=SET ROLE sara_migration_admin`) does not reproduce. Measured on 2026-09-19:
 * applying brd3_02 directly through psql on a `pnpm test-db run --mode schema-v1` database fails
 * with `BRD3 typed fields postcheck failed: a browser or platform role can reach a new BRD3
 * relation`, and the six new relations carry `service_role=arwdDxtm/sara_migration_admin`.
 *
 * Stripping the postchecks is therefore a statement about the harness, not about the migration:
 * everything that defines the table *shape* — columns, constraints, indexes, RLS, policies,
 * triggers, comments — runs verbatim. Proving the grant surface is 's own job on the
 * governed path and is deliberately not restated here.
 *
 * ## The one thing that is prepended
 *
 * Each file runs after `SET CONSTRAINTS ALL IMMEDIATE`, because the rehearsal replays BRD3 onto a
 * database that is already at the migration head, and the governed path never does. Since
 * `V20260924220000__board_query_epoch.sql`, `entity_type_definition` carries the constraint
 * trigger `board_query_epoch_bump`, DEFERRABLE INITIALLY DEFERRED. The Schema V1 test template
 * holds fixture tenants, so brd3_01's native seed inserts `entity_type_definition` rows and
 * queues one deferred event per row; the same file's later
 * `ALTER TABLE public.entity_type_definition FORCE ROW LEVEL SECURITY` then fails with
 * `cannot ALTER TABLE "entity_type_definition" because it has pending trigger events` (measured
 * 2026-09-25). On the governed path brd3_01 runs before that trigger exists, so no event is ever
 * pending there. Firing deferred triggers at the end of each statement restores exactly that
 * precondition; it changes when the epoch bump runs, not what the migration does.
 */

/** Prepended to every replayed file; see "The one thing that is prepended" above. */
export const BRD3_REHEARSAL_PRELUDE = 'SET CONSTRAINTS ALL IMMEDIATE;\n'

/** The branch carrying 's migrations while it is unmerged. */
export const BRD3_SOURCE_REF_DEFAULT = 'origin/feat/ai-e07-brd3-migration-prep'

/** The eight BRD3 relations, in the same order `EntitySchemaService.ts` censuses them. */
export const BRD3_TABLES_V1 = [
  'entity_type_definition',
  'custom_entity_record',
  'entity_field_definition',
  'entity_field_option',
  'entity_field_value',
  'entity_field_value_option',
  'board_membership_field_value',
  'board_membership_field_value_option',
] as const

function repositoryRoot(): string {
  // apps/core/src/tests/boards → repository root
  return resolve(__dirname, '../../../../..')
}

/** `DO $brd3_NN_postcheck$ … $brd3_NN_postcheck$;`, removed by its own dollar-quote tag. */
export function stripBrd3Postchecks(migrationSql: string): string {
  return migrationSql.replace(
    /DO \$(brd3_[a-z0-9_]*postcheck)\$[\s\S]*?\$\1\$\s*;/g,
    '-- postcheck block omitted by the rehearsal harness; see brd3RehearsalSchema.ts\n'
  )
}

interface Brd3MigrationSource {
  readonly origin: 'database/migrations' | 'git-show'
  readonly ref: string | null
  readonly files: readonly { readonly name: string; readonly sql: string }[]
}

export function loadBrd3Migrations(): Brd3MigrationSource {
  const root = repositoryRoot()
  // Folded into the 2026-10-05 Schema V1 baseline; the BRD3 files are read from the archive.
  const committedDirectory = resolve(
    root,
    'database/archive/schema-v1-folded-2026-10-05/migrations'
  )
  if (existsSync(committedDirectory)) {
    const committed = readdirSync(committedDirectory)
      .filter((name) => name.includes('brd3') && name.endsWith('.sql'))
      .sort()
    if (committed.length > 0) {
      return {
        origin: 'database/migrations',
        ref: null,
        files: committed.map((name) => ({
          name,
          sql: readFileSync(resolve(committedDirectory, name), 'utf8'),
        })),
      }
    }
  }

  const ref = process.env.SARA_BRD3_SOURCE_REF?.trim() || BRD3_SOURCE_REF_DEFAULT
  let listing: string
  try {
    listing = execFileSync(
      'git',
      ['ls-tree', '-r', ref, '--name-only', '--', 'database/migrations'],
      { cwd: root, encoding: 'utf8' }
    )
  } catch (error) {
    throw new Error(
      `The BRD3 tables are not in database/migrations/ and ${ref} is not reachable from this checkout, so the Query Engine rehearsal database cannot be seeded. External step: fetch the branch (git fetch origin feat/ai-e07-brd3-migration-prep) or set SARA_BRD3_SOURCE_REF to a ref that carries the three brd3_* migrations. Underlying error: ${
        error instanceof Error ? error.message : String(error)
      }`
    )
  }

  const names = listing
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line.includes('brd3') && line.endsWith('.sql'))
    .sort()
  if (names.length === 0) {
    throw new Error(`${ref} carries no brd3_* migration under database/migrations/.`)
  }

  return {
    origin: 'git-show',
    ref,
    files: names.map((path) => ({
      name: path.split('/').pop() as string,
      sql: execFileSync('git', ['show', `${ref}:${path}`], {
        cwd: root,
        encoding: 'utf8',
        maxBuffer: 32 * 1024 * 1024,
      }),
    })),
  }
}

/**
 * Apply the BRD3 tables to a disposable database, idempotently.
 *
 * The migrations themselves are `CREATE TABLE IF NOT EXISTS` / `pg_constraint`-guarded throughout
 * (their own header says so), so a second call on the same database is a no-op.
 */
export async function applyBrd3RehearsalSchema(
  db: Kysely<Database>
): Promise<{ origin: string; ref: string | null; applied: readonly string[] }> {
  const source = loadBrd3Migrations()
  const applied: string[] = []
  for (const file of source.files) {
    await sql.raw(BRD3_REHEARSAL_PRELUDE + stripBrd3Postchecks(file.sql)).execute(db)
    applied.push(file.name)
  }

  const census = await sql<{ present: number }>`
    SELECT count(*)::int AS present
      FROM unnest(${sql.lit(`{${BRD3_TABLES_V1.join(',')}}`)}::text[]) AS expected(name)
     WHERE to_regclass('public.' || expected.name) IS NOT NULL
  `.execute(db)
  const present = census.rows[0]?.present ?? 0
  if (present !== BRD3_TABLES_V1.length) {
    throw new Error(
      `The BRD3 rehearsal seed applied ${applied.length} migration(s) but only ${present} of ${BRD3_TABLES_V1.length} relations exist.`
    )
  }

  return { origin: source.origin, ref: source.ref, applied }
}
