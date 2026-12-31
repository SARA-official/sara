import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { derivePluginInstallationNames } from '@sara/plugin-contracts'
import type { BrokerVerifiedSubject, StorageScope } from '@sara/plugin-runner'
import { CompiledQuery, Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  buildInstallationStorageProvisioningSql,
  quoteIdentifier,
} from '../../../../../scripts/db-v1/plugin-installation-storage-template.mjs'
import {
  createInstallationIdFactory,
  sweepPluginObjects,
} from '../installation/__tests__/plugin-db-test-cleanup'
import type { PluginReleaseBundleReader } from '../installation/migration-source'
import { applyReleaseStorage } from '../installation/storage-installer'

import { composePluginStorageBroker, type PluginStorageBroker } from './composition'
import { StorageExecutionRefusedError, type StorageStatementResult } from './executor'
import {
  PluginStorageSessionError,
  createPluginStoragePool,
  probeStorageConnection,
  withStorageSession,
  type PluginStoragePool,
} from './pool'
import { StorageAuthorityDeniedError } from './scope-resolver'

/**
 * PLAT-104 S4 storage broker against a disposable Schema V1 database (template v2, M9, PLAT-106).
 *
 * Fixture: 2 tenants x 2 installations, each with its own plugin, a released version whose
 * manifest declares `storage.query` + `storage.transaction` and one contract-conforming table,
 * provisioned by the reviewed template, migrated by the S3 installer (as sara_app), published,
 * approved and granted both scopes. The broker runs on its own pool whose connections are
 * `SET SESSION AUTHORIZATION sara_app` (the test login is the administrator); the admin pool only
 * seeds, changes grants/state, and observes.
 *
 * Run with
 * `SARA_TEST_DB_LOCK_WAIT_SECONDS=0 pnpm test-db run --mode schema-v1 --timeout 600 -- \
 *    pnpm test:integration:core -- src/plugins/storage/storage-broker.integration.test.ts`.
 * Every installation id comes from this suite's own deterministic reservation
 * (plugin-db-test-cleanup.ts): beforeAll pre-cleans it first (self-healing a prior interrupted
 * run without touching another lane's roles), and afterAll sweeps it again and asserts none of
 * this suite's own roles/schemas remain.
 */
const enabled =
  process.env.SARA_INTEGRATION_TESTS === '1' && Boolean(process.env.SARA_TEST_ADMIN_DATABASE_URL)

/** Deterministic name reservation for this suite alone (see plugin-db-test-cleanup.ts). */
const SUITE_KEY = 'apps/core/plugins/storage/storage-broker.integration.test'
const RESERVED_INSTALLATION_IDS = 16
const installationIds = createInstallationIdFactory(SUITE_KEY, RESERVED_INSTALLATION_IDS)

const REPOSITORY_ROOT = resolve(__dirname, '../../../../..')
const BASE_MANIFEST = JSON.parse(
  readFileSync(join(REPOSITORY_ROOT, 'plugins', 'dev-control', 'plugin.manifest.json'), 'utf8')
) as Record<string, any>

const hex = (bytes: number): string => randomBytes(bytes).toString('hex')
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

const NOTE_SQL = `CREATE TABLE note (
  id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  tenant_id uuid NOT NULL,
  body text NOT NULL DEFAULT ''
);`

interface Installation {
  readonly tenantId: string
  readonly installationId: string
  readonly pluginId: string
  readonly releaseId: string
  readonly schemaName: string
  readonly roleName: string
  readonly ownerRoleName: string
}

