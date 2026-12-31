import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { spawn } from 'node:child_process'
import { cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import pg from 'pg'

import { computeFlywayHistorySha256 } from './lib.mjs'

const { Client } = pg
const REPOSITORY_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const ENABLED = process.env.SARA_DB_V1_REAL_MIGRATION_INTEGRATION === '1'
const FIRST_VERSION = '99991231235958'
const SECOND_VERSION = '99991231235959'

const run = ({ args, cwd, environment = process.env }) =>
  new Promise((resolvePromise) => {
    const child = spawn(args[0], args.slice(1), {
      cwd,
      env: environment,
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    let stdout = ''
    let stderr = ''
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      stdout += chunk
    })
    child.stderr.on('data', (chunk) => {
      stderr += chunk
    })
    child.once('error', (error) => {
      resolvePromise({ code: null, error, stderr, stdout })
    })
    child.once('exit', (code, signal) => {
      resolvePromise({ code, error: null, signal, stderr, stdout })
    })
  })

const assertSucceeded = (result, label) => {
  assert.equal(
    result.code,
    0,
    `${label} failed (${result.signal ?? result.code}): ${result.stderr.slice(-2_000)}`
  )
  assert.equal(result.error, null, `${label} could not start`)
}

const migrationFile = (root, version, description) =>
  join(root, `database/migrations/V${version}__${description}.sql`)

const generateExpectedHistory = async (root) => {
  const result = await run({
    args: [process.execPath, 'scripts/db-v1/generate-expected-history.mjs', '--write'],
    cwd: root,
  })
  assertSucceeded(result, 'expected-history generation')
}

const queryAsMigrationAdmin = async (client, sql) => {
  await client.query('SET ROLE sara_migration_admin')
  try {
    return await client.query(sql)
  } finally {
    await client.query('RESET ROLE')
  }
}

test(
  'governed disposable Flyway applies once, rejects drift/failure, and serializes concurrency',
  {
    skip: ENABLED
      ? false
      : 'run through pnpm db:v1:test:integration inside the governed test-db lifecycle',
    timeout: 20 * 60 * 1_000,
  },
  async () => {
    const adminUrl = process.env.SARA_TEST_ADMIN_DATABASE_URL
    assert.match(adminUrl ?? '', /^postgresql:\/\//u)
    assert.equal(process.env.SARA_TEST_DATABASE_IDENTITY, 'sara-local-postgres-test-v1')
    assert.match(process.env.SARA_TEST_CONTAINER_ID ?? '', /^[0-9a-f]{64}$/u)
    assert.equal(process.env.SARA_TEST_HOST_ADDRESS, '127.0.0.1')
    assert.equal(process.env.SARA_TEST_HOST_PORT, '25432')

    const temporaryRoot = await mkdtemp(join(tmpdir(), 'sara-db-v1-flyway-integration-'))
    const admin = new Client({
      application_name: 'sara-db-v1-real-migration-integration-admin',
      connectionString: adminUrl,
    })
    const executorPassword = randomBytes(32).toString('hex')
    await admin.connect()
    try {
      // Link-and-read only: installing through this link would rewrite the checkout store.
      await symlink(join(REPOSITORY_ROOT, 'node_modules'), join(temporaryRoot, 'node_modules'))
      await mkdir(join(temporaryRoot, 'scripts/schema-v1'), { recursive: true })
      await Promise.all([
        cp(join(REPOSITORY_ROOT, 'database/schema-v1'), join(temporaryRoot, 'database/schema-v1'), {
          recursive: true,
        }),
        cp(
          join(REPOSITORY_ROOT, 'database/migrations'),
          join(temporaryRoot, 'database/migrations'),
          {
            recursive: true,
          }
        ),
        cp(join(REPOSITORY_ROOT, 'scripts/db-v1'), join(temporaryRoot, 'scripts/db-v1'), {
          recursive: true,
        }),
        cp(
          join(REPOSITORY_ROOT, 'scripts/schema-v1/compare-data-evidence.mjs'),
          join(temporaryRoot, 'scripts/schema-v1/compare-data-evidence.mjs')
        ),
      ])

      const identity = await admin.query(`
        SELECT current_database()::text AS database_name,
               database_record.oid::text AS database_oid,
               pg_catalog.inet_server_addr()::text AS server_address,
               pg_catalog.inet_server_port()::text AS server_port,
               control.system_identifier::text AS system_identifier
        FROM pg_catalog.pg_database AS database_record
        CROSS JOIN pg_catalog.pg_control_system() AS control
        WHERE database_record.datname = current_database()
      `)
      assert.equal(identity.rowCount, 1)
      const observed = identity.rows[0]
      await admin.query(`ALTER ROLE sara_migration_executor PASSWORD '${executorPassword}'`)

      const executorPasswordFile = join(temporaryRoot, '.migration-executor-password')
      await writeFile(executorPasswordFile, `${executorPassword}\n`, { mode: 0o600 })
      const executorUrl = new URL(adminUrl)
      executorUrl.username = 'sara_migration_executor'
      executorUrl.password = ''
      const commandEnvironment = {
        ...process.env,
        SARA_DB_V1_DATABASE_URL: executorUrl.toString(),
        SARA_DB_V1_DATABASE_PASSWORD_FILE: executorPasswordFile,
        SARA_DB_V1_EXPECT_DATABASE: observed.database_name,
        SARA_DB_V1_EXPECT_DATABASE_OID: observed.database_oid,
        SARA_DB_V1_EXPECT_ROLE: 'sara_migration_executor',
        SARA_DB_V1_EXPECT_SERVER_ADDRESS: observed.server_address,
        SARA_DB_V1_EXPECT_SERVER_PORT: observed.server_port,
        SARA_DB_V1_EXPECT_SYSTEM_IDENTIFIER: observed.system_identifier,
        SARA_DB_V1_TARGET_CLASS: 'disposable',
      }
      const migrate = () =>
        run({
          args: [process.execPath, 'scripts/db-v1/cli.mjs', 'migrate'],
          cwd: temporaryRoot,
          environment: commandEnvironment,
        })

      const firstPath = migrationFile(temporaryRoot, FIRST_VERSION, 'integration_apply_once')
      const firstSql = `
CREATE TABLE sara_migrations.flyway_integration_apply_once (
  singleton boolean PRIMARY KEY CHECK (singleton),
  applied_count integer NOT NULL
);
INSERT INTO sara_migrations.flyway_integration_apply_once (singleton, applied_count)
VALUES (true, 1);
`
      await writeFile(firstPath, firstSql)
      await generateExpectedHistory(temporaryRoot)

      assertSucceeded(await migrate(), 'first migration')
      assertSucceeded(await migrate(), 'repeat migration')
      const firstGenerated = JSON.parse(
        await readFile(join(temporaryRoot, 'scripts/db-v1/expected-history.generated.json'), 'utf8')
      )
      const appliedOnce = await queryAsMigrationAdmin(
        admin,
        `SELECT
           (SELECT count(*)::integer
            FROM sara_migrations.flyway_schema_history
            WHERE version = '${FIRST_VERSION}' AND success) AS history_count,
           (SELECT applied_count
            FROM sara_migrations.flyway_integration_apply_once
            WHERE singleton) AS applied_count`
      )
      assert.deepEqual(appliedOnce.rows, [{ applied_count: 1, history_count: 1 }])

      await writeFile(firstPath, firstSql.replace('VALUES (true, 1)', 'VALUES (true, 2)'))
      await generateExpectedHistory(temporaryRoot)
      const drift = await migrate()
      assert.notEqual(drift.code, 0, 'modified applied migration unexpectedly succeeded')
      assert.match(`${drift.stdout}\n${drift.stderr}`, /UNEXPECTED_FLYWAY_HISTORY|validate/u)
      const unchangedAfterDrift = await queryAsMigrationAdmin(
        admin,
        'SELECT applied_count FROM sara_migrations.flyway_integration_apply_once WHERE singleton'
      )
      assert.deepEqual(unchangedAfterDrift.rows, [{ applied_count: 1 }])

      await writeFile(firstPath, firstSql)
      const secondPath = migrationFile(temporaryRoot, SECOND_VERSION, 'integration_transactional')
      await writeFile(
        secondPath,
        `
CREATE TABLE sara_migrations.flyway_integration_failed_write (value integer NOT NULL);
INSERT INTO sara_migrations.flyway_integration_failed_write (value) VALUES (1);
SELECT * FROM sara_migrations.flyway_integration_missing_relation;
`
      )
      await generateExpectedHistory(temporaryRoot)
      const beforeFailure = await queryAsMigrationAdmin(
        admin,
        'SELECT schema_epoch, baseline_package_sha256, flyway_history_sha256 FROM public.sara_schema_v1_status()'
      )
      const failed = await migrate()
      assert.notEqual(failed.code, 0, 'invalid SQL migration unexpectedly succeeded')
      const failureState = await queryAsMigrationAdmin(
        admin,
        `SELECT
           pg_catalog.to_regclass('sara_migrations.flyway_integration_failed_write') IS NULL
             AS write_rolled_back,
           (SELECT count(*)::integer
            FROM sara_migrations.flyway_schema_history
            WHERE version = '${SECOND_VERSION}') AS history_count`
      )
      assert.deepEqual(failureState.rows, [{ history_count: 0, write_rolled_back: true }])
      const afterFailure = await queryAsMigrationAdmin(
        admin,
        'SELECT schema_epoch, baseline_package_sha256, flyway_history_sha256 FROM public.sara_schema_v1_status()'
      )
      assert.deepEqual(afterFailure.rows, beforeFailure.rows)

      await writeFile(
        secondPath,
        `
SELECT pg_catalog.pg_sleep(1);
CREATE TABLE sara_migrations.flyway_integration_serialized (
  singleton boolean PRIMARY KEY CHECK (singleton)
);
INSERT INTO sara_migrations.flyway_integration_serialized (singleton) VALUES (true);
`
      )
      await generateExpectedHistory(temporaryRoot)
      const concurrent = await Promise.all([migrate(), migrate()])
      assertSucceeded(concurrent[0], 'first concurrent migration process')
      assertSucceeded(concurrent[1], 'second concurrent migration process')
      const serialized = await queryAsMigrationAdmin(
        admin,
        `SELECT
           (SELECT count(*)::integer
            FROM sara_migrations.flyway_schema_history
            WHERE version = '${SECOND_VERSION}' AND success) AS history_count,
           (SELECT count(*)::integer
            FROM sara_migrations.flyway_integration_serialized
            WHERE singleton) AS inserted_count`
      )
      assert.deepEqual(serialized.rows, [{ history_count: 1, inserted_count: 1 }])

      const generated = JSON.parse(
        await readFile(join(temporaryRoot, 'scripts/db-v1/expected-history.generated.json'), 'utf8')
      )
      assert.equal(generated.row_count >= 3, true)

      const currentHistory = await queryAsMigrationAdmin(
        admin,
        `SELECT installed_rank, version, description, type, script, checksum, installed_by, success
         FROM sara_migrations.flyway_schema_history
         ORDER BY installed_rank`
      )
      assert.equal(currentHistory.rows.length, generated.row_count)
      const prefixMatch = (rowCount, digest) =>
        queryAsMigrationAdmin(admin, {
          text: `SELECT public.sara_schema_v1_history_prefix_matches($1, $2) AS matches`,
          values: [rowCount, digest],
        })

      const appendedPrefix = await prefixMatch(
        firstGenerated.row_count,
        firstGenerated.flyway_history_sha256
      )
      assert.deepEqual(appendedPrefix.rows, [{ matches: true }])

      const expectedPrefixRows = currentHistory.rows.slice(0, firstGenerated.row_count)
      const modifiedRows = expectedPrefixRows.map((row, index) =>
        index === expectedPrefixRows.length - 1
          ? { ...row, description: `${row.description} modified` }
          : row
      )
      assert.deepEqual(
        (await prefixMatch(firstGenerated.row_count, computeFlywayHistorySha256(modifiedRows)))
          .rows,
        [{ matches: false }]
      )

      const missingRows = expectedPrefixRows.slice(0, -1)
      assert.deepEqual(
        (await prefixMatch(firstGenerated.row_count, computeFlywayHistorySha256(missingRows))).rows,
        [{ matches: false }]
      )
      assert.deepEqual(
        (await prefixMatch(generated.row_count + 1, generated.flyway_history_sha256)).rows,
        [{ matches: false }]
      )

      const reorderedRows = expectedPrefixRows.map((row) => ({ ...row }))
      const lastIndex = reorderedRows.length - 1
      const precedingRank = reorderedRows[lastIndex - 1].installed_rank
      reorderedRows[lastIndex - 1].installed_rank = reorderedRows[lastIndex].installed_rank
      reorderedRows[lastIndex].installed_rank = precedingRank
      assert.deepEqual(
        (await prefixMatch(firstGenerated.row_count, computeFlywayHistorySha256(reorderedRows)))
          .rows,
        [{ matches: false }]
      )

      assert.deepEqual((await prefixMatch(null, firstGenerated.flyway_history_sha256)).rows, [
        { matches: false },
      ])
      assert.deepEqual((await prefixMatch(firstGenerated.row_count, 'malformed')).rows, [
        { matches: false },
      ])
    } finally {
      await admin.query('ALTER ROLE sara_migration_executor PASSWORD NULL').catch(() => undefined)
      await admin.end().catch(() => undefined)
      await rm(temporaryRoot, { force: true, recursive: true })
    }
  }
)
