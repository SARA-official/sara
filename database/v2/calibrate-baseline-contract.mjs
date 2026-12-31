#!/usr/bin/env node

// Read-only calibration and executable verification for the reviewed Database v2
// baseline contract. This script never writes the contract it measures: its
// output is review evidence, not an "absorb whatever exists" generator.
//
// Run only through the isolated lifecycle. The fixture first proves the genuine
// historical `supabase_admin` function owner; the separate helper then invokes
// the production runProvision API. Calibration itself remains read-only:
//
//   pnpm test-db run --mode shared-forward --timeout 1200 -- \
//     bash -lc 'node scripts/test-db/prove-shared-forward-fixture.mjs && \
//       node scripts/test-db/provision-v2-adoption-baseline.mjs && \
//       node database/v2/calibrate-baseline-contract.mjs'

import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

import {
  TEST_DATABASE_IDENTITY,
  canonicalJson,
  validateDatabaseUrl,
} from '../../scripts/db-baseline/lib.mjs'
import {
  DEFAULT_V2_CONTRACT_PATH,
  compareUtf8Bytes,
  databaseSemanticsMeasurementSql,
  eventTriggerInventoryMeasurementSql,
  extensionInventoryMeasurementSql,
  functionAssertionSql,
  loadV2BaselineContract,
  publicSecurityInventoryMeasurementSql,
  v2BaselineAssertionSql,
} from '../../scripts/db-forward-shared/v2-contract.mjs'
import { MIGRATION_ADMIN_ROLE } from '../../scripts/db-forward-shared/role-contract.mjs'

// Anchor CommonJS resolution inside the workspace. The interrupted first
// calibration lived under /tmp and createRequire(import.meta.url) consequently
// could not resolve the workspace's pg package.
const require = createRequire(new URL('../../package.json', import.meta.url))
const { Client } = require('pg')

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const baselineManifestPath = resolve(repositoryRoot, 'database/baseline/manifest.json')

function fail(message) {
  throw new Error(message)
}

function assertEqual(label, observed, expected) {
  if (canonicalJson(observed) !== canonicalJson(expected)) {
    fail(
      `${label} differs from the reviewed contract\n` +
        `observed=${canonicalJson(observed)}\nexpected=${canonicalJson(expected)}`
    )
  }
}

function requiredEnvironment(name) {
  const value = process.env[name]
  if (typeof value !== 'string' || value === '') fail(`${name} is required`)
  return value
}

function constraintIdentities(entries) {
  return entries
    .map((entry) => `${entry.schema}.${entry.table}.${entry.constraint_name}`)
    .sort(compareUtf8Bytes)
}

function withoutPurpose(entry) {
  const measured = { ...entry }
  delete measured.purpose
  return measured
}

async function assertIsolatedIdentity(client) {
  const result = await client.query(`
    SELECT singleton, identity
    FROM public.sara_test_server_identity
    ORDER BY singleton
  `)
  if (
    result.rows.length !== 1 ||
    result.rows[0].singleton !== true ||
    result.rows[0].identity !== TEST_DATABASE_IDENTITY
  ) {
    fail('calibration target lacks the exact isolated test-server identity')
  }

  const forbidden = [
    'public.sara_database_baseline',
    'public.sara_schema_migration',
    'public.sara_db_v2_adoption',
    'public.sara_db_v2_migration',
  ]
  const relations = await client.query(
    `
      SELECT relation, to_regclass(relation) IS NOT NULL AS present
      FROM unnest($1::text[]) AS requested(relation)
      ORDER BY relation
    `,
    [forbidden]
  )
  const present = relations.rows.filter((row) => row.present).map((row) => row.relation)
  if (present.length > 0) {
    fail(`calibration target already carries a fresh/v2 ledger: ${present.join(', ')}`)
  }
}

