#!/usr/bin/env node

// PLAT-101 S2 disposable proof for installation storage template v2.
//
// Run only inside the governed Schema V1 test-db lifecycle:
//   SARA_TEST_DB_LOCK_WAIT_SECONDS=0 pnpm test-db run --mode schema-v1 --timeout 900 -- \
//     node scripts/db-v1/plugin-installation-storage-template-proof.mjs
//
// It refuses any target that is not the exact disposable database the lifecycle exported (the
// same contract as schema-v1-plugin-authority-probe.mjs) before it opens a connection. It proves,
// on two tenants x two installations:
//   1. template v2 provisions as a direct supabase_admin session and the comparator accepts the
//      empty instance;
//   2. sara_app reaches plugin_o_<suffix> only through SET ROLE, and creates a contract-conforming
//      table there; without SET ROLE it cannot, and plugin_o_ cannot create outside its schema;
//   3. runtime DML through plugin_r_<suffix> is tenant-bound (CHECK + FORCE RLS);
//   4. the comparator and the canonical semantic inventory accept the populated instances, and a
//      pre/post semantic capture stays exactly equal (only validated roles are excluded);
//   5. every tampered variant is rejected by the comparator AND by the inventory phase check;
//   6. rollback drops an empty installation cleanly and refuses a populated one.
// Everything it creates is cluster-global (roles) or disposable-database-local. Every name comes
// from this proof's own deterministic reservation (plugin-db-test-cleanup.mjs): the run pre-cleans
// it first (self-healing a prior interrupted run without touching another lane's roles), and the
// finally block sweeps it again and asserts none of this proof's own roles/schema remain.

import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'

import { derivePluginInstallationNames } from '../../packages/plugin-contracts/src/installation-names.mjs'
import {
  compareInventories,
  captureDocument,
  finalizeSemanticInventory,
  readPluginCatalog,
  assertPluginCatalogPhase,
} from '../test-db/schema-v1-semantic-inventory.mjs'
import { createInstallationIdFactory, sweepPluginObjects } from './plugin-db-test-cleanup.mjs'
import {
  TENANT_CONTEXT_PREDICATE,
  buildInstallationStorageProvisioningSql,
  buildInstallationStorageRollbackSql,
  buildInstallationStorageVerificationSql,
  evaluateInstallationStorageFacts,
  quoteIdentifier,
} from './plugin-installation-storage-template.mjs'
import { validateProbeTargetEnvironment } from './schema-v1-plugin-authority-probe.mjs'

/** Deterministic name reservation for this proof alone (see plugin-db-test-cleanup.mjs). */
const SUITE_KEY = 'scripts/db-v1/plugin-installation-storage-template-proof'
const RESERVED_INSTALLATION_IDS = 16

const require = createRequire(import.meta.url)
const { Client } = require('pg')

const TENANTS = Object.freeze([
  '11111111-1111-4111-8111-111111111111',
  '22222222-2222-4222-8222-222222222222',
])

const log = (message, detail) =>
  process.stdout.write(`${message}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}\n`)

