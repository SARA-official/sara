import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const lifecycle = readFileSync(resolve(repositoryRoot, 'scripts/test-db/sara-test-db'), 'utf8')
const ciLifecycle = readFileSync(
  resolve(repositoryRoot, 'scripts/test-db/prepare-schema-v1-ci'),
  'utf8'
)
const packageManifest = JSON.parse(readFileSync(resolve(repositoryRoot, 'package.json'), 'utf8'))
const identityBootstrap = readFileSync(
  resolve(repositoryRoot, 'scripts/test-db/init/99-sara-test-identity.sql'),
  'utf8'
)
const schemaV1Smokes = readFileSync(
  resolve(repositoryRoot, 'scripts/test-db/run-schema-v1-smokes'),
  'utf8'
)
const migrationReadme = readFileSync(
  resolve(repositoryRoot, 'database/migrations/README.md'),
  'utf8'
)

test('Schema V1 is the default fresh disposable lifecycle', () => {
  assert.match(lifecycle, /local mode='schema-v1'/u)
  assert.match(lifecycle, /TEMPLATE_DATABASE="sara_test_rehearsal_template"/u)
  assert.doesNotMatch(lifecycle, /TEMPLATE_DATABASE="sara_test_template"/u)
  assert.match(lifecycle, /run_schema_v1_command "\$TEMPLATE_DATABASE" fresh/u)
  assert.match(lifecycle, /clone\s+compatibility alias for schema-v1/u)

  const buildTemplate = lifecycle.slice(
    lifecycle.indexOf('build_template() {'),
    lifecycle.indexOf('\nup() {')
  )
  assert.doesNotMatch(buildTemplate, /SCHEMA_SNAPSHOT|database\/forward/u)

  const governedCommand = lifecycle.slice(
    lifecycle.indexOf('run_schema_v1_command() ('),
    lifecycle.indexOf('\nassert_clone_snapshot_current() {')
  )
  assert.match(governedCommand, /assert_governed_database_identity "\$database"/u)
  assert.doesNotMatch(governedCommand, /assert_database_identity "\$database"/u)
})

test('Schema V1 lifecycle fails closed when its immutable package is absent', () => {
  const declarations = lifecycle.slice(0, lifecycle.indexOf('\ndie() {'))
  const prerequisites = lifecycle.slice(
    lifecycle.indexOf('assert_schema_v1_prerequisites() {'),
    lifecycle.indexOf('\nrun_schema_v1_command() (')
  )
  for (const path of [
    'database/schema-v1/manifest.json',
    'database/schema-v1/provenance.generated.json',
    'scripts/schema-v1/build-baseline-package.mjs',
    'platform-and-roles.sql',
    'schema.sql',
    'reference-seeds.sql',
    'verify.sql',
    'database/migrations',
  ]) {
    assert.match(`${declarations}\n${prerequisites}`, new RegExp(path.replaceAll('/', '\\/')))
  }
})

test('the checkout retains the canonical Flyway migration directory', () => {
  assert.match(migrationReadme, /only active continuation path/u)
  assert.match(
    migrationReadme,
    /V<14-digit UTC timestamp>__<lowercase_snake_case_description>\.sql/u
  )
  assert.match(migrationReadme, /immutable post-baseline product migrations/u)
})

test('Schema V1 bootstrap does not widen database CREATE privileges', () => {
  assert.doesNotMatch(lifecycle, /GRANT\s+CREATE\s+ON\s+DATABASE/iu)
})