async function measureFunctions(client, contract) {
  const observed = []
  for (const routine of contract.functions) {
    const result = await client.query(
      `
        SELECT language_record.lanname AS language,
               pg_catalog.pg_get_function_result(p.oid) AS result_type,
               p.prokind AS kind,
               p.proretset AS returns_set,
               p.prosecdef AS security_definer,
               p.proleakproof AS leakproof,
               p.proisstrict AS strict,
               p.provolatile AS volatility,
               p.proparallel AS parallel,
               owner.rolname AS owner,
               COALESCE(p.proconfig, ARRAY[]::text[]) AS config,
               (
                 SELECT COALESCE(
                   jsonb_agg(
                     jsonb_build_object(
                       'grantor', pg_catalog.pg_get_userbyid(expanded_acl.grantor),
                       'grantee', CASE
                         WHEN expanded_acl.grantee = 0 THEN 'PUBLIC'
                         ELSE pg_catalog.pg_get_userbyid(expanded_acl.grantee)
                       END,
                       'privilege', expanded_acl.privilege_type,
                       'grantable', expanded_acl.is_grantable
                     )
                     ORDER BY
                       CASE
                         WHEN expanded_acl.grantee = 0 THEN 'PUBLIC'
                         ELSE pg_catalog.pg_get_userbyid(expanded_acl.grantee)
                       END,
                       pg_catalog.pg_get_userbyid(expanded_acl.grantor),
                       expanded_acl.privilege_type,
                       expanded_acl.is_grantable
                   ),
                   '[]'::jsonb
                 )
                 FROM pg_catalog.aclexplode(
                   COALESCE(p.proacl, pg_catalog.acldefault('f'::"char", p.proowner))
                 ) AS expanded_acl
               ) AS execute_acl,
               pg_catalog.encode(
                 pg_catalog.sha256(
                   pg_catalog.convert_to(pg_catalog.pg_get_functiondef(p.oid), 'UTF8')
                 ),
                 'hex'
               ) AS definition_sha256
        FROM pg_catalog.pg_proc p
        JOIN pg_catalog.pg_roles owner ON owner.oid = p.proowner
        JOIN pg_catalog.pg_language language_record ON language_record.oid = p.prolang
        WHERE p.oid = to_regprocedure($1)
      `,
      [routine.identity]
    )
    if (result.rows.length !== 1) fail(`contracted function is absent: ${routine.identity}`)
    observed.push({ identity: routine.identity, ...result.rows[0] })
  }
  return observed
}

function preV2FunctionMeasurement(routine) {
  const expected = withoutPurpose(routine)
  expected.definition_sha256 = routine.definition_sha256.pre_v2
  return expected
}

async function measureReferenceSeeds(client, contract) {
  const observed = []
  for (const table of contract.reference_seeds.tables) {
    const relation = `${table.schema}.${table.name}`
    const columns = await client.query(
      `
        SELECT a.attname AS name,
               pg_catalog.format_type(a.atttypid, a.atttypmod) AS type
        FROM pg_catalog.pg_attribute a
        WHERE a.attrelid = to_regclass($1)
          AND a.attname = ANY($2::text[])
          AND a.attnum > 0
          AND NOT a.attisdropped
        ORDER BY a.attname
      `,
      [relation, table.identity_columns.map((column) => column.name)]
    )
    assertEqual(
      `${relation} identity columns`,
      columns.rows,
      [...table.identity_columns].sort((left, right) => compareUtf8Bytes(left.name, right.name))
    )
    const count = await client.query(`SELECT count(*)::int AS row_count FROM ${relation}`)
    const rowCount = count.rows[0].row_count
    if (rowCount < table.reviewed_row_count) {
      fail(
        `${relation} contains ${rowCount} rows, below reviewed minimum ${table.reviewed_row_count}`
      )
    }
    observed.push({
      relation,
      natural_key: table.natural_key,
      reviewed_minimum: table.reviewed_row_count,
      observed_row_count: rowCount,
    })
  }
  return observed
}

