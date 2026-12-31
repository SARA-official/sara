#!/usr/bin/env node

// Disposable-database proof for the plugin installation storage runner.
//
// Run only inside the governed Schema V1 test-db lifecycle:
//   SARA_TEST_DB_LOCK_WAIT_SECONDS=0 pnpm test-db run --mode schema-v1 --timeout 900 -- \
//     node scripts/db-v1/plugin-installation-storage-runner-proof.mjs
//
// It refuses any target that is not the exact disposable database the lifecycle exported before it
// opens a connection (validateProbeTargetEnvironment). The runner itself is driven as a child
// process with an environment that holds no database variable, so every connection it opens came
// from the protected connection file. Proven, both poles each:
//   provision dry-run measures and mutates nothing; --apply without a declaration, with a
//   mismatched declaration (target, tenant, digest, operation) or an expired one is refused and
//   leaves nothing behind; the matching declaration provisions and verify reports ok; occupied
//   names are refused; a non-supabase_admin session is refused by the URL check, by the live
//   session check and by the template guard; rollback of the empty instance succeeds and a
//   populated one is refused. Every name comes from this proof's own deterministic reservation
//   (plugin-db-test-cleanup.mjs): setup pre-cleans it first (self-healing a prior interrupted
//   run without touching another lane's roles), and the finally block sweeps it again and
//   asserts none of this proof's own plugin_[or]_ roles remain on the cluster.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

import { derivePluginInstallationNames } from '../../packages/plugin-contracts/src/installation-names.mjs'

import { createInstallationIdFactory, sweepPluginObjects } from './plugin-db-test-cleanup.mjs'
import {
  TENANT_CONTEXT_PREDICATE,
  quoteIdentifier,
} from './plugin-installation-storage-template.mjs'
import {
  RunnerRefusal,
  declarationDraft,
  executeInTransaction,
  readIdentity,
  renderPlan,
} from './plugin-installation-storage-runner.mjs'
import { validateProbeTargetEnvironment } from './schema-v1-plugin-authority-probe.mjs'

/** Deterministic name reservation for this proof alone (see plugin-db-test-cleanup.mjs). */
const SUITE_KEY = 'scripts/db-v1/plugin-installation-storage-runner-proof'
const RESERVED_INSTALLATION_IDS = 16

const require = createRequire(import.meta.url)
const { Client } = require('pg')

const RUNNER = fileURLToPath(new URL('./plugin-installation-storage-runner.mjs', import.meta.url))
const TENANT_ID = '33333333-3333-4333-8333-333333333333'
const OTHER_TENANT_ID = '44444444-4444-4444-8444-444444444444'

const log = (message, detail) =>
  process.stdout.write(`${message}${detail === undefined ? '' : ` ${JSON.stringify(detail)}`}\n`)

const adminUrlFor = (environment, target) => {
  const raw = environment.SARA_TEST_ADMIN_DATABASE_URL
  const parsed = new URL(raw)
  assert.equal(parsed.hostname, target.host, 'admin URL host differs from the disposable target')
  assert.equal(parsed.port || '5432', target.port, 'admin URL port differs')
  assert.equal(decodeURIComponent(parsed.username), 'supabase_admin', 'admin URL role differs')
  return raw
}