const adminUrlFor = (environment, target) => {
  const raw = environment.SARA_TEST_ADMIN_DATABASE_URL
  const parsed = new URL(raw)
  assert.equal(parsed.hostname, target.host, 'admin URL host differs from the disposable target')
  assert.equal(parsed.port || '5432', target.port, 'admin URL port differs')
  assert.equal(
    decodeURIComponent(parsed.pathname.replace(/^\//u, '')),
    target.expectedDatabase,
    'admin URL database differs'
  )
  assert.equal(decodeURIComponent(parsed.username), 'supabase_admin', 'admin URL role differs')
  return raw
}

const facts = async (client, installationId) => {
  const result = await client.query(buildInstallationStorageVerificationSql({ installationId }))
  assert.equal(result.rowCount, 1)
  return result.rows[0]
}

const evaluate = async (client, installationId) =>
  evaluateInstallationStorageFacts(await facts(client, installationId), { installationId })

/** Plugin DDL as Core would run it (D-A): sara_app, SET LOCAL ROLE plugin_o_<suffix>. */
const asOwner = async (client, installation, statements) => {
  await client.query(`SET SESSION AUTHORIZATION sara_app`)
  try {
    await client.query('BEGIN')
    await client.query(`SET LOCAL ROLE ${quoteIdentifier(installation.ownerRoleName)}`)
    for (const statement of statements) await client.query(statement)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK').catch(() => undefined)
    throw error
  } finally {
    await client.query('RESET SESSION AUTHORIZATION')
  }
}

const contractTable = (installation, tenantId) => {
  const schema = quoteIdentifier(installation.schemaName)
  const runtime = quoteIdentifier(installation.roleName)
  return [
    `CREATE TABLE ${schema}.note (
       id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
       tenant_id uuid NOT NULL,
       parent_id bigint,
       body text NOT NULL DEFAULT '',
       created_at timestamptz NOT NULL DEFAULT pg_catalog.now(),
       CONSTRAINT note_tenant_binding CHECK (tenant_id = '${tenantId}'::uuid),
       CONSTRAINT note_body_length CHECK (pg_catalog.length(body) <= 4000),
       CONSTRAINT note_parent_fkey FOREIGN KEY (parent_id) REFERENCES ${schema}.note (id)
     )`,
    `CREATE INDEX note_tenant_created_idx ON ${schema}.note (tenant_id, created_at)`,
    `CREATE SEQUENCE ${schema}.note_export_seq`,
    `ALTER TABLE ${schema}.note ENABLE ROW LEVEL SECURITY`,
    `ALTER TABLE ${schema}.note FORCE ROW LEVEL SECURITY`,
    `CREATE POLICY note_tenant ON ${schema}.note AS PERMISSIVE FOR ALL TO ${runtime}
       USING (${TENANT_CONTEXT_PREDICATE}) WITH CHECK (${TENANT_CONTEXT_PREDICATE})`,
    `GRANT SELECT, INSERT, UPDATE, DELETE ON ${schema}.note TO ${runtime}`,
    `GRANT USAGE, SELECT ON SEQUENCE ${schema}.note_export_seq TO ${runtime}`,
  ]
}

/** Expect one SQLSTATE inside an open transaction, keeping that transaction usable. */
const expectError = async (client, operation, code, label) => {
  await client.query('SAVEPOINT expected_error')
  try {
    await operation()
  } catch (error) {
    await client.query('ROLLBACK TO SAVEPOINT expected_error')
    assert.equal(
      error.code,
      code,
      `${label}: expected SQLSTATE ${code}, observed ${error.code}: ${error.message}`
    )
    return
  }
  throw new Error(`${label}: expected SQLSTATE ${code}, statement succeeded`)
}

/** Expect one SQLSTATE from a statement run in its own rolled-back transaction. */
const expectStandaloneError = async (client, sql, code, label) => {
  await client.query('BEGIN')
  try {
    await expectError(client, () => client.query(sql), code, label)
  } finally {
    await client.query('ROLLBACK')
  }
}

const withoutTransactionControl = (sql) => sql.replace(/^BEGIN;$|^COMMIT;$/gmu, '')

export const prove = async (environment = process.env) => {
  const target = validateProbeTargetEnvironment(environment)
  const client = new Client({ connectionString: adminUrlFor(environment, target) })
  await client.connect()
  const results = []
  const pass = (name, detail) => {
    results.push({ name, ok: true })
    log(`PASS ${name}`, detail)
  }
  /** @type {Array<ReturnType<typeof derivePluginInstallationNames> & {installationId: string, tenantId: string}>} */
  const installations = []
  const installationIds = createInstallationIdFactory(SUITE_KEY, RESERVED_INSTALLATION_IDS)
  try {
    const identity = await client.query(
      'SELECT current_user::text AS role, session_user::text AS session'
    )
    assert.deepEqual(identity.rows[0], { role: 'supabase_admin', session: 'supabase_admin' })

    // Pre-clean: a prior run of this exact proof may have been interrupted before its own
    // finally block ran, leaving cluster-global plugin_o_/plugin_r_ roles behind. Sweeping this
    // proof's own deterministic name reservation before provisioning anything makes this run
    // self-healing instead of failing on an occupied name.
    await sweepPluginObjects(client, SUITE_KEY, RESERVED_INSTALLATION_IDS)

    // Pre-provisioning semantic capture over the same database (phase derived from the catalog).
    const before = finalizeSemanticInventory(
      await captureDocument(environment.SARA_TEST_ADMIN_DATABASE_URL, undefined, null)
    )

    // --- control plane: 2 tenants x 2 plugins -> 4 installations --------------------------
    for (const tenantId of TENANTS) {
      await client.query(
        `INSERT INTO public.tenant (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`,
        [tenantId, `plat101 s2 proof ${tenantId.slice(0, 4)}`]
      )
    }
    const pluginIds = [randomUUID(), randomUUID()]
    for (const [index, pluginId] of pluginIds.entries()) {
      await client.query(
        `INSERT INTO public.plugin_catalog (id, slug, name, publisher, trust_level)
         VALUES ($1, $2, 'PLAT-101 S2 proof', 'sara', 'internal')`,
        [pluginId, `plat101-s2-proof-${index}-${pluginId.slice(0, 8)}`]
      )
    }
    for (const tenantId of TENANTS) {
      for (const pluginId of pluginIds) {
        const installationId = installationIds.next()
        const names = derivePluginInstallationNames(installationId)
        await client.query(
          `INSERT INTO public.plugin_installation
             (id, tenant_id, plugin_id, storage_schema, storage_role, created_by_actor_id)
           VALUES ($1, $2, $3, $4, $5, 'plat101-s2-proof')`,
          [installationId, tenantId, pluginId, names.schemaName, names.roleName]
        )
        installations.push({ ...names, installationId, tenantId })
      }
    }

    // --- 1. provisioning ---------------------------------------------------------------------
    for (const installation of installations) {
      await client.query(buildInstallationStorageProvisioningSql(installation))
      const evaluation = await evaluate(client, installation.installationId)
      assert.equal(evaluation.ok, true, JSON.stringify(evaluation.violations))
      assert.equal(evaluation.populated, false)
    }
    pass('template v2 provisions 4 installations; comparator accepts each empty instance')

    // Provisioning is not repeatable over an occupied name.
    await expectStandaloneError(
      client,
      withoutTransactionControl(buildInstallationStorageProvisioningSql(installations[0])),
      '42P06',
      'second provisioning'
    )
    pass('provisioning refuses an occupied installation name')

    // --- 2. D-A executor path ----------------------------------------------------------------
    const [first, second, third, empty] = installations
    await client.query('BEGIN')
    await client.query('SET LOCAL SESSION AUTHORIZATION sara_app')
    await expectError(
      client,
      () => client.query(`CREATE TABLE ${quoteIdentifier(first.schemaName)}.denied (id int)`),
      '42501',
      'sara_app without SET ROLE'
    )
    await client.query(`SET LOCAL ROLE ${quoteIdentifier(first.ownerRoleName)}`)
    await expectError(
      client,
      () => client.query('CREATE TABLE public.plugin_escape (id int)'),
      '42501',
      'owner role CREATE in public'
    )
    await expectError(
      client,
      () => client.query(`CREATE TABLE ${quoteIdentifier(second.schemaName)}.cross (id int)`),
      '42501',
      'owner role CREATE in another installation'
    )
    await expectError(
      client,
      () =>
        client.query(
          `CREATE SCHEMA plugin_escape AUTHORIZATION ${quoteIdentifier(first.ownerRoleName)}`
        ),
      '42501',
      'owner role CREATE SCHEMA'
    )
    // Measured residual risk, not a barrier: role switches are authorized against session_user,
    // and sara_app is a SET member of every installation role, so plugin SQL that reaches SET ROLE
    // could move into another installation. The narrow SQL guard
    // (apps/core/src/plugins/installation/sql-guard.ts) is what refuses that statement.
    await client.query(`SET LOCAL ROLE ${quoteIdentifier(second.ownerRoleName)}`)
    const switched = await client.query('SELECT current_user::text AS role')
    assert.equal(switched.rows[0].role, second.ownerRoleName)
    log('MEASURED sara_app session can SET ROLE across installations (guard-only barrier)')
    await client.query('ROLLBACK')
    pass('sara_app creates nothing without SET ROLE; plugin_o_ creates only in its own schema')

    for (const installation of [first, second, third]) {
      await asOwner(client, installation, contractTable(installation, installation.tenantId))
    }
    pass('plugin DDL applied as sara_app via SET LOCAL ROLE plugin_o_ on 3 installations')

    // --- 3. runtime isolation ------------------------------------------------------------------
    await client.query('BEGIN')
    await client.query('SET LOCAL SESSION AUTHORIZATION sara_app')
    await expectError(
      client,
      () => client.query(`SELECT count(*) FROM ${quoteIdentifier(first.schemaName)}.note`),
      '42501',
      'sara_app without SET ROLE reads plugin data'
    )
    await client.query(`SET LOCAL ROLE ${quoteIdentifier(first.roleName)}`)
    await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', first.tenantId])
    await client.query(
      `INSERT INTO ${quoteIdentifier(first.schemaName)}.note (tenant_id, body) VALUES ($1, 'a')`,
      [first.tenantId]
    )
    await expectError(
      client,
      () => client.query(`CREATE TABLE ${quoteIdentifier(first.schemaName)}.runtime_ddl (id int)`),
      '42501',
      'runtime role DDL'
    )
    await expectError(
      client,
      () => client.query(`TRUNCATE ${quoteIdentifier(first.schemaName)}.note`),
      '42501',
      'runtime role TRUNCATE'
    )
    await client.query('SELECT set_config($1, $2, true)', ['app.tenant_id', TENANTS[1]])
    const crossRead = await client.query(
      `SELECT count(*)::int AS n FROM ${quoteIdentifier(first.schemaName)}.note`
    )
    assert.equal(crossRead.rows[0].n, 0, 'tenant B context sees tenant A rows')
    await expectError(
      client,
      () =>
        client.query(
          `INSERT INTO ${quoteIdentifier(first.schemaName)}.note (tenant_id, body) VALUES ($1, 'b')`,
          [TENANTS[1]]
        ),
      '23514',
      'tenant B row in tenant A installation'
    )
    await expectError(
      client,
      () => client.query(`SELECT count(*) FROM ${quoteIdentifier(third.schemaName)}.note`),
      '42501',
      'installation A role reads installation C'
    )
    await client.query('ROLLBACK')
    pass('runtime DML is tenant-bound: CHECK rejects, FORCE RLS hides, other installation denied')

    // --- 4. comparator + canonical inventory accept populated instances ------------------------
    for (const installation of installations) {
      const evaluation = await evaluate(client, installation.installationId)
      if (!evaluation.ok) log('FACTS', await facts(client, installation.installationId))
      assert.equal(evaluation.ok, true, JSON.stringify(evaluation.violations))
      assert.equal(evaluation.populated, installation !== empty)
    }
    log('FACTS populated sample', await facts(client, first.installationId))
    pass('comparator accepts 3 populated and 1 empty validated instances')

    const catalog = await readPluginCatalog(client)
    assert.equal(catalog.instances.length, 4)
    assertPluginCatalogPhase(null, catalog)
    const after = finalizeSemanticInventory(
      await captureDocument(environment.SARA_TEST_ADMIN_DATABASE_URL, undefined, null)
    )
    compareInventories(before, after, { platformVariance: 'exact' })
    pass('semantic inventory accepts the validated instances; pre/post capture is exactly equal')

    // --- 5. tampered variants -----------------------------------------------------------------
    const s = quoteIdentifier(first.schemaName)
    const owner = quoteIdentifier(first.ownerRoleName)
    const runtime = quoteIdentifier(first.roleName)
    const variants = [
      [
        'NO FORCE RLS',
        [`ALTER TABLE ${s}.note NO FORCE ROW LEVEL SECURITY`],
        /force_row_security/u,
      ],
      ['RLS disabled', [`ALTER TABLE ${s}.note DISABLE ROW LEVEL SECURITY`], /row_security/u],
      ['policy dropped', [`DROP POLICY note_tenant ON ${s}.note`], /a table requires a policy/u],
      [
        'policy widened',
        [`CREATE POLICY widen ON ${s}.note FOR SELECT TO ${runtime} USING (true)`],
        /unexpected policy/u,
      ],
      [
        'policy for PUBLIC',
        [`ALTER POLICY note_tenant ON ${s}.note TO PUBLIC`],
        /unexpected policy/u,
      ],
      [
        'tenant CHECK rebound',
        [
          `ALTER TABLE ${s}.note DROP CONSTRAINT note_tenant_binding`,
          `ALTER TABLE ${s}.note ADD CONSTRAINT note_tenant_binding CHECK (tenant_id = '${TENANTS[1]}'::uuid) NOT VALID`,
        ],
        /missing tenant binding/u,
      ],
      [
        'tenant column nullable',
        [`ALTER TABLE ${s}.note ALTER COLUMN tenant_id DROP NOT NULL`],
        /tenant_column/u,
      ],
      [
        'table without tenant',
        [
          `CREATE TABLE ${s}.bare (id int PRIMARY KEY)`,
          `ALTER TABLE ${s}.bare ENABLE ROW LEVEL SECURITY`,
          `ALTER TABLE ${s}.bare FORCE ROW LEVEL SECURITY`,
        ],
        /relations\.bare\.tenant_column/u,
      ],
      ['unlogged table', [`ALTER TABLE ${s}.note SET UNLOGGED`], /persistence/u],
      ['grant to PUBLIC', [`GRANT SELECT ON ${s}.note TO PUBLIC`], /relations\.note\.acl/u],
      ['runtime TRUNCATE', [`GRANT TRUNCATE ON ${s}.note TO ${runtime}`], /relations\.note\.acl/u],
      [
        'grantable runtime grant',
        [`GRANT SELECT ON ${s}.note TO ${runtime} WITH GRANT OPTION`],
        /relations\.note\.acl/u,
      ],
      ['column ACL', [`GRANT SELECT (body) ON ${s}.note TO PUBLIC`], /column_acl_count/u],
      ['schema CREATE to runtime', [`GRANT CREATE ON SCHEMA ${s} TO ${runtime}`], /schema_acl/u],
      ['schema USAGE to PUBLIC', [`GRANT USAGE ON SCHEMA ${s} TO PUBLIC`], /schema_acl/u],
      [
        'default privileges in schema',
        [`ALTER DEFAULT PRIVILEGES IN SCHEMA ${s} GRANT SELECT ON TABLES TO PUBLIC`],
        /default_acl/u,
      ],
      [
        'global default privileges',
        [`ALTER DEFAULT PRIVILEGES GRANT SELECT ON TABLES TO PUBLIC`],
        /default_acl/u,
      ],
      [
        'function',
        [`CREATE FUNCTION ${s}.f() RETURNS int LANGUAGE sql AS 'SELECT 1'`],
        /schema_objects: object kind is not allowed/u,
      ],
      [
        'view',
        [`CREATE VIEW ${s}.v AS SELECT id FROM ${s}.note`],
        /schema_objects: object kind is not allowed/u,
      ],
      [
        'trigger',
        [
          `CREATE FUNCTION ${s}.t() RETURNS trigger LANGUAGE plpgsql AS $$BEGIN RETURN NEW; END$$`,
          `CREATE TRIGGER t BEFORE INSERT ON ${s}.note FOR EACH ROW EXECUTE FUNCTION ${s}.t()`,
        ],
        /schema_objects: object kind is not allowed/u,
      ],
      [
        'rule',
        [`CREATE RULE r AS ON DELETE TO ${s}.note DO INSTEAD NOTHING`],
        /schema_objects: object kind is not allowed/u,
      ],
      [
        'standalone type',
        [`CREATE TYPE ${s}.mood AS ENUM ('a')`],
        /schema_objects: object kind is not allowed/u,
      ],
      [
        'statistics object',
        [`CREATE STATISTICS ${s}.st ON id, tenant_id FROM ${s}.note`],
        /schema_objects: object kind is not allowed/u,
      ],
    ]
    // Variants the owner role itself cannot perform run as supabase_admin: they model drift that
    // the verifier must still catch however it arose.
    const adminVariants = [
      [
        'cross-schema foreign key',
        [
          `CREATE TABLE ${s}.fk (id int PRIMARY KEY, tenant_id uuid NOT NULL REFERENCES public.tenant (id),
             CONSTRAINT fk_tenant_binding CHECK (tenant_id = '${first.tenantId}'::uuid))`,
          `ALTER TABLE ${s}.fk OWNER TO ${owner}`,
        ],
        /external_references/u,
      ],
      [
        'external dependent view',
        [`CREATE VIEW public.plat101_leak AS SELECT id FROM ${s}.note`],
        /external_dependents/u,
      ],
      [
        'owner owns an object elsewhere',
        [
          `CREATE TABLE public.plat101_owned (id int)`,
          `ALTER TABLE public.plat101_owned OWNER TO ${owner}`,
        ],
        /owner_role\.shared_dependencies/u,
      ],
      [
        'runtime granted on public',
        [`GRANT SELECT ON public.tenant TO ${runtime}`],
        /runtime_role\.shared_dependencies/u,
      ],
      ['owner BYPASSRLS', [`ALTER ROLE ${owner} BYPASSRLS`], /owner_role\.bypass_rls/u],
      ['runtime INHERIT', [`ALTER ROLE ${runtime} INHERIT`], /runtime_role\.inherit/u],
      ['owner LOGIN', [`ALTER ROLE ${owner} LOGIN`], /owner_role\.login/u],
      [
        'owner role setting',
        [`ALTER ROLE ${owner} SET search_path = public`],
        /owner_role\.setting_count/u,
      ],
      ['membership widened', [`GRANT ${owner} TO postgres`], /owner_role\.members/u],
      [
        'inheriting membership',
        [`REVOKE ${owner} FROM sara_app`, `GRANT ${owner} TO sara_app WITH INHERIT TRUE, SET TRUE`],
        /owner_role\.members/u,
      ],
      ['owner member of runtime', [`GRANT ${runtime} TO ${owner}`], /owner_role\.member_of/u],
      [
        'owner CREATE elsewhere',
        [`GRANT CREATE ON SCHEMA public TO ${owner}`],
        /owner_role\.create_schemas/u,
      ],
      ['schema owner changed', [`ALTER SCHEMA ${s} OWNER TO supabase_admin`], /schema_owner/u],
      [
        'table owner changed',
        [`ALTER TABLE ${s}.note OWNER TO supabase_admin`],
        /relations\.note\.owner/u,
      ],
      [
        'partitioned table',
        [
          `CREATE TABLE ${s}.part (id int, tenant_id uuid NOT NULL) PARTITION BY RANGE (id)`,
          `ALTER TABLE ${s}.part OWNER TO ${owner}`,
        ],
        /relation kind "p" is not allowed/u,
      ],
    ]
    const rejectedBy = async (label, statements, expected, asInstallationOwner) => {
      await client.query('BEGIN')
      try {
        if (asInstallationOwner) {
          await client.query('SET LOCAL SESSION AUTHORIZATION sara_app')
          await client.query(`SET LOCAL ROLE ${owner}`)
        }
        for (const statement of statements) await client.query(statement)
        if (asInstallationOwner) {
          await client.query('RESET ROLE')
          await client.query('RESET SESSION AUTHORIZATION')
        }
        const who = await client.query('SELECT current_user::text AS role')
        assert.equal(who.rows[0].role, 'supabase_admin')
        const evaluation = await evaluate(client, first.installationId)
        assert.equal(evaluation.ok, false, `${label}: comparator accepted a tampered instance`)
        assert.ok(
          evaluation.violations.some((violation) => expected.test(violation)),
          `${label}: expected ${expected}, observed ${JSON.stringify(evaluation.violations)}`
        )
        const liveCatalog = await readPluginCatalog(client)
        assert.throws(
          () => assertPluginCatalogPhase(null, liveCatalog),
          /unreviewed dynamic plugin (schemas|roles) require a complete reviewed template/u,
          `${label}: live inventory phase accepted a tampered instance`
        )
        return evaluation.violations.find((violation) => expected.test(violation))
      } finally {
        await client.query('ROLLBACK')
      }
    }
    const variantFailures = []
    for (const [variantList, asInstallationOwner] of [
      [variants, true],
      [adminVariants, false],
    ]) {
      for (const [label, statements, expected] of variantList) {
        try {
          pass(
            `rejects ${label}`,
            await rejectedBy(label, statements, expected, asInstallationOwner)
          )
        } catch (error) {
          variantFailures.push(label)
          log(`FAIL rejects ${label}`, error.message)
        }
      }
    }
    assert.deepEqual(variantFailures, [], 'every tampered variant must be rejected')
    const unchanged = await evaluate(client, first.installationId)
    assert.equal(unchanged.ok, true, 'a rolled-back tamper left state behind')

    // An installation name with no control-plane binding is drift, not an instance.
    await client.query('BEGIN')
    try {
      await client.query(`DELETE FROM public.plugin_installation WHERE id = $1`, [
        empty.installationId,
      ])
      const live = await readPluginCatalog(client)
      assert.throws(() => assertPluginCatalogPhase(null, live), /unreviewed dynamic plugin/u)
    } finally {
      await client.query('ROLLBACK')
    }
    pass('an unbound installation schema/role pair is rejected by the inventory')

    // --- 6. rollback ---------------------------------------------------------------------------
    await expectStandaloneError(
      client,
      withoutTransactionControl(buildInstallationStorageRollbackSql(first)),
      '2BP01',
      'rollback of a populated installation'
    )
    assert.equal((await evaluate(client, first.installationId)).ok, true)
    pass('rollback refuses a populated installation and leaves it intact')

    await client.query(buildInstallationStorageRollbackSql(empty))
    const gone = await client.query(
      `SELECT pg_catalog.to_regnamespace($1) IS NULL AS schema_gone,
              NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname IN ($2, $3)) AS roles_gone`,
      [empty.schemaName, empty.roleName, empty.ownerRoleName]
    )
    assert.deepEqual(gone.rows[0], { schema_gone: true, roles_gone: true })
    assert.equal((await evaluate(client, empty.installationId)).status, 'not_provisioned')
    pass('rollback drops an empty installation schema and both roles cleanly')
  } finally {
    // Roles are cluster-global: never leave one behind on the shared test cluster. Sweep this
    // proof's whole deterministic reservation (not just what `installations` tracked this run),
    // then assert none of this proof's own names remain.
    await client.query('ROLLBACK').catch(() => undefined)
    await client.query('RESET SESSION AUTHORIZATION').catch(() => undefined)
    const leftovers = await sweepPluginObjects(client, SUITE_KEY, RESERVED_INSTALLATION_IDS)
    log('cleanup: own leftover roles', leftovers)
    await client.end().catch(() => undefined)
    assert.deepEqual(
      leftovers,
      [],
      `plugin roles from this proof were left on the cluster: ${leftovers.join(', ')}`
    )
  }
  return results
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  prove()
    .then((results) =>
      log(`plugin installation storage template v2 proof: ${results.length} checks passed`)
    )
    .catch((error) => {
      process.stderr.write(`${error?.stack ?? error}\n`)
      process.exitCode = 1
    })
}
