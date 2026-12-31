import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  COMPONENT_SCHEMA,
  TEST_DATABASE_IDENTITY,
  assertArtifactPolicy,
  buildManifest,
  buildRehearsalPlan,
  buildSchemaInventory,
  diffSchemaInventories,
  findSecretLikeMaterial,
  findTopLevelDataStatements,
  prettyJson,
  sha256,
  validateDatabaseTarget,
  writeFileAtomic,
} from './lib.mjs'

function temporaryRoot() {
  return mkdtempSync(join(tmpdir(), 'sara-db-baseline-'))
}

function postgresUrl({
  host = '127.0.0.1',
  port = '25432',
  database = 'sara_test_baseline_run1',
  password = 'test-only-password',
} = {}) {
  return `postgresql://test_admin:${password}@${host}:${port}/${database}`
}

function writeComponent(root, overrides = {}) {
  const files = overrides.files ?? ['schema.sql']
  const descriptor = {
    schema: COMPONENT_SCHEMA,
    id: 'application-schema',
    kind: 'application-schema',
    order: 20,
    data_policy: 'ddl-only',
    requires: [],
    provenance: ['test-fixture'],
    files,
    ...overrides,
  }
  writeFileSync(join(root, 'component.json'), `${JSON.stringify(descriptor, null, 2)}\n`)
  return descriptor
}

test('manifest output is deterministic and checksums exact file bytes', () => {
  const root = temporaryRoot()
  const sql = 'CREATE TABLE public.example (id uuid PRIMARY KEY);\n'
  writeFileSync(join(root, 'schema.sql'), sql)
  writeComponent(root)

  const first = buildManifest({ rootPath: root, descriptorPaths: ['component.json'] })
  const second = buildManifest({ rootPath: root, descriptorPaths: ['component.json'] })

  assert.equal(prettyJson(first), prettyJson(second))
  assert.equal(first.components[0].files[0].sha256, sha256(Buffer.from(sql)))
  assert.match(first.sha256, /^[a-f0-9]{64}$/)
})

test('manifest refuses traversal, symlinks, duplicate order, and missing dependencies', () => {
  const root = temporaryRoot()
  const outside = join(root, '..', `outside-${process.pid}.sql`)
  writeFileSync(outside, 'CREATE TABLE public.outside (id int);\n')
  writeFileSync(join(root, 'schema.sql'), 'CREATE TABLE public.example (id int);\n')
  symlinkSync(outside, join(root, 'linked.sql'))

  writeComponent(root, { files: ['../outside.sql'] })
  assert.throws(
    () => buildManifest({ rootPath: root, descriptorPaths: ['component.json'] }),
    /unsafe path segment/
  )

  writeComponent(root, { files: ['linked.sql'] })
  assert.throws(
    () => buildManifest({ rootPath: root, descriptorPaths: ['component.json'] }),
    /symbolic link/
  )

  writeComponent(root, { requires: ['platform-prerequisites'] })
  assert.throws(
    () => buildManifest({ rootPath: root, descriptorPaths: ['component.json'] }),
    /requires missing component/
  )

  writeComponent(root)
  symlinkSync(join(root, 'component.json'), join(root, 'linked-component.json'))
  assert.throws(
    () => buildManifest({ rootPath: root, descriptorPaths: ['linked-component.json'] }),
    /symbolic link/
  )

  writeFileSync(join(root, 'security.sql'), 'CREATE ROLE sara_app;\n')
  writeFileSync(
    join(root, 'security.json'),
    `${JSON.stringify({
      schema: COMPONENT_SCHEMA,
      id: 'security-bootstrap',
      kind: 'security-bootstrap',
      order: 20,
      data_policy: 'ddl-only',
      requires: [],
      provenance: ['test-fixture'],
      files: ['security.sql'],
    })}\n`
  )
  assert.throws(
    () =>
      buildManifest({
        rootPath: root,
        descriptorPaths: ['component.json', 'security.json'],
      }),
    /duplicate component order/
  )
})

