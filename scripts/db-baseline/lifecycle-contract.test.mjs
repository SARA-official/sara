import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import test from 'node:test'

const lifecyclePath = 'scripts/test-db/sara-test-db'
const lifecycle = readFileSync(lifecyclePath, 'utf8')
const runner = readFileSync('scripts/db-baseline/runner.mjs', 'utf8')
const cli = readFileSync('scripts/db-baseline/cli.mjs', 'utf8')

function shellFunction(name, nextName) {
  const start = lifecycle.indexOf(`${name}() {`)
  const end = lifecycle.indexOf(`\n${nextName}() {`, start)
  assert.notEqual(start, -1, `missing shell function ${name}`)
  assert.notEqual(end, -1, `missing shell function boundary after ${name}`)
  return lifecycle.slice(start, end)
}

test('test-database lifecycle remains valid shell without executing it', () => {
  const result = spawnSync('bash', ['-n', lifecyclePath], {
    encoding: 'utf8',
    timeout: 10_000,
  })
  assert.equal(result.status, 0, result.stderr)
  assert.equal(result.stdout, '')
})

test('baseline preparation proves and preserves one marker before dropping clone-only public', () => {
  const body = shellFunction('prepare_baseline_clone', 'apply_canonical_baseline')
  assert.match(body, /^\s*prepare_baseline_clone\(\) \{/)
  assert.match(body, /\^sara_test_rehearsal_\[a-z0-9_\]\+\$/)
  assert.match(body, /BEGIN;/)
  assert.match(body, /observed_count <> 1/)
  assert.match(body, /observed_singleton IS DISTINCT FROM TRUE/)
  assert.match(body, /observed_identity <> 'sara-local-postgres-test-v1'/)
  assert.match(body, /CREATE SCHEMA sara_test_control AUTHORIZATION supabase_admin;/)
  assert.match(body, /CREATE TABLE sara_test_control\.server_identity/)
  assert.match(
    body,
    /INSERT INTO sara_test_control\.server_identity[\s\S]*FROM public\.sara_test_server_identity;/
  )
  assert.match(
    body,
    /REVOKE ALL ON SCHEMA sara_test_control[\s\S]*PUBLIC, anon, authenticated, sara_app;/
  )
  assert.match(
    body,
    /REVOKE ALL ON TABLE sara_test_control\.server_identity[\s\S]*PUBLIC, anon, authenticated, sara_app;/
  )
  const markerProof = body.indexOf('observed_count <> 1')
  const singletonProof = body.indexOf('observed_singleton IS DISTINCT FROM TRUE')
  const controlCopy = body.indexOf('INSERT INTO sara_test_control.server_identity')
  const publicDrop = body.indexOf('DROP SCHEMA public CASCADE;')
  const commit = body.indexOf('COMMIT;')
  assert.ok(markerProof < controlCopy)
  assert.ok(singletonProof < controlCopy)
  assert.ok(controlCopy < publicDrop)
  assert.ok(publicDrop < commit)
  assert.doesNotMatch(body, /DROP (?:DATABASE|SCHEMA) (?!public\b)/)
})

test('baseline runner receives URL only through its named child environment and fixtures follow success', () => {
  const body = shellFunction('apply_canonical_baseline', 'build_template')
  assert.match(body, /SARA_BASELINE_DATABASE_URL="\$baseline_url"/)
  assert.match(body, /node "\$BASELINE_RUNNER" run/)
  assert.match(body, /--baseline-manifest "\$BASELINE_MANIFEST"/)
  assert.match(body, /--forward-manifest "\$FORWARD_MANIFEST"/)
  assert.doesNotMatch(body, /--database-url/)
  const runnerCall = body.indexOf('node "$BASELINE_RUNNER" run')
  const identity = body.indexOf('apply_sql_file "$database" "$IDENTITY_SQL"')
  const fixtures = body.indexOf('apply_sql_file "$database" "$FIXTURES_SQL"')
  assert.ok(runnerCall < identity)
  assert.ok(identity < fixtures)
  assert.doesNotMatch(body, /FIXTURE_RUNTIME_GRANTS_SQL/)
})

test('Schema V1 is active while historical lifecycle branches remain explicit archives', () => {
  assert.match(
    lifecycle,
    /run mode must be schema-v1, schema-v1-upgrade, clone, migration, baseline, or shared-forward/
  )
  assert.match(lifecycle, /local mode='schema-v1'/)
  assert.match(lifecycle, /if \[\[ "\$mode" == 'schema-v1' \|\| "\$mode" == 'clone' \]\]; then/)
  assert.match(lifecycle, /run_schema_v1_command "\$TEMPLATE_DATABASE" fresh/)
  assert.match(lifecycle, /elif \[\[ "\$mode" == 'schema-v1-upgrade' \]\]; then/)
  assert.match(lifecycle, /SARA_SCHEMA_V1_UPGRADE_SOURCE_DATABASE is required/)
  assert.match(lifecycle, /run_schema_v1_command "\$database" adopt-v1/)
  assert.match(lifecycle, /elif \[\[ "\$mode" == 'migration' \]\]; then/)
  // Archived branches stay explicit so no new mode can silently inherit one.
  assert.match(lifecycle, /elif \[\[ "\$mode" == 'shared-forward' \]\]; then/)
  assert.match(lifecycle, /build_shared_forward_fixture "\$database"/)
  assert.match(lifecycle, /apply_repository_migrations "\$database"/)
  assert.match(
    lifecycle,
    /assert_database_identity "\$database"\s+prepare_baseline_clone "\$database"\s+apply_canonical_baseline "\$database"/
  )
  assert.match(lifecycle, /trap 'cleanup_run' EXIT/)
  assert.match(lifecycle, /drop_database "\$database"/)
  assert.match(lifecycle, /LIVE_HOST_PORT="54322"/)
  assert.doesNotMatch(lifecycle, /supabase_db_web/)
})

test('runner imports pg lazily and executable CLI exposes no URL option', () => {
  assert.doesNotMatch(runner, /^import .* from ['"]pg['"]/m)
  const validation = runner.indexOf('loadValidatedPackage({')
  const clientFactory = runner.indexOf('const client = await createClient')
  assert.ok(validation >= 0 && validation < clientFactory)
  assert.match(runner, /await import\('pg'\)/)

  const runUsage = cli.match(/SARA_BASELINE_DATABASE_URL=<isolated-url>[^\n]+/)
  assert.ok(runUsage)
  assert.doesNotMatch(runUsage[0], /--database-url/)
})