describe.skipIf(!enabled)('plugin storage broker (PLAT-104 S4, sara_app + plugin_r_)', () => {
  const tenantA = randomUUID()
  const tenantB = randomUUID()
  const userActor = randomUUID()
  const bundles = new Map<string, Map<string, string>>()
  const reader: PluginReleaseBundleReader = {
    async readFile({ bundleRef, path }) {
      const file = bundles.get(bundleRef)?.get(path)
      if (file === undefined) throw new Error(`no file ${path} in ${bundleRef}`)
      return Buffer.from(file, 'utf8')
    },
  }
  const installations: Installation[] = []
  const pluginIds: string[] = []
  let admin: pg.Pool
  let installerPool: pg.Pool
  let installerDb: Kysely<any>
  let storage: PluginStoragePool
  let broker: PluginStorageBroker
  const contaminations: Error[] = []
  let removedConnections = 0

  let a1: Installation
  let a2: Installation
  let b1: Installation
  let b2: Installation

  const createInstallation = async (tenantId: string): Promise<Installation> => {
    const pluginId = randomUUID()
    await admin.query(
      `INSERT INTO public.plugin_catalog (id, slug, name, publisher, trust_level)
       VALUES ($1::uuid, $2, 'PLAT-104 S4 broker', 'SARA', 'internal')`,
      [pluginId, `plat104-s4-${hex(5)}`]
    )
    pluginIds.push(pluginId)
    const bundleRef = `test-bundle:${randomUUID()}`
    bundles.set(bundleRef, new Map([['sql/0001_note.sql', NOTE_SQL]]))
    const manifest = {
      ...BASE_MANIFEST,
      plugin: { ...BASE_MANIFEST.plugin, version: '1.0.0' },
      permissions: [
        // dev-control 0.3.0 declares the storage scopes itself; keep each key exactly once.
        ...BASE_MANIFEST.permissions.filter(
          (permission: { key: string }) => !permission.key.startsWith('storage.')
        ),
        ...['storage.query', 'storage.transaction'].map((key) => ({
          ...BASE_MANIFEST.permissions[0],
          key,
        })),
      ],
      storage: {
        migrations: [
          {
            key: '0001_note',
            path: 'sql/0001_note.sql',
            sha256: sha256(NOTE_SQL),
            destructive: false,
          },
        ],
      },
    }
    const versionId = randomUUID()
    const uiSha = hex(32)
    await admin.query(
      `INSERT INTO public.plugin_version (
         id, plugin_id, version, api_version, manifest_json, bundle_ref, bundle_sha256,
         ui_content_sha256, bundle_size_bytes, signature, signing_key_id, validation_status,
         release_status, released_at)
       VALUES ($1::uuid, $2::uuid, '1.0.0', '1', $3::jsonb, $4, $5, $6, 1, '\\x00'::bytea,
               'plat104-s4-key', 'validated', 'released', now())`,
      [versionId, pluginId, JSON.stringify(manifest), bundleRef, hex(32), uiSha]
    )
    const installationId = installationIds.next()
    const names = derivePluginInstallationNames(installationId)
    await admin.query(
      `INSERT INTO public.plugin_installation
         (id, tenant_id, plugin_id, state, storage_schema, storage_role, created_by_actor_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'active', $4, $5, 'plat104-s4-test')`,
      [installationId, tenantId, pluginId, names.schemaName, names.roleName]
    )
    const releaseId = randomUUID()
    const installation = { tenantId, installationId, pluginId, releaseId, ...names }
    installations.push(installation)
    await admin.query(buildInstallationStorageProvisioningSql({ installationId, tenantId }))
    await admin.query(
      `INSERT INTO public.plugin_release (
         id, tenant_id, installation_id, plugin_id, plugin_version_id, bundle_sha256,
         ui_content_sha256, status, created_by_actor_id)
       SELECT $1::uuid, $2::uuid, $3::uuid, $4::uuid, version.id, version.bundle_sha256,
              version.ui_content_sha256, 'eligible', 'plat104-s4-test'
         FROM public.plugin_version AS version WHERE version.id = $5::uuid`,
      [releaseId, tenantId, installationId, pluginId, versionId]
    )
    await applyReleaseStorage(
      {
        tenantId,
        installationId,
        releaseId,
        actor: { type: 'system', id: 'plat104-s4-test' },
      },
      { db: installerDb, bundleReader: reader, lockTimeoutMs: 10_000, statementTimeoutMs: 30_000 }
    )
    await admin.query(
      `INSERT INTO public.plugin_publication
         (installation_id, tenant_id, active_release_id, ui_content_sha256, activated_by_actor_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'plat104-s4-test')`,
      [installationId, tenantId, releaseId, uiSha]
    )
    const approval = await admin.query(
      `INSERT INTO public.plugin_permission_approval
         (tenant_id, installation_id, release_id, approved_by_actor_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'plat104-s4-test') RETURNING id`,
      [tenantId, installationId, releaseId]
    )
    for (const scope of ['storage.query', 'storage.transaction']) {
      await admin.query(
        `INSERT INTO public.plugin_permission_grant
           (tenant_id, installation_id, approval_id, subject_type, subject_id, scope, effect,
            created_by_actor_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'installation', $2::text, $4, 'allow',
                 'plat104-s4-test')`,
        [tenantId, installationId, approval.rows[0].id, scope]
      )
    }
    return installation
  }

  const epochOf = async (installation: Installation): Promise<number> =>
    Number(
      (
        await admin.query(
          'SELECT permission_epoch FROM public.plugin_installation WHERE id = $1::uuid',
          [installation.installationId]
        )
      ).rows[0].permission_epoch
    )

  const subjectFor = async (
    installation: Installation,
    overrides: Partial<BrokerVerifiedSubject> = {}
  ): Promise<BrokerVerifiedSubject> => ({
    tenantId: installation.tenantId,
    installationId: installation.installationId,
    pluginId: installation.pluginId,
    pluginSlug: 'plat104-s4',
    actor: { actor_id: userActor, actor_type: 'user', scopes: [] },
    permissionEpoch: await epochOf(installation),
    dispatchId: randomUUID(),
    attemptId: randomUUID(),
    ...overrides,
  })

  const signal = () => new AbortController().signal

  const resolveScope = (subject: BrokerVerifiedSubject): Promise<StorageScope | null> =>
    broker.authority.storageScopes.resolveEligibleScope({ subject, signal: signal() })

  const query = (
    subject: BrokerVerifiedSubject,
    scope: StorageScope,
    statement: { sql: string; parameters?: (string | number | boolean | null)[] } & Record<
      string,
      unknown
    >,
    abort: AbortSignal = signal()
  ) =>
    broker.authority.storage.query({
      subject,
      scope,
      statement: statement as never,
      idempotencyKey: randomUUID(),
      signal: abort,
    }) as Promise<StorageStatementResult>

  const transaction = (
    subject: BrokerVerifiedSubject,
    scope: StorageScope,
    statements: { sql: string; parameters?: (string | number | boolean | null)[] }[],
    idempotencyKey: string = randomUUID(),
    operationSequence?: number
  ) =>
    broker.authority.storage.transaction({
      subject,
      scope,
      transaction: { statements } as never,
      idempotencyKey,
      ...(operationSequence === undefined ? {} : { operationSequence }),
      signal: signal(),
    }) as Promise<{ statements: StorageStatementResult[] }>

  const scopeOf = async (subject: BrokerVerifiedSubject): Promise<StorageScope> => {
    const scope = await resolveScope(subject)
    expect(scope, 'scope must resolve').not.toBeNull()
    return scope!
  }

  const noteCount = async (installation: Installation): Promise<number> =>
    Number(
      (
        await admin.query(
          `SELECT count(*)::int AS n FROM ${quoteIdentifier(installation.schemaName)}.note`
        )
      ).rows[0].n
    )

  const caught = async (promise: Promise<unknown>): Promise<unknown> =>
    promise.then(
      () => null,
      (error: unknown) => error
    )

  /** pg-pool emits `remove` once the destroyed client has ended, a tick after the rejection. */
  const removedAtLeast = async (target: number): Promise<number> => {
    for (let attempt = 0; attempt < 100 && removedConnections < target; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    return removedConnections
  }

  const expectDenied = async (promise: Promise<unknown>, code: string) => {
    const error = await caught(promise)
    expect(error, `expected denial ${code}`).toBeInstanceOf(StorageAuthorityDeniedError)
    expect((error as StorageAuthorityDeniedError).code, (error as Error).message).toBe(code)
  }

  const expectRefused = async (promise: Promise<unknown>, code: string) => {
    const error = await caught(promise)
    expect(error, `expected refusal ${code}`).toBeInstanceOf(StorageExecutionRefusedError)
    expect((error as StorageExecutionRefusedError).code, (error as Error).message).toBe(code)
    return error as StorageExecutionRefusedError
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 2 })
    expect((await admin.query('SELECT session_user::text AS role')).rows[0].role).toBe(
      'supabase_admin'
    )
    // Pre-clean: a prior run of this exact suite may have been interrupted before its own
    // afterAll ran, leaving cluster-global plugin_o_/plugin_r_ roles behind. Sweeping this
    // suite's own deterministic name reservation before provisioning anything makes this run
    // self-healing instead of failing on an occupied name.
    await sweepPluginObjects(admin, SUITE_KEY, RESERVED_INSTALLATION_IDS)
    installerPool = new pg.Pool({
      connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL,
      max: 2,
    })
    installerDb = new Kysely<any>({
      dialect: new PostgresDialect({
        pool: installerPool,
        onCreateConnection: async (connection) => {
          await connection.executeQuery(CompiledQuery.raw('SET SESSION AUTHORIZATION sara_app'))
        },
      }),
    })
    storage = createPluginStoragePool({
      connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL!,
      max: 1,
      initializeConnection: async (client) => {
        await client.query('SET SESSION AUTHORIZATION sara_app')
      },
    })
    storage.pool.on('remove', () => {
      removedConnections += 1
    })
    broker = composePluginStorageBroker({
      storage,
      onContamination: (error) => contaminations.push(error),
    })
    await admin.query(
      'INSERT INTO public.tenant (id, name) VALUES ($1::uuid, $2), ($3::uuid, $4)',
      [
        tenantA,
        `plat104-s4-a-${tenantA.slice(0, 8)}`,
        tenantB,
        `plat104-s4-b-${tenantB.slice(0, 8)}`,
      ]
    )
    a1 = await createInstallation(tenantA)
    a2 = await createInstallation(tenantA)
    b1 = await createInstallation(tenantB)
    b2 = await createInstallation(tenantB)
  }, 120_000)

  afterAll(async () => {
    await storage?.end().catch(() => undefined)
    await installerDb?.destroy().catch(() => undefined)
    if (!admin) return
    const client = await admin.connect()
    try {
      // Disposable database: the append-only triggers are skipped for this cleanup only.
      await client.query('BEGIN')
      await client.query("SET LOCAL session_replication_role = 'replica'")
      const ids = installations.map((installation) => installation.installationId)
      for (const text of [
        'DELETE FROM public.plugin_permission_grant WHERE installation_id = ANY($1::uuid[])',
        'DELETE FROM public.plugin_permission_approval WHERE installation_id = ANY($1::uuid[])',
        'DELETE FROM public.plugin_installation_migration WHERE installation_id = ANY($1::uuid[])',
        'DELETE FROM public.plugin_audit WHERE installation_id = ANY($1::uuid[])',
        'DELETE FROM public.plugin_publication WHERE installation_id = ANY($1::uuid[])',
        'DELETE FROM public.plugin_release WHERE installation_id = ANY($1::uuid[])',
        'DELETE FROM public.plugin_installation WHERE id = ANY($1::uuid[])',
      ]) {
        await client.query(text, [ids])
      }
      await client.query('DELETE FROM public.plugin_version WHERE plugin_id = ANY($1::uuid[])', [
        pluginIds,
      ])
      await client.query('DELETE FROM public.plugin_catalog WHERE id = ANY($1::uuid[])', [
        pluginIds,
      ])
      await client.query('DELETE FROM public.tenant WHERE id = ANY($1::uuid[])', [
        [tenantA, tenantB],
      ])
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      process.stderr.write(`control-plane cleanup failed: ${(error as Error).message}\n`)
    }
    // Roles are cluster-global: never leave one behind on the shared test cluster. Sweep this
    // suite's whole deterministic reservation (not just what `installations` tracked this run),
    // then assert none of this suite's own names remain.
    const leftovers = await sweepPluginObjects(client, SUITE_KEY, RESERVED_INSTALLATION_IDS)
    const pluginRolesOnCluster = await client.query(
      "SELECT count(*)::int AS n FROM pg_catalog.pg_roles WHERE rolname ~ '^plugin_[or]_'"
    )
    process.stdout.write(
      `plat104-s4 cleanup: own leftover roles=${leftovers.length}, plugin_[or]_ roles on cluster=${pluginRolesOnCluster.rows[0].n}\n`
    )
    client.release()
    await installerPool?.end().catch(() => undefined)
    await admin.end()
    expect(leftovers).toEqual([])
  }, 120_000)

  it('the broker pool presents sara_app with no tenant, and resolution needs no admin', async () => {
    const probe = await probeStorageConnection(storage)
    expect(probe.role).toBe('sara_app')
    expect(probe.tenantId).toBe('')
  })

  it('A/A: minted ports resolve, write in a transaction and read back in a query', async () => {
    for (const installation of [a1, a2, b1, b2]) {
      const subject = await subjectFor(installation)
      const scope = await scopeOf(subject)
      expect(scope.scopeId).toBe(installation.installationId)
      const written = await transaction(subject, scope, [
        {
          sql: 'INSERT INTO note (tenant_id, body) VALUES ($1, $2) RETURNING body',
          parameters: [installation.tenantId, `hello ${installation.installationId}`],
        },
        { sql: 'SELECT count(*)::int AS n FROM note' },
      ])
      expect(written.statements[0]).toEqual({
        rows: [{ body: `hello ${installation.installationId}` }],
        row_count: 1,
        truncated: false,
      })
      const read = await query(subject, scope, { sql: 'SELECT body, tenant_id FROM note' })
      expect(read.rows).toEqual([
        { body: `hello ${installation.installationId}`, tenant_id: installation.tenantId },
      ])
    }
    expect(contaminations).toEqual([])
  })

  it('denies tenant B context on tenant A installation (resolution and execution)', async () => {
    const subjectA = await subjectFor(a1)
    const scopeA = await scopeOf(subjectA)
    const crossTenant = { ...subjectA, tenantId: tenantB }
    expect(await resolveScope(crossTenant)).toBeNull()
    await expectDenied(
      query(crossTenant, scopeA, { sql: 'SELECT body FROM note' }),
      'installation_not_visible'
    )
    await expectDenied(
      transaction(crossTenant, scopeA, [{ sql: 'DELETE FROM note' }]),
      'installation_not_visible'
    )
    expect(await noteCount(a1)).toBeGreaterThan(0)
  })

  it('denies a scope of installation B used for installation A (and back)', async () => {
    const subject1 = await subjectFor(a1)
    const subject2 = await subjectFor(a2)
    const scope1 = await scopeOf(subject1)
    const scope2 = await scopeOf(subject2)
    await expectDenied(query(subject1, scope2, { sql: 'SELECT body FROM note' }), 'scope_mismatch')
    await expectDenied(
      transaction(subject2, scope1, [{ sql: 'DELETE FROM note' }]),
      'scope_mismatch'
    )
    // Tenant B's second installation with tenant A's installation id is not visible at all.
    await expectDenied(
      query({ ...subject1, installationId: b2.installationId, pluginId: b2.pluginId }, scope1, {
        sql: 'SELECT 1 AS one',
      }),
      'installation_not_visible'
    )
  })

  it('denies a stale permission epoch, including a scope resolved before a grant change', async () => {
    const subject = await subjectFor(a1)
    const scope = await scopeOf(subject)
    expect(
      await resolveScope({ ...subject, permissionEpoch: subject.permissionEpoch + 1 })
    ).toBeNull()
    // A deny on an unrelated scope still advances the epoch: the snapshot is stale.
    const grant = await admin.query(
      `INSERT INTO public.plugin_permission_grant
         (tenant_id, installation_id, subject_type, subject_id, scope, effect, created_by_actor_id)
       VALUES ($1::uuid, $2::uuid, 'installation', $2::text, 'unrelated.scope', 'deny', 'plat104-s4-test')
       RETURNING id`,
      [a1.tenantId, a1.installationId]
    )
    expect(await epochOf(a1)).toBe(subject.permissionEpoch + 1)
    await expectDenied(query(subject, scope, { sql: 'SELECT body FROM note' }), 'stale_epoch')
    // Positive pole: the same call with the current epoch is authorized again, but under the new
    // revision -- the old scope no longer matches.
    const fresh = await subjectFor(a1)
    await expectDenied(query(fresh, scope, { sql: 'SELECT body FROM note' }), 'scope_mismatch')
    const freshScope = await scopeOf(fresh)
    expect(
      (await query(fresh, freshScope, { sql: 'SELECT body FROM note' })).row_count
    ).toBeGreaterThan(0)
    await admin.query(
      "UPDATE public.plugin_permission_grant SET revoked_at = now(), revoked_by_actor_id = 'plat104-s4-test' WHERE id = $1",
      [grant.rows[0].id]
    )
  })

  it('a user deny wins for that user only', async () => {
    const deny = await admin.query(
      `INSERT INTO public.plugin_permission_grant
         (tenant_id, installation_id, subject_type, subject_id, scope, effect, created_by_actor_id)
       VALUES ($1::uuid, $2::uuid, 'user', $3, 'storage.query', 'deny', 'plat104-s4-test')
       RETURNING id`,
      [a2.tenantId, a2.installationId, userActor]
    )
    try {
      const denied = await subjectFor(a2)
      // storage.transaction is still granted, so a scope resolves; storage.query does not execute.
      const scope = await scopeOf(denied)
      await expectDenied(
        query(denied, scope, { sql: 'SELECT body FROM note' }),
        'permission_not_granted'
      )
      expect(
        (await transaction(denied, scope, [{ sql: 'SELECT 1 AS one' }])).statements
      ).toHaveLength(1)
      // Negative pole: a system actor (no user deny applies) reads under the same epoch.
      const system = {
        ...denied,
        actor: { actor_id: null, actor_type: 'system' as const, scopes: [] },
      }
      const systemScope = await scopeOf(system)
      expect((await query(system, systemScope, { sql: 'SELECT body FROM note' })).row_count).toBe(1)
    } finally {
      await admin.query(
        "UPDATE public.plugin_permission_grant SET revoked_at = now(), revoked_by_actor_id = 'plat104-s4-test' WHERE id = $1",
        [deny.rows[0].id]
      )
    }
  })

  it.each([
    ["state = 'disabled', disabled_at = now(), disabled_reason = 'plat104-s4'", 'disabled'],
    ["state = 'uninstall_pending'", 'uninstall_pending'],
  ])('denies an installation that is %s', async (assignment) => {
    const before = await subjectFor(a2)
    const scope = await scopeOf(before)
    await admin.query(`UPDATE public.plugin_installation SET ${assignment} WHERE id = $1::uuid`, [
      a2.installationId,
    ])
    try {
      const subject = await subjectFor(a2)
      expect(await resolveScope(subject)).toBeNull()
      await expectDenied(
        query(subject, scope, { sql: 'SELECT body FROM note' }),
        'installation_state'
      )
      await expectDenied(
        transaction(subject, scope, [{ sql: 'DELETE FROM note' }]),
        'installation_state'
      )
    } finally {
      await admin.query(
        `UPDATE public.plugin_installation
            SET state = 'active', disabled_at = NULL, disabled_reason = NULL
          WHERE id = $1::uuid`,
        [a2.installationId]
      )
    }
    expect(await noteCount(a2)).toBe(1)
  })

  it('denies an installation whose ledger is not the active release head', async () => {
    const subject = await subjectFor(b1)
    const scope = await scopeOf(subject)
    // An undeclared extra ledger row: the schema is no longer the one the release declares.
    const extra = await admin.query(
      `INSERT INTO public.plugin_installation_migration (
         tenant_id, installation_id, release_id, plugin_version_id, migration_key, ordinal, sha256,
         destructive, applied_by_actor_id)
       SELECT tenant_id, installation_id, release_id, plugin_version_id, '0002_extra', 2, $2, false,
              'plat104-s4-test'
         FROM public.plugin_installation_migration WHERE installation_id = $1::uuid AND ordinal = 1
       RETURNING id`,
      [b1.installationId, hex(32)]
    )
    try {
      await expectDenied(query(subject, scope, { sql: 'SELECT body FROM note' }), 'ledger_mismatch')
      expect(await resolveScope(subject)).toBeNull()
    } finally {
      const client2 = await admin.connect()
      await client2.query('BEGIN')
      await client2.query("SET LOCAL session_replication_role = 'replica'")
      await client2.query('DELETE FROM public.plugin_installation_migration WHERE id = $1', [
        extra.rows[0].id,
      ])
      await client2.query('COMMIT')
      client2.release()
    }
    // Negative pole: the restored ledger resolves again.
    expect(await resolveScope(subject)).not.toBeNull()
  })

  it.each([
    'SELECT * FROM public.tenant',
    'SELECT * FROM "public"."plugin_installation"',
    'SELECT * FROM extensions.anything',
    'SELECT rolname FROM pg_catalog.pg_roles',
    'SELECT rolname FROM pg_roles',
    'SELECT rolname FROM pg_authid',
    'SELECT * FROM information_schema.tables',
    'SELECT pg_sleep(0)',
  ])('refuses a read outside the installation schema before execution: %s', async (sql) => {
    const subject = await subjectFor(a1)
    const scope = await scopeOf(subject)
    const error = await expectRefused(query(subject, scope, { sql }), 'guard_refused')
    expect(error.violations.map((violation) => violation.rule)).toContain('foreign-reference')
  })

  it('refuses another installation schema (guard) and the database refuses it too', async () => {
    const subject = await subjectFor(a1)
    const scope = await scopeOf(subject)
    for (const sql of [
      `SELECT * FROM ${a2.schemaName}.note`,
      `SELECT * FROM "${b1.schemaName}"."note"`,
    ]) {
      await expectRefused(query(subject, scope, { sql }), 'guard_refused')
    }
    // Defense in depth: as plugin_r of a1, the other schema is not even usable.
    const client = await admin.connect()
    try {
      await client.query('BEGIN')
      await client.query(`SET LOCAL ROLE ${quoteIdentifier(a1.roleName)}`)
      const error = await caught(
        client.query(`SELECT * FROM ${quoteIdentifier(a2.schemaName)}.note`)
      )
      expect((error as { code?: string }).code).toBe('42501')
    } finally {
      await client.query('ROLLBACK').catch(() => undefined)
      client.release()
    }
  })

  it('negative pole: without the guard, plugin_r CAN read the system catalogs', async () => {
    const client = await admin.connect()
    try {
      await client.query('BEGIN')
      await client.query(`SET LOCAL ROLE ${quoteIdentifier(a1.roleName)}`)
      const roles = await client.query('SELECT count(*)::int AS n FROM pg_catalog.pg_roles')
      expect(roles.rows[0].n).toBeGreaterThan(0)
    } finally {
      await client.query('ROLLBACK').catch(() => undefined)
      client.release()
    }
  })

  it.each([
    ['SELECT body FROM note; SET ROLE sara_app', 'set-role'],
    [
      "SELECT body FROM note WHERE set_config('role', 'sara_app', true) IS NOT NULL",
      'set-config-target',
    ],
    ["SELECT set_config('app.tenant_id', $1, true)", 'set-config-target'],
    ["DO $$ BEGIN EXECUTE 'SET ROLE sara_app'; END $$", 'procedural-code'],
    ['EXECUTE smuggled_plan', 'procedural-code'],
    ["UPDATE note SET body = 'x' WHERE id = 1; RESET ROLE", 'reset-role'],
  ])('refuses smuggled %s before execution', async (sql, rule) => {
    const subject = await subjectFor(a1)
    const scope = await scopeOf(subject)
    const before = await noteCount(a1)
    const refused = [
      await expectRefused(
        query(subject, scope, { sql, parameters: sql.includes('$1') ? [tenantB] : [] }),
        'guard_refused'
      ),
      await expectRefused(
        transaction(subject, scope, [
          { sql: 'INSERT INTO note (tenant_id, body) VALUES ($1, $2)', parameters: [tenantA, 'x'] },
          { sql, parameters: sql.includes('$1') ? [tenantB] : [] },
        ]),
        'guard_refused'
      ),
    ]
    for (const error of refused) {
      expect(error.violations.map((violation) => violation.rule)).toContain(rule)
    }
    expect(await noteCount(a1)).toBe(before)
  })

  it('storage.query refuses writes (guard) and its transaction is READ ONLY (database)', async () => {
    const subject = await subjectFor(a1)
    const scope = await scopeOf(subject)
    const before = await noteCount(a1)
    for (const sql of [
      "INSERT INTO note (tenant_id, body) VALUES ('" + tenantA + "', 'w')",
      'DELETE FROM note',
      'WITH gone AS (DELETE FROM note RETURNING id) SELECT count(*) FROM gone',
    ]) {
      const error = await expectRefused(query(subject, scope, { sql }), 'guard_refused')
      expect(error.violations.map((violation) => violation.rule)).toContain('dml-write-in-read')
    }
    expect(await noteCount(a1)).toBe(before)
    // Independent pole: the database refuses a write in the READ ONLY session by itself.
    const error = await caught(
      withStorageSession(
        storage,
        {
          tenantId: tenantA,
          readOnly: true,
          statementTimeoutMs: 5_000,
          lockTimeoutMs: 1_000,
          idleInTransactionTimeoutMs: 10_000,
          deadlineMs: 10_000,
        },
        (session) => session.query('CREATE TEMP TABLE plat104_s4_probe (x int)')
      )
    )
    expect((error as { code?: string }).code).toBe('25006')
  })

  it('a transaction failing at statement 3 rolls back statements 1 and 2', async () => {
    const subject = await subjectFor(a2)
    const scope = await scopeOf(subject)
    const before = await noteCount(a2)
    const removed = removedConnections
    const error = await caught(
      transaction(subject, scope, [
        { sql: 'INSERT INTO note (tenant_id, body) VALUES ($1, $2)', parameters: [tenantA, 's1'] },
        { sql: 'INSERT INTO note (tenant_id, body) VALUES ($1, $2)', parameters: [tenantA, 's2'] },
        {
          sql: 'INSERT INTO note (tenant_id, body) VALUES ($1, (1 / 0)::text)',
          parameters: [tenantA],
        },
      ])
    )
    expect((error as { code?: string }).code).toBe('22012')
    expect(await noteCount(a2)).toBe(before)
    expect(await removedAtLeast(removed + 1)).toBe(removed + 1)
    // Negative pole: the same first two statements alone commit.
    await transaction(subject, scope, [
      { sql: 'INSERT INTO note (tenant_id, body) VALUES ($1, $2)', parameters: [tenantA, 's1'] },
      { sql: 'INSERT INTO note (tenant_id, body) VALUES ($1, $2)', parameters: [tenantA, 's2'] },
    ])
    expect(await noteCount(a2)).toBe(before + 2)
  })

  it('a tenant-binding violation is refused by the database (tenant_id is not the plugin choice)', async () => {
    const subject = await subjectFor(a1)
    const scope = await scopeOf(subject)
    const error = await caught(
      transaction(subject, scope, [
        { sql: 'INSERT INTO note (tenant_id, body) VALUES ($1, $2)', parameters: [tenantB, 'b'] },
      ])
    )
    expect(['23514', '42501']).toContain((error as { code?: string }).code)
  })

  it('reports truncation at max_rows, for reads and for DML RETURNING', async () => {
    const subject = await subjectFor(b2)
    const scope = await scopeOf(subject)
    await transaction(
      subject,
      scope,
      Array.from({ length: 5 }, (_, index) => ({
        sql: 'INSERT INTO note (tenant_id, body) VALUES ($1, $2)',
        parameters: [tenantB, `row ${index}`],
      }))
    )
    const total = await noteCount(b2)
    const truncated = await query(subject, scope, {
      sql: 'SELECT id FROM note ORDER BY id',
      max_rows: 3,
    })
    expect(truncated).toMatchObject({ row_count: 3, truncated: true })
    expect(truncated.rows).toHaveLength(3)
    const exact = await query(subject, scope, {
      sql: 'SELECT id FROM note ORDER BY id',
      max_rows: total,
    })
    expect(exact).toMatchObject({ row_count: total, truncated: false })
    const returning = await transaction(subject, scope, [
      { sql: "UPDATE note SET body = 'touched' RETURNING id", max_rows: 2 } as never,
    ])
    expect(returning.statements[0]).toMatchObject({ row_count: 2, truncated: true })
    // The DML portal ran to completion: every row changed, only the returned rows were limited.
    const touched = await admin.query(
      `SELECT count(*)::int AS n FROM ${quoteIdentifier(b2.schemaName)}.note WHERE body = 'touched'`
    )
    expect(touched.rows[0].n).toBe(total)
  })

  it('a statement timeout destroys the connection; the next checkout is clean and new', async () => {
    const subject = await subjectFor(a1)
    const scope = await scopeOf(subject)
    const before = await probeStorageConnection(storage)
    // Positive pole: a successful call returns the same backend to the pool.
    await query(subject, scope, { sql: 'SELECT 1 AS one' })
    expect((await probeStorageConnection(storage)).backendPid).toBe(before.backendPid)
    const removed = removedConnections
    const error = await caught(
      query(subject, scope, {
        sql: 'SELECT count(*) FROM generate_series(1, 500000000) AS g',
        timeout_ms: 300,
      })
    )
    expect((error as { code?: string }).code).toBe('57014')
    expect(await removedAtLeast(removed + 1)).toBe(removed + 1)
    const after = await probeStorageConnection(storage)
    expect(after.backendPid).not.toBe(before.backendPid)
    expect(after).toMatchObject({ role: 'sara_app', tenantId: '', searchPath: before.searchPath })
  })

  it('an abort destroys the connection; the next checkout is clean and new', async () => {
    const subject = await subjectFor(a1)
    const scope = await scopeOf(subject)
    const before = await probeStorageConnection(storage)
    const controller = new AbortController()
    setTimeout(() => controller.abort(), 200)
    const error = await caught(
      query(
        subject,
        scope,
        { sql: 'SELECT count(*) FROM generate_series(1, 500000000) AS g', timeout_ms: 5_000 },
        controller.signal
      )
    )
    expect(error).toBeInstanceOf(PluginStorageSessionError)
    expect((error as PluginStorageSessionError).code).toBe('aborted')
    const after = await probeStorageConnection(storage)
    expect(after.backendPid).not.toBe(before.backendPid)
    expect(after).toMatchObject({ role: 'sara_app', tenantId: '', searchPath: before.searchPath })
  })

  it('replays a retried transaction key and refuses a reused key with other statements', async () => {
    const subject = await subjectFor(b1)
    const scope = await scopeOf(subject)
    const before = await noteCount(b1)
    const key = randomUUID()
    const statements = [
      {
        sql: 'INSERT INTO note (tenant_id, body) VALUES ($1, $2) RETURNING id',
        parameters: [tenantB, 'once'],
      },
    ]
    const first = await transaction(subject, scope, statements, key)
    const retry = await transaction(subject, scope, statements, key)
    expect(retry).toEqual(first)
    expect(await noteCount(b1)).toBe(before + 1)
    await expectRefused(
      transaction(subject, scope, [{ ...statements[0], parameters: [tenantB, 'twice'] }], key),
      'idempotency_conflict'
    )
    expect(await noteCount(b1)).toBe(before + 1)
    // The operation tag separates two transactions of one invocation.
    await transaction(
      subject,
      scope,
      [{ ...statements[0], parameters: [tenantB, 'tagged'] }],
      key,
      2
    )
    expect(await noteCount(b1)).toBe(before + 2)
  })

  it('never reported a contaminated connection', () => {
    expect(contaminations).toEqual([])
  })
})