test('ddl-only policy ignores function bodies, comments, strings, and trigger event keywords', () => {
  const sql = `
    -- INSERT INTO public.fake VALUES (1);
    /* UPDATE public.fake SET value = 'semi;colon'; */
    CREATE TABLE public.example (note text DEFAULT 'DELETE FROM no_table;');
    CREATE FUNCTION public.record_event() RETURNS trigger LANGUAGE plpgsql AS $body$
    BEGIN
      INSERT INTO public.audit_log(id) VALUES (NEW.id);
      RETURN NEW;
    END
    $body$;
    CREATE TRIGGER example_update AFTER UPDATE ON public.example
      FOR EACH ROW EXECUTE FUNCTION public.record_event();
    WITH "update" AS (SELECT 1) SELECT * FROM "update";
  `
  assert.deepEqual(findTopLevelDataStatements(sql, 'safe.sql'), [])
})

test('ddl-only policy rejects direct and data-modifying CTE statements', () => {
  const sql = `
    CREATE TABLE public.example (id int);
    INSERT INTO public.example VALUES (1);
    WITH deleted AS (SELECT id FROM public.example) DELETE FROM public.example;
    WITH deleted AS (DELETE FROM public.example RETURNING id) SELECT * FROM deleted;
    TRUNCATE TABLE public.example;
  `
  assert.deepEqual(findTopLevelDataStatements(sql, 'unsafe.sql'), [
    { statement: 2, operation: 'INSERT' },
    { statement: 3, operation: 'DELETE' },
    { statement: 4, operation: 'DELETE' },
    { statement: 5, operation: 'TRUNCATE' },
  ])
})

test('SQL policy fails closed on unterminated dollar quotes and parentheses', () => {
  assert.throws(
    () => findTopLevelDataStatements('CREATE FUNCTION x() RETURNS void AS $$ BEGIN', 'bad.sql'),
    /unterminated dollar-quote/
  )
  assert.throws(
    () => findTopLevelDataStatements('CREATE TABLE public.x (id int;', 'bad.sql'),
    /unmatched opening parenthesis/
  )
})

test('secret scanner permits identifiers but rejects literal credential values and known shapes', () => {
  const allowed = `
    CREATE TABLE public.integration (
      client_secret_ciphertext text,
      access_token_encrypted text,
      password_hash text
    );
  `
  assert.deepEqual(findSecretLikeMaterial(allowed, 'schema.sql'), [])
  const credentialUrl = postgresUrl({ host: 'db', database: 'live' })
  const literalAssignment = `${['client', 'secret'].join('_')} = "${[
    'test',
    'only',
    'credential',
    'value',
  ].join('-')}"`
  const findings = findSecretLikeMaterial(
    `${literalAssignment}\nDATABASE_URL=${credentialUrl}`,
    'unsafe.txt'
  )
  assert.deepEqual(
    findings.map((finding) => finding.kind),
    ['credential-url', 'literal-client-secret']
  )

  const root = temporaryRoot()
  writeFileSync(join(root, 'schema.sql'), 'CREATE TABLE public.example (id int);\n')
  writeComponent(root, {
    provenance: [postgresUrl({ host: 'database', database: 'live' })],
  })
  assert.throws(
    () => buildManifest({ rootPath: root, descriptorPaths: ['component.json'] }),
    /component application-schema descriptor.*credential-url/
  )
})

test('artifact assertion rejects top-level DML without rejecting function-body DML', () => {
  const root = temporaryRoot()
  writeFileSync(
    join(root, 'schema.sql'),
    `CREATE FUNCTION public.x() RETURNS void LANGUAGE sql AS $$ INSERT INTO public.x VALUES (1) $$;\n`
  )
  const descriptor = writeComponent(root)
  assert.equal(
    assertArtifactPolicy({ descriptor, rootPath: root }).assertions.top_level_data_statements,
    0
  )

  writeFileSync(join(root, 'schema.sql'), 'UPDATE public.x SET value = 1;\n')
  assert.throws(
    () => assertArtifactPolicy({ descriptor, rootPath: root }),
    /top-level-data-statement/
  )
})