test('migration executor proves test identity only through a narrow definer function', () => {
  assert.match(
    identityBootstrap,
    /FUNCTION sara_test_identity\.sara_test_prove_server_identity\(\)/u
  )
  const readinessMarker = identityBootstrap.indexOf('AS sara_private_identity_ready')
  const readinessGate = identityBootstrap.indexOf('\\if :sara_private_identity_ready')
  const publicSchemaRevoke = identityBootstrap.indexOf(
    'REVOKE ALL ON SCHEMA sara_test_identity FROM PUBLIC'
  )
  const executorSchemaGrant = identityBootstrap.indexOf(
    'GRANT USAGE ON SCHEMA sara_test_identity TO sara_migration_executor'
  )
  assert.notEqual(readinessMarker, -1, 'bootstrap must compute the executor readiness marker')
  assert.match(
    identityBootstrap.slice(readinessMarker),
    /AS sara_private_identity_ready[\s\S]*\\gset/u,
    'readiness marker must be captured for the psql conditional'
  )
  assert.notEqual(readinessGate, -1, 'bootstrap must apply the executor readiness gate')
  assert.ok(
    publicSchemaRevoke < readinessGate,
    'PUBLIC schema access must be revoked before the gate'
  )
  assert.ok(
    readinessGate < executorSchemaGrant,
    'executor schema access must be granted behind the gate'
  )
  assert.match(identityBootstrap, /SECURITY DEFINER/u)
  assert.match(identityBootstrap, /SET search_path = pg_catalog, pg_temp/u)
  assert.match(
    identityBootstrap,
    /REVOKE ALL ON FUNCTION sara_test_identity\.sara_test_prove_server_identity\(\)\s+FROM PUBLIC, postgres, anon, authenticated, service_role, sara_app/u
  )
  assert.match(
    identityBootstrap,
    /GRANT EXECUTE ON FUNCTION sara_test_identity\.sara_test_prove_server_identity\(\)\s+TO sara_migration_executor, supabase_admin/u
  )
  assert.doesNotMatch(
    identityBootstrap,
    /GRANT (?:USAGE ON SCHEMA sara_test_control|SELECT ON (?:TABLE )?sara_test_control\.server_identity)/u
  )
  assert.match(
    identityBootstrap,
    /FROM sara_test_control\.server_identity AS marker/u,
    'the definer body must use the schema-qualified private marker and cannot resolve a spoof'
  )
  assert.match(schemaV1Smokes, /node scripts\/test-db\/assert-test-identity-contract\.mjs/u)
})

test('isolated Fresh completes the external Supabase platform role contract', () => {
  const readinessGate = identityBootstrap.indexOf('\\if :sara_platform_ready')
  const platformMemberships = identityBootstrap.indexOf(
    'GRANT sara_app TO postgres WITH ADMIN OPTION'
  )
  assert.ok(readinessGate >= 0, 'platform role completion must use the proven readiness gate')
  assert.ok(
    platformMemberships > readinessGate,
    'platform memberships must be installed only after the pinned image is ready'
  )

  assert.match(
    identityBootstrap,
    /CREATE ROLE supabase_realtime_admin\s+NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE\s+NOINHERIT NOREPLICATION/u
  )
  assert.match(
    identityBootstrap,
    /ALTER ROLE supabase_realtime_admin\s+NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE\s+NOINHERIT NOREPLICATION/u
  )
  assert.match(
    identityBootstrap,
    /ALTER ROLE supabase_functions_admin\s+LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB CREATEROLE\s+NOINHERIT NOREPLICATION/u
  )
  assert.match(
    identityBootstrap.slice(readinessGate),
    /ALTER ROLE supabase_functions_admin SET search_path TO supabase_functions/u
  )
  assert.match(
    identityBootstrap.slice(platformMemberships),
    /GRANT supabase_functions_admin TO postgres;[\s\S]*GRANT supabase_realtime_admin TO postgres;/u
  )

  const postgresGrantor = identityBootstrap.indexOf('SET ROLE postgres;', platformMemberships)
  const postgresMembership = identityBootstrap.indexOf(
    'GRANT sara_app TO postgres;',
    postgresGrantor
  )
  const resetRole = identityBootstrap.indexOf('RESET ROLE;', postgresMembership)
  assert.ok(
    platformMemberships < postgresGrantor &&
      postgresGrantor < postgresMembership &&
      postgresMembership < resetRole,
    'Fresh must reproduce both reviewed grantors for the sara_app membership'
  )
})