export async function calibrateV2BaselineContract({
  databaseUrl = process.env.TEST_DATABASE_URL,
  contractPath = DEFAULT_V2_CONTRACT_PATH,
} = {}) {
  if (process.env.SARA_INTEGRATION_TESTS !== '1') {
    fail('SARA_INTEGRATION_TESTS=1 is required')
  }
  const target = validateDatabaseUrl(databaseUrl)
  const baselineManifest = JSON.parse(readFileSync(baselineManifestPath, 'utf8'))
  const { contract, sha256: contractSha256 } = loadV2BaselineContract({
    rootPath: repositoryRoot,
    contractPath,
    baselineManifestSha256: baselineManifest.sha256,
    // Calibration is the sole workflow allowed to measure a candidate before
    // its separately reviewed digest pin is advanced.
    approvedContractSha256: null,
  })
  const observedImage = requiredEnvironment('SARA_TEST_POSTGRES_IMAGE')
  if (observedImage !== contract.reviewed_against.image.image) {
    fail('isolated PostgreSQL image differs from the contract review image')
  }

  const client = new Client({
    connectionString: databaseUrl,
    application_name: 'sara-db-v2-contract-calibration',
    connectionTimeoutMillis: 10_000,
    query_timeout: 120_000,
  })
  await client.connect()
  try {
    await assertIsolatedIdentity(client)

    const version = (await client.query(`SELECT current_setting('server_version_num') AS value`))
      .rows[0].value
    if (version !== contract.reviewed_against.image.server_version_num) {
      fail(`server_version_num ${version} differs from the reviewed contract`)
    }

    const databaseSemantics = (await client.query(databaseSemanticsMeasurementSql())).rows[0]
      ?.database_semantics
    assertEqual('database semantics', databaseSemantics, contract.database)

    const extensions = (await client.query(extensionInventoryMeasurementSql())).rows
    assertEqual('extension inventory', extensions, contract.extensions)

    const eventTriggers = (await client.query(eventTriggerInventoryMeasurementSql())).rows
    assertEqual('event-trigger inventory', eventTriggers, contract.event_triggers)

    const roleNames = contract.roles.required_runtime_roles.map((role) => role.rolname)
    const runtimeRoles = (
      await client.query(
        `
          SELECT rolname, rolcanlogin, rolsuper, rolbypassrls, rolcreatedb,
                 rolcreaterole, rolinherit, rolreplication
          FROM pg_catalog.pg_roles
          WHERE rolname = ANY($1::text[])
          ORDER BY rolname
        `,
        [roleNames]
      )
    ).rows
    assertEqual(
      'runtime-role inventory',
      runtimeRoles,
      contract.roles.required_runtime_roles
        .map(withoutPurpose)
        .sort((left, right) => compareUtf8Bytes(left.rolname, right.rolname))
    )

    const functions = await measureFunctions(client, contract)
    assertEqual('function inventory', functions, contract.functions.map(preV2FunctionMeasurement))

    const relationNames = contract.rls.relations.map(
      (relation) => `${relation.schema}.${relation.name}`
    )
    const rlsRelations = (
      await client.query(
        `
          SELECT n.nspname AS schema, c.relname AS name, owner.rolname AS owner,
                 c.relrowsecurity AS enabled, c.relforcerowsecurity AS forced
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          JOIN pg_catalog.pg_roles owner ON owner.oid = c.relowner
          WHERE n.nspname || '.' || c.relname = ANY($1::text[])
          ORDER BY n.nspname, c.relname
        `,
        [relationNames]
      )
    ).rows
    assertEqual('contracted RLS relations', rlsRelations, contract.rls.relations)

    const policies = (
      await client.query(
        `
          SELECT n.nspname AS schema, c.relname AS relation, p.polname AS name,
                 p.polcmd AS command, p.polpermissive AS permissive,
                 ARRAY(
                   SELECT COALESCE(role.rolname::text, 'public')
                   FROM unnest(p.polroles) AS policy_role(role_oid)
                   LEFT JOIN pg_catalog.pg_roles role ON role.oid = policy_role.role_oid
                   ORDER BY COALESCE(role.rolname::text, 'public')
                 ) AS roles,
                 pg_catalog.pg_get_expr(p.polqual, p.polrelid, TRUE) AS "using",
                 pg_catalog.pg_get_expr(p.polwithcheck, p.polrelid, TRUE) AS with_check
          FROM pg_catalog.pg_policy p
          JOIN pg_catalog.pg_class c ON c.oid = p.polrelid
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname || '.' || c.relname = ANY($1::text[])
          ORDER BY n.nspname, c.relname, p.polname
        `,
        [relationNames]
      )
    ).rows
    assertEqual('contracted RLS policy inventory', policies, contract.rls.policies)

    const referenceSeeds = await measureReferenceSeeds(client, contract)

    await client.query(`SET ROLE ${MIGRATION_ADMIN_ROLE}`)
    let securityInventory
    try {
      securityInventory = (await client.query(publicSecurityInventoryMeasurementSql())).rows[0]
    } finally {
      await client.query('RESET ROLE')
    }
    const measuredSecurityInventory = {
      schema_acl: {
        count: Number(securityInventory.schema_acl_count),
        sha256: securityInventory.schema_acl_sha256,
      },
      relations: {
        count: Number(securityInventory.relation_count),
        sha256: securityInventory.relation_sha256,
      },
      policies: {
        count: Number(securityInventory.policy_count),
        sha256: securityInventory.policy_sha256,
      },
      function_acls: {
        count: Number(securityInventory.function_acl_count),
        sha256: securityInventory.function_acl_sha256,
      },
    }
    assertEqual('complete public security inventory', measuredSecurityInventory, {
      schema_acl: contract.security_inventory.schema_acl,
      relations: contract.security_inventory.relations,
      policies: contract.security_inventory.policies,
      function_acls: contract.security_inventory.function_acls,
    })

    const notValid = (
      await client.query(`
        SELECT n.nspname AS schema, c.relname AS table, con.conname AS constraint_name
        FROM pg_catalog.pg_constraint con
        JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE con.contype IN ('f', 'c')
          AND NOT con.convalidated
          AND n.nspname = 'public'
        ORDER BY n.nspname, c.relname, con.conname
      `)
    ).rows
    assertEqual(
      'NOT VALID constraint inventory',
      constraintIdentities(notValid),
      constraintIdentities(contract.constraints.accepted_not_valid)
    )

    const disabled = (
      await client.query(`
        SELECT n.nspname AS schema, c.relname AS table, con.conname AS constraint_name
        FROM pg_catalog.pg_constraint con
        JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
        JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
        WHERE con.contype = 'f'
          AND n.nspname = 'public'
          AND EXISTS (
            SELECT 1 FROM pg_catalog.pg_trigger t
            WHERE t.tgconstraint = con.oid
              AND t.tgenabled NOT IN ('O', 'A')
          )
        ORDER BY n.nspname, c.relname, con.conname
      `)
    ).rows
    assertEqual(
      'disabled foreign-key inventory',
      constraintIdentities(disabled),
      constraintIdentities(contract.constraints.accepted_disabled_enforcement)
    )

    const foreignKeyCount = Number(
      (
        await client.query(`
          SELECT count(*)::int AS value
          FROM pg_catalog.pg_constraint con
          JOIN pg_catalog.pg_class c ON c.oid = con.conrelid
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE con.contype = 'f' AND n.nspname = 'public'
        `)
      ).rows[0].value
    )
    if (foreignKeyCount !== contract.integrity.expected_public_fk_constraints) {
      fail(
        `public foreign-key count ${foreignKeyCount} differs from reviewed ` +
          `${contract.integrity.expected_public_fk_constraints}`
      )
    }

    // Execute the same catalog and bounded-count assertion adoption will use.
    await client.query('BEGIN')
    try {
      await client.query(v2BaselineAssertionSql(contract))
    } finally {
      await client.query('ROLLBACK').catch(() => {})
    }

    const transitionedFunction = contract.functions.find(
      (routine) => routine.definition_sha256.after_migrations.length > 0
    )
    if (!transitionedFunction) fail('contract has no reviewed post-v2 function definition')
    const transition = transitionedFunction.definition_sha256.after_migrations[0]
    const migrationSql = readFileSync(
      resolve(repositoryRoot, `database/forward/migrations/${transition.migration_id}.sql`),
      'utf8'
    )
    await client.query('BEGIN')
    try {
      await client.query('SET LOCAL ROLE sara_rls_definer')
      await client.query(migrationSql)
      await client.query('RESET ROLE')
      await client.query('SET LOCAL ROLE sara_migration_admin')
      await client.query(
        'CREATE TABLE public.sara_db_v2_migration (' +
          'migration_id TEXT PRIMARY KEY, sql_sha256 TEXT NOT NULL)'
      )
      await client.query(
        'INSERT INTO public.sara_db_v2_migration (migration_id, sql_sha256) VALUES ($1, $2)',
        [transition.migration_id, transition.migration_sha256]
      )
      await client.query('RESET ROLE')
      await client.query(functionAssertionSql(contract))
    } finally {
      await client.query('ROLLBACK').catch(() => {})
    }

    return {
      schema: 'sara.db-v2-isolated-calibration.v1',
      passed: true,
      target,
      image: observedImage,
      server_version_num: version,
      baseline_contract_sha256: contractSha256,
      pre_v2_migrations: contract.reviewed_against.pre_v2_migrations.map(
        (migration) => migration.id
      ),
      reference_seeds: referenceSeeds,
      public_fk_constraints: foreignKeyCount,
      accepted_not_valid_constraints: notValid.length,
      accepted_disabled_enforcement: disabled.length,
      security_inventory: measuredSecurityInventory,
      reviewed_post_definition: {
        identity: transitionedFunction.identity,
        migration_id: transition.migration_id,
        sha256: transition.sha256,
      },
    }
  } finally {
    await client.end().catch(() => {})
  }
}

async function main() {
  const result = await calibrateV2BaselineContract()
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    process.stderr.write(`[db-v2-calibration] ERROR: ${error.message}\n`)
    process.exitCode = 1
  })
}