test('schema inventory and diff produce deterministic missing, extra, and changed output', () => {
  const expectedSql = `
    SET statement_timeout = 0;
    CREATE TABLE public.alpha (id int);
    CREATE TABLE public.changed (id int);
    CREATE INDEX alpha_id_idx ON public.alpha (id);
  `
  const actualSql = `
    SET statement_timeout = 10;
    CREATE TABLE public.changed (id bigint);
    CREATE TABLE public.extra (id int);
    CREATE INDEX alpha_id_idx ON public.alpha (id);
  `
  const expected = buildSchemaInventory({ sql: expectedSql })
  const actual = buildSchemaInventory({ sql: actualSql })
  assert.equal(prettyJson(expected), prettyJson(buildSchemaInventory({ sql: expectedSql })))

  const report = diffSchemaInventories(expected, actual)
  assert.equal(report.equivalent, false)
  assert.deepEqual(report.summary, { missing: 1, extra: 1, changed: 1 })
  assert.equal(report.missing[0].key, 'table:public.alpha')
  assert.equal(report.extra[0].key, 'table:public.extra')
  assert.equal(report.changed[0].key, 'table:public.changed')

  const tampered = structuredClone(expected)
  tampered.entries[0].sha256 = '0'.repeat(64)
  assert.throws(() => diffSchemaInventories(tampered, actual), /checksum does not match/)
})

test('target validator accepts only exact isolated target and observed server marker', () => {
  const valid = {
    databaseUrl: postgresUrl(),
    observedIdentity: TEST_DATABASE_IDENTITY,
  }
  assert.deepEqual(validateDatabaseTarget(valid), {
    host: '127.0.0.1',
    port: '25432',
    database: 'sara_test_baseline_run1',
    identity: TEST_DATABASE_IDENTITY,
  })
  assert.throws(
    () =>
      validateDatabaseTarget({
        ...valid,
        databaseUrl: valid.databaseUrl.replace('127.0.0.1', 'db'),
      }),
    /loopback/
  )
  assert.throws(
    () =>
      validateDatabaseTarget({
        ...valid,
        databaseUrl: valid.databaseUrl.replace('25432', '54322'),
      }),
    /live PostgreSQL port/
  )
  assert.throws(
    () =>
      validateDatabaseTarget({
        ...valid,
        databaseUrl: valid.databaseUrl.replace('sara_test_baseline_run1', 'postgres'),
      }),
    /unsafe database name/
  )
  assert.throws(
    () => validateDatabaseTarget({ ...valid, observedIdentity: '' }),
    /required observed test-server identity/
  )
  assert.throws(
    () =>
      validateDatabaseTarget({
        ...valid,
        databaseUrl: `${valid.databaseUrl}?options=-crole%3Dpostgres`,
      }),
    /query parameters and fragments/
  )

  const root = temporaryRoot()
  writeFileSync(join(root, 'schema.sql'), 'CREATE TABLE public.example (id int);\n')
  writeComponent(root, { observed_identity: TEST_DATABASE_IDENTITY })
  assert.throws(
    () => buildManifest({ rootPath: root, descriptorPaths: ['component.json'] }),
    /unknown fields.*observed_identity/
  )
})

test('rehearsal plan is deterministic, non-executable, and contains no URL credentials', () => {
  const root = temporaryRoot()
  writeFileSync(join(root, 'schema.sql'), 'CREATE TABLE public.example (id int);\n')
  writeComponent(root)
  const manifest = buildManifest({ rootPath: root, descriptorPaths: ['component.json'] })
  const input = {
    manifest,
    databaseUrl: postgresUrl({
      host: 'localhost',
      database: 'sara_test_rehearsal_run1',
    }),
    observedIdentity: TEST_DATABASE_IDENTITY,
  }
  const plan = buildRehearsalPlan(input)
  assert.equal(plan.executable, false)
  assert.equal(plan.status, 'blocked-pending-coordinator-contract-freeze')
  assert.equal(prettyJson(plan), prettyJson(buildRehearsalPlan(input)))
  assert.doesNotMatch(prettyJson(plan), /test-only-password|postgresql:\/\//)

  const tamperedManifest = structuredClone(manifest)
  tamperedManifest.components[0].id = 'tampered'
  assert.throws(
    () => buildRehearsalPlan({ ...input, manifest: tamperedManifest }),
    /manifest checksum does not match/
  )
})

test('atomic writer replaces output with deterministic content', () => {
  const root = temporaryRoot()
  const path = join(root, 'nested', 'result.json')
  writeFileAtomic(path, '{"value":1}\n')
  writeFileAtomic(path, '{"value":2}\n')
  assert.equal(readFileSync(path, 'utf8'), '{"value":2}\n')
})