test('active Schema V1 fixtures preserve the baseline privilege contract', () => {
  const hash = lifecycle.slice(
    lifecycle.indexOf('schema_hash() {'),
    lifecycle.indexOf('\nassert_schema_v1_prerequisites() {')
  )
  const buildTemplate = lifecycle.slice(
    lifecycle.indexOf('build_template() {'),
    lifecycle.indexOf('\nup() {')
  )
  const historicalMigrations = lifecycle.slice(
    lifecycle.indexOf('apply_repository_migrations() {'),
    lifecycle.indexOf('\nprepare_baseline_clone() {')
  )

  assert.doesNotMatch(hash, /FIXTURE_RUNTIME_GRANTS_SQL/u)
  assert.match(hash, /expected-history\.generated\.json/u)
  assert.match(hash, /generate-expected-history\.mjs/u)
  assert.match(hash, /SCHEMA_V1_PROVENANCE/u)
  assert.match(hash, /SCHEMA_V1_BASELINE_GENERATOR/u)
  assert.doesNotMatch(buildTemplate, /FIXTURE_RUNTIME_GRANTS_SQL/u)
  assert.doesNotMatch(ciLifecycle, /fixture-runtime-grants\.sql/u)
  assert.match(historicalMigrations, /FIXTURE_RUNTIME_GRANTS_SQL/u)
})