export const prove = async (environment = process.env) => {
  const target = validateProbeTargetEnvironment(environment)
  const adminUrl = adminUrlFor(environment, target)
  const directory = mkdtempSync(join(tmpdir(), 'plugin-storage-runner-proof-'))
  chmodSync(directory, 0o700)
  const writeProtected = (name, content, mode = 0o600) => {
    const path = join(directory, name)
    writeFileSync(path, content, { mode })
    chmodSync(path, mode)
    return path
  }
  const connectionFile = writeProtected('admin.connection', `${adminUrl}\n`)

  const client = new Client({ connectionString: adminUrl })
  await client.connect()
  const checks = []
  const pass = (name, detail) => {
    checks.push(name)
    log(`PASS ${name}`, detail)
  }
  const installations = []

  // The runner as the maintainer would call it: no database variable in its environment.
  const runner = (...args) => {
    const result = spawnSync(process.execPath, [RUNNER, ...args], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH },
    })
    const combined = `${result.stdout}${result.stderr}`
    assert.ok(!combined.includes(adminUrl), 'runner output contains the connection string')
    assert.ok(
      !combined.includes(decodeURIComponent(new URL(adminUrl).password)),
      'runner output contains the password'
    )
    const parse = (text) => (text.trim() === '' ? null : JSON.parse(text))
    return { status: result.status, out: parse(result.stdout), err: parse(result.stderr) }
  }
  const idArgs = (installation, tenantId = installation.tenantId) => [
    '--installation-id',
    installation.installationId,
    '--tenant-id',
    tenantId,
  ]
  const expectRefusal = (result, code, label) => {
    assert.equal(result.status, 1, `${label}: expected exit 1, observed ${result.status}`)
    assert.equal(result.err?.code, code, `${label}: ${JSON.stringify(result.err)}`)
  }
  const storageState = async (installation) => {
    const result = await client.query(
      `SELECT pg_catalog.to_regnamespace($1) IS NOT NULL AS schema_present,
              (SELECT pg_catalog.count(*)::int FROM pg_catalog.pg_roles
                WHERE rolname IN ($2, $3)) AS roles_present`,
      [installation.schemaName, installation.roleName, installation.ownerRoleName]
    )
    return result.rows[0]
  }
  const assertNothingProvisioned = async (installation, label) => {
    assert.deepEqual(
      await storageState(installation),
      { schema_present: false, roles_present: 0 },
      `${label}: storage objects were left behind`
    )
  }

  try {
    const identity = await readIdentity(client)
    log('target', {
      system_identifier: identity.systemIdentifier,
      database_oid: identity.databaseOid,
      server_address: identity.serverAddress,
      server_port: identity.serverPort,
    })
    // Pre-clean: a prior run of this exact proof may have been interrupted before its own
    // finally block ran, leaving cluster-global plugin_o_/plugin_r_ roles behind. Sweeping this
    // proof's own deterministic name reservation before provisioning anything makes this run
    // self-healing instead of failing forever on a stale cluster (a broad "no plugin roles at
    // all" check would also wrongly fail on another lane's legitimate concurrent roles).
    await sweepPluginObjects(client, SUITE_KEY, RESERVED_INSTALLATION_IDS)

    // --- control plane ------------------------------------------------------------------------
    for (const tenantId of [TENANT_ID, OTHER_TENANT_ID]) {
      await client.query(
        `INSERT INTO public.tenant (id, name) VALUES ($1, $2) ON CONFLICT (id) DO NOTHING`,
        [tenantId, `runner proof ${tenantId.slice(0, 4)}`]
      )
    }
    const pluginId = randomUUID()
    await client.query(
      `INSERT INTO public.plugin_catalog (id, slug, name, publisher, trust_level)
       VALUES ($1, $2, 'storage runner proof', 'sara', 'internal')`,
      [pluginId, `storage-runner-proof-${pluginId.slice(0, 8)}`]
    )
    const installationIds = createInstallationIdFactory(SUITE_KEY, RESERVED_INSTALLATION_IDS)
    for (let index = 0; index < 2; index += 1) {
      const installationId = installationIds.next()
      const names = derivePluginInstallationNames(installationId)
      const tenantId = index === 0 ? TENANT_ID : OTHER_TENANT_ID
      await client.query(
        `INSERT INTO public.plugin_installation
           (id, tenant_id, plugin_id, storage_schema, storage_role, created_by_actor_id)
         VALUES ($1, $2, $3, $4, $5, 'storage-runner-proof')`,
        [installationId, tenantId, pluginId, names.schemaName, names.roleName]
      )
      installations.push({ ...names, installationId, tenantId })
    }
    const [first, second] = installations

    const declarationFor = (operation, installation, overrides = {}, targetOverrides = {}) => {
      const plan = renderPlan({
        operation,
        installationId: installation.installationId,
        tenantId: installation.tenantId,
      })
      const issued = new Date(Date.now() - 60_000)
      const document = {
        ...declarationDraft(plan, identity),
        issued_at: issued.toISOString(),
        expires_at: new Date(issued.getTime() + 30 * 60_000).toISOString(),
        approver: 'runner-proof',
        ...overrides,
      }
      document.target = { ...document.target, ...targetOverrides }
      return writeProtected(
        `${operation}-${installation.installationId}-${randomUUID()}.json`,
        JSON.stringify(document),
        0o400
      )
    }

    // --- plan and dry run -----------------------------------------------------------------------
    const plan = runner('plan', '--operation', 'provision', ...idArgs(first))
    assert.equal(plan.status, 0)
    const dry = runner('provision', ...idArgs(first), '--connection-file', connectionFile)
    assert.equal(dry.status, 0, JSON.stringify(dry.err))
    assert.equal(dry.out.mode, 'dry-run')
    assert.equal(dry.out.before.status, 'not_provisioned')
    assert.equal(dry.out.declaration_draft.sql_sha256, plan.out.sql_sha256)
    assert.equal(dry.out.target.system_identifier, identity.systemIdentifier)
    await assertNothingProvisioned(first, 'dry run')
    pass('dry run measures preconditions, composes the declaration draft, mutates nothing')

    // --- refusals before any mutation --------------------------------------------------------
    expectRefusal(
      runner('provision', ...idArgs(first), '--connection-file', connectionFile, '--apply'),
      'DECLARATION_REQUIRED',
      'apply without declaration'
    )
    const mismatches = [
      ['system identifier', declarationFor('provision', first, {}, { system_identifier: '1' })],
      ['database oid', declarationFor('provision', first, {}, { database_oid: '999999' })],
      ['server address', declarationFor('provision', first, {}, { server_address: '10.9.9.9/32' })],
      ['tenant', declarationFor('provision', first, { tenant_id: OTHER_TENANT_ID })],
      [
        'digest',
        declarationFor('provision', first, {
          sql_sha256: renderPlan({
            operation: 'rollback',
            installationId: first.installationId,
            tenantId: first.tenantId,
          }).sqlSha256,
        }),
      ],
      ['operation', declarationFor('rollback', first)],
      ['installation', declarationFor('provision', second, { tenant_id: first.tenantId })],
    ]
    for (const [label, declaration] of mismatches) {
      expectRefusal(
        runner(
          'provision',
          ...idArgs(first),
          '--connection-file',
          connectionFile,
          '--declaration',
          declaration,
          '--apply'
        ),
        'DECLARATION_MISMATCH',
        `mismatched ${label}`
      )
    }
    expectRefusal(
      runner(
        'provision',
        ...idArgs(first),
        '--connection-file',
        connectionFile,
        '--declaration',
        declarationFor('provision', first, {
          issued_at: new Date(Date.now() - 3 * 3_600_000).toISOString(),
          expires_at: new Date(Date.now() - 3_600_000).toISOString(),
        }),
        '--apply'
      ),
      'DECLARATION_EXPIRED',
      'expired declaration'
    )
    const groupWritable = declarationFor('provision', first)
    chmodSync(groupWritable, 0o664)
    expectRefusal(
      runner(
        'provision',
        ...idArgs(first),
        '--connection-file',
        connectionFile,
        '--declaration',
        groupWritable,
        '--apply'
      ),
      'FILE_MODE',
      'group-writable declaration'
    )
    const looseConnection = writeProtected('loose.connection', adminUrl, 0o644)
    expectRefusal(
      runner('verify', ...idArgs(first), '--connection-file', looseConnection),
      'FILE_MODE',
      'world-readable connection file'
    )
    await assertNothingProvisioned(first, 'refused declarations')
    pass(
      'apply refused without, with mismatched, expired, or loose authorization; nothing created',
      {
        mismatches: mismatches.map(([label]) => label),
      }
    )

    // --- wrong session user, three layers -------------------------------------------------------
    const executorUrl = environment.SARA_TEST_EXECUTOR_DATABASE_URL
    if (executorUrl) {
      const executorFile = writeProtected('executor.connection', executorUrl)
      const refused = runner('verify', ...idArgs(first), '--connection-file', executorFile)
      expectRefusal(refused, 'CONNECTION_ROLE', 'executor connection file')
    }
    const firstPlan = renderPlan({
      operation: 'provision',
      installationId: first.installationId,
      tenantId: first.tenantId,
    })
    await client.query('SET SESSION AUTHORIZATION sara_app')
    try {
      await assert.rejects(
        () => executeInTransaction(client, firstPlan),
        (error) => error instanceof RunnerRefusal && error.code === 'SESSION_ROLE'
      )
      await client.query('BEGIN')
      await assert.rejects(
        () => client.query(firstPlan.sql.replace(/^BEGIN;\n/u, '').replace(/COMMIT;\n$/u, '')),
        (error) => error.code === '42501'
      )
      await client.query('ROLLBACK')
    } finally {
      await client.query('ROLLBACK').catch(() => undefined)
      await client.query('RESET SESSION AUTHORIZATION')
    }
    await assertNothingProvisioned(first, 'wrong session user')
    pass(
      'a non-supabase_admin session is refused by URL check, live session check, and template guard',
      {
        url_check: executorUrl ? 'measured' : 'executor URL not exported',
      }
    )

    // --- provision -----------------------------------------------------------------------------
    const provisionDeclaration = declarationFor('provision', first)
    const applied = runner(
      'provision',
      ...idArgs(first),
      '--connection-file',
      connectionFile,
      '--declaration',
      provisionDeclaration,
      '--apply'
    )
    assert.equal(applied.status, 0, JSON.stringify(applied.err ?? applied.out))
    assert.equal(applied.out.mode, 'applied')
    assert.deepEqual(applied.out.in_transaction, { status: 'ok', populated: false })
    assert.equal(applied.out.after_commit.status, 'ok')
    assert.equal(applied.out.declaration.approver, 'runner-proof')
    const verified = runner('verify', ...idArgs(first), '--connection-file', connectionFile)
    assert.equal(verified.status, 0, JSON.stringify(verified.err ?? verified.out))
    assert.equal(verified.out.evaluation.status, 'ok')
    assert.deepEqual(verified.out.evaluation.violations, [])
    const verifiedWithDeclaration = runner(
      'verify',
      ...idArgs(first),
      '--connection-file',
      connectionFile,
      '--declaration',
      provisionDeclaration
    )
    assert.equal(verifiedWithDeclaration.status, 0)
    pass('matching declaration provisions; verify reports ok with and without the declaration')

    // Verify on an unprovisioned installation is not ok (negative pole of verify).
    const unprovisioned = runner('verify', ...idArgs(second), '--connection-file', connectionFile)
    assert.equal(unprovisioned.status, 1)
    assert.equal(unprovisioned.out.evaluation.status, 'not_provisioned')
    expectRefusal(
      runner('verify', ...idArgs(second, TENANT_ID), '--connection-file', connectionFile),
      'INSTALLATION_TENANT',
      'verify under the wrong tenant'
    )
    pass('verify reports not_provisioned (exit 1) and refuses a wrong tenant binding')

    // --- occupied names -------------------------------------------------------------------------
    expectRefusal(
      runner(
        'provision',
        ...idArgs(first),
        '--connection-file',
        connectionFile,
        '--declaration',
        provisionDeclaration,
        '--apply'
      ),
      'NAMES_OCCUPIED',
      'second provisioning'
    )
    for (const roleName of [second.roleName, second.ownerRoleName]) {
      await client.query(`CREATE ROLE ${quoteIdentifier(roleName)} NOLOGIN`)
      expectRefusal(
        runner(
          'provision',
          ...idArgs(second),
          '--connection-file',
          connectionFile,
          '--declaration',
          declarationFor('provision', second),
          '--apply'
        ),
        'NAMES_OCCUPIED',
        `pre-existing ${roleName.slice(0, 9)}`
      )
      assert.equal(
        (await storageState(second)).schema_present,
        false,
        'refused provisioning created a schema'
      )
      await client.query(`DROP ROLE ${quoteIdentifier(roleName)}`)
    }
    await assertNothingProvisioned(second, 'occupied names')
    pass('provisioning refuses an occupied runtime role, owner role, or existing installation')

    // --- rollback ------------------------------------------------------------------------------
    expectRefusal(
      runner(
        'rollback',
        ...idArgs(first),
        '--connection-file',
        connectionFile,
        '--declaration',
        provisionDeclaration,
        '--apply'
      ),
      'DECLARATION_MISMATCH',
      'rollback with a provision declaration'
    )
    const rollbackDry = runner('rollback', ...idArgs(first), '--connection-file', connectionFile)
    assert.equal(rollbackDry.status, 0, JSON.stringify(rollbackDry.err))
    assert.equal((await storageState(first)).roles_present, 2)
    const rollbackDeclaration = declarationFor('rollback', first)
    const rolledBack = runner(
      'rollback',
      ...idArgs(first),
      '--connection-file',
      connectionFile,
      '--declaration',
      rollbackDeclaration,
      '--apply'
    )
    assert.equal(rolledBack.status, 0, JSON.stringify(rolledBack.err ?? rolledBack.out))
    assert.equal(rolledBack.out.after_commit.status, 'not_provisioned')
    await assertNothingProvisioned(first, 'rollback')
    expectRefusal(
      runner(
        'rollback',
        ...idArgs(first),
        '--connection-file',
        connectionFile,
        '--declaration',
        rollbackDeclaration,
        '--apply'
      ),
      'STORAGE_NOT_TEMPLATE',
      'second rollback'
    )
    pass('rollback of the empty instance drops schema and both roles; a repeat is refused')

    // --- populated instance: rollback refused ---------------------------------------------------
    const secondApplied = runner(
      'provision',
      ...idArgs(second),
      '--connection-file',
      connectionFile,
      '--declaration',
      declarationFor('provision', second),
      '--apply'
    )
    assert.equal(secondApplied.status, 0, JSON.stringify(secondApplied.err ?? secondApplied.out))
    const schema = quoteIdentifier(second.schemaName)
    const runtime = quoteIdentifier(second.roleName)
    await client.query('BEGIN')
    await client.query('SET LOCAL SESSION AUTHORIZATION sara_app')
    await client.query(`SET LOCAL ROLE ${quoteIdentifier(second.ownerRoleName)}`)
    for (const statement of [
      `CREATE TABLE ${schema}.note (id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
         tenant_id uuid NOT NULL,
         CONSTRAINT note_tenant_binding CHECK (tenant_id = '${second.tenantId}'::uuid))`,
      `ALTER TABLE ${schema}.note ENABLE ROW LEVEL SECURITY`,
      `ALTER TABLE ${schema}.note FORCE ROW LEVEL SECURITY`,
      `CREATE POLICY note_tenant ON ${schema}.note AS PERMISSIVE FOR ALL TO ${runtime}
         USING (${TENANT_CONTEXT_PREDICATE}) WITH CHECK (${TENANT_CONTEXT_PREDICATE})`,
      `GRANT SELECT, INSERT, UPDATE, DELETE ON ${schema}.note TO ${runtime}`,
    ]) {
      await client.query(statement)
    }
    await client.query('COMMIT')
    const populated = runner('verify', ...idArgs(second), '--connection-file', connectionFile)
    assert.equal(populated.status, 0, JSON.stringify(populated.out?.evaluation))
    assert.equal(populated.out.evaluation.populated, true)
    expectRefusal(
      runner(
        'rollback',
        ...idArgs(second),
        '--connection-file',
        connectionFile,
        '--declaration',
        declarationFor('rollback', second),
        '--apply'
      ),
      'STORAGE_POPULATED',
      'rollback of a populated instance'
    )
    const stillThere = await storageState(second)
    assert.deepEqual(stillThere, { schema_present: true, roles_present: 2 })
    pass('rollback refuses a populated instance and leaves it intact')
  } finally {
    // Roles are cluster-global: never leave one behind on the shared test cluster. Sweep this
    // proof's whole deterministic reservation (not just what `installations` tracked this run),
    // then assert none of this proof's own names remain.
    await client.query('ROLLBACK').catch(() => undefined)
    await client.query('RESET SESSION AUTHORIZATION').catch(() => undefined)
    const leftovers = await sweepPluginObjects(client, SUITE_KEY, RESERVED_INSTALLATION_IDS)
    log('cleanup: own leftover roles', leftovers)
    await client.end().catch(() => undefined)
    rmSync(directory, { recursive: true, force: true })
    assert.deepEqual(
      leftovers,
      [],
      `plugin roles from this proof were left on the cluster: ${leftovers.join(', ')}`
    )
  }
  return checks
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  prove()
    .then((checks) =>
      log(`plugin installation storage runner proof: ${checks.length} checks passed`)
    )
    .catch((error) => {
      process.stderr.write(`${error?.stack ?? error}\n`)
      process.exitCode = 1
    })
}