test('CI prepares truthful Upgrade restore roles through the canonical Schema V1 command', () => {
  const runtimeProof = ciLifecycle.indexOf('prove-disposable-runtime')
  const firstPsql = ciLifecycle.indexOf('psql "$DATABASE_URL"')
  assert.ok(runtimeProof >= 0 && runtimeProof < firstPsql)
  assert.match(ciLifecycle, /MODE" == 'prepare-adoption-restore'/u)
  assert.match(ciLifecycle, /node "\$REPOSITORY_ROOT\/scripts\/db-v1\/cli\.mjs" "\$MODE"/u)
  assert.match(ciLifecycle, /if \[\[ "\$MODE" == 'prepare-adoption-restore' \]\]; then\s+exit 0/u)
})

test('CI helper rejects the live port before executing any SQL', () => {
  const fakeBin = mkdtempSync(resolve(tmpdir(), 'sara-schema-v1-no-sql-'))
  const sqlMarker = resolve(fakeBin, 'psql-called')
  try {
    writeFileSync(
      resolve(fakeBin, 'psql'),
      `#!/usr/bin/env bash\nprintf called > "${sqlMarker}"\nexit 99\n`,
      { mode: 0o755 }
    )
    const result = spawnSync('bash', ['scripts/test-db/prepare-schema-v1-ci', 'fresh'], {
      cwd: repositoryRoot,
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${fakeBin}:${process.env.PATH}`,
        TEST_DATABASE_URL: 'postgresql://supabase_admin:never-used@127.0.0.1:54322/sara_test_ci',
        SARA_DB_V1_EXPECT_DATABASE: 'sara_test_ci',
        SARA_DB_V1_EXPECT_ROLE: 'supabase_admin',
        SARA_DB_V1_EXPECT_SERVER_ADDRESS: '127.0.0.1',
        SARA_DB_V1_EXPECT_SERVER_PORT: '5432',
        SARA_DB_V1_EXPECT_SYSTEM_IDENTIFIER: '123456789',
        SARA_DB_V1_EXPECT_DATABASE_OID: '16384',
      },
    })
    assert.notEqual(result.status, 0)
    assert.match(result.stderr, /DISPOSABLE_RUNTIME_REQUIRED/u)
    assert.throws(() => readFileSync(sqlMarker), /ENOENT/u)
  } finally {
    rmSync(fakeBin, { recursive: true, force: true })
  }
})

test('CI readiness bootstraps test-only platform objects before asserting them', () => {
  const prebootstrap = ciLifecycle.indexOf('prebootstrap_ready_sql=')
  const identityBootstrap = ciLifecycle.indexOf('99-sara-test-identity.sql', prebootstrap)
  const fullReadiness = ciLifecycle.indexOf('platform_ready_sql=', identityBootstrap)
  assert.ok(
    prebootstrap >= 0 && prebootstrap < identityBootstrap && identityBootstrap < fullReadiness
  )
  const prebootstrapSection = ciLifecycle.slice(prebootstrap, identityBootstrap)
  assert.match(prebootstrapSection, /auth\.users/u)
  assert.doesNotMatch(prebootstrapSection, /auth\.identities|storage\.buckets|auth\.jwt/u)
  const postbootstrapSection = ciLifecycle.slice(fullReadiness)
  assert.match(postbootstrapSection, /auth\.identities/u)
  assert.match(postbootstrapSection, /storage\.buckets/u)
  assert.match(postbootstrapSection, /auth\.jwt/u)
})

test('Upgrade requires an explicit isolated restored source and adopts only its clone', () => {
  const runCommand = lifecycle.slice(
    lifecycle.indexOf('run_command() ('),
    lifecycle.indexOf('\nstatus() {')
  )
  const prerequisite = runCommand.indexOf('[[ -n "${SARA_SCHEMA_V1_UPGRADE_SOURCE_DATABASE:-}" ]]')
  const start = runCommand.indexOf('  up "$profile"')
  const identity = runCommand.indexOf(
    'assert_governed_database_identity "$SARA_SCHEMA_V1_UPGRADE_SOURCE_DATABASE"'
  )
  const clone = runCommand.indexOf(
    'create_database_from "$SARA_SCHEMA_V1_UPGRADE_SOURCE_DATABASE" "$database"'
  )
  const adoption = runCommand.indexOf('run_schema_v1_command "$database" adopt-v1')
  assert.ok(prerequisite >= 0 && prerequisite < start)
  assert.ok(identity >= 0 && identity < clone)
  assert.ok(clone < adoption)
  assert.match(runCommand, /\^sara_test_restore_\[a-z0-9_\]\+\$/u)
  assert.doesNotMatch(runCommand.slice(identity, adoption), /database\/forward|SCHEMA_SNAPSHOT/u)
  assert.doesNotMatch(runCommand.slice(identity, adoption), /prepare_reviewed_live_clone/u)
})

test('Schema V1 run commands inherit the governed disposable verifier identity', () => {
  const environmentExport = lifecycle.slice(
    lifecycle.indexOf('export_schema_v1_runtime_environment() {'),
    lifecycle.indexOf('\nassert_clone_snapshot_current() {')
  )
  const runCommand = lifecycle.slice(
    lifecycle.indexOf('run_command() ('),
    lifecycle.indexOf('\nstatus() {')
  )

  assert.match(environmentExport, /assert_governed_database_identity "\$database"/u)
  assert.match(
    environmentExport,
    /database_url="postgresql:\/\/\$POSTGRES_USER@\$HOST_ADDRESS:\$HOST_PORT\/\$database"/u
  )
  assert.match(environmentExport, /psql -X "\$database_url"/u)
  assert.match(environmentExport, /SARA_DB_V1_DATABASE_URL="\$database_url"/u)
  assert.match(environmentExport, /SARA_DB_V1_DATABASE_PASSWORD_FILE="\$PASSWORD_FILE"/u)
  assert.match(environmentExport, /SARA_DB_V1_TARGET_CLASS='disposable'/u)
  assert.match(environmentExport, /SARA_DB_V1_EXPECT_SYSTEM_IDENTIFIER/u)
  assert.match(environmentExport, /SARA_DB_V1_EXPECT_DATABASE_OID/u)
  assert.match(environmentExport, /configure_disposable_executor_hba/u)
  assert.doesNotMatch(environmentExport, /read_mounted_password|:\$password@/u)
  assert.match(
    runCommand,
    /if \[\[ "\$mode" == 'schema-v1' \|\| "\$mode" == 'schema-v1-upgrade' \]\]; then[^]*export_schema_v1_runtime_environment "\$database"/u
  )
})

test('disposable Schema V1 runs install and prove the exact executor HBA boundary', () => {
  const start = lifecycle.indexOf('configure_disposable_executor_hba() {')
  const end = lifecycle.indexOf('\nassert_clone_snapshot_current() {', start)
  assert.ok(start >= 0 && end > start)
  const hba = lifecycle.slice(start, end)

  assert.match(hba, /assert_owned_container/u)
  assert.match(hba, /current_setting\('hba_file'\)/u)
  assert.match(hba, /local all sara_migration_executor reject/u)
  assert.match(hba, /host %s sara_migration_executor %s\/%s scram-sha-256/u)
  assert.match(hba, /host all sara_migration_executor 0\.0\.0\.0\/0 reject/u)
  assert.match(hba, /host all sara_migration_executor ::\/0 reject/u)
  assert.match(hba, /pg_reload_conf\(\)/u)
  assert.match(hba, /pg_hba_file_rules/u)
  assert.match(hba, /rule_number BETWEEN 1 AND 4/u)
  assert.doesNotMatch(hba, /db-forward-shared|hba-provision/u)
})

test('Schema V1 run credentials use one scrubbed ephemeral pgpass file', () => {
  const runCommand = lifecycle.slice(
    lifecycle.indexOf('run_command() ('),
    lifecycle.indexOf('\nstatus() {')
  )

  assert.match(
    runCommand,
    /schema_v1_pgpass="\$\(mktemp "\$STATE_ROOT\/schema-v1-run-pgpass\.XXXXXXXX"\)"/u
  )
  assert.match(runCommand, /export PGPASSFILE="\$schema_v1_pgpass"/u)
  assert.match(runCommand, /rm -f "\$schema_v1_pgpass"[^]*schema_v1_pgpass=''[^]*unset PGPASSFILE/u)
  assert.ok(
    runCommand.indexOf('unset password') >
      runCommand.indexOf('export PGPASSFILE="$schema_v1_pgpass"'),
    'the secret is available only until the ephemeral pgpass file is complete'
  )
  assert.doesNotMatch(runCommand, /(?:export\s+)?PGPASSWORD=/u)
})

test('private Upgrade restore stays inside the governed test-db lifecycle', () => {
  const preparation = lifecycle.slice(
    lifecycle.indexOf('prepare_upgrade_source() ('),
    lifecycle.indexOf('\nrun_command() (')
  )
  const preparedRoles = preparation.indexOf(
    'run_schema_v1_command "$database" prepare-adoption-restore'
  )
  const restore = preparation.indexOf('docker exec -i "$container_id" pg_restore')
  assert.ok(preparedRoles >= 0 && preparedRoles < restore)
  assert.match(preparation, /assert_owned_container/u)
  assert.match(preparation, /--exit-on-error --single-transaction/u)
  assert.doesNotMatch(preparation, /--no-owner|--no-privileges|\s-[Ox]\s/u)
  assert.match(preparation, /\^sara_test_restore_\[a-z0-9_\]\+\$/u)
})

test('the lifecycle script remains valid Bash', () => {
  execFileSync('bash', ['-n', 'scripts/test-db/sara-test-db'], {
    cwd: repositoryRoot,
    stdio: 'pipe',
  })
})

test('active database-backed package aliases use the Schema V1 disposable lifecycle', () => {
  for (const name of [
    'test-db:prove-logging-partition-rls',
    'db:integrity:prove-foreign-keys',
    'db:backup:prove-restore',
    'test:chat-invariants',
  ]) {
    assert.match(packageManifest.scripts[name], /test-db run --mode schema-v1/u)
    assert.doesNotMatch(packageManifest.scripts[name], /--mode (?:baseline|shared-forward)/u)
  }
})
