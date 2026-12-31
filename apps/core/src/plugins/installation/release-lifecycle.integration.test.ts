import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { derivePluginInstallationNames } from '@sara/plugin-contracts'
import { CompiledQuery, Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  buildInstallationStorageProvisioningSql,
  buildInstallationStorageRollbackSql,
  quoteIdentifier,
} from '../../../../../scripts/db-v1/plugin-installation-storage-template.mjs'

import { installTenantContextPoolHardening } from '../../config/tenant-context-pool'
import { createInstallationIdFactory, sweepPluginObjects } from './__tests__/plugin-db-test-cleanup'
import type { PluginReleaseBundleReader } from './migration-source'
import {
  RELEASE_LIFECYCLE_AUDIT_OPERATIONS,
  ReleaseLifecycleRefusedError,
  ReleaseLifecycleService,
  ReleaseLifecycleStorageFailedError,
  type ReleaseLifecycleDependencies,
} from './release-lifecycle'

/**
 * PLAT-105 release lifecycle against a disposable Schema V1 database (W1-B, PLAT-106, M9,
 * template v2).
 *
 * The service runs on a pool whose every connection is `SET SESSION AUTHORIZATION sara_app`
 * (tenant RLS, no platform-admin bypass), exactly like the installation service it composes. The
 * admin pool (the test database's direct supabase_admin session) only seeds catalog/version rows,
 * provisions and rolls back storage with the reviewed template, and observes.
 *
 * Run with
 * `SARA_TEST_DB_LOCK_WAIT_SECONDS=0 pnpm test-db run --mode schema-v1 --timeout 600 -- \
 *    pnpm test:integration:core -- src/plugins/installation/release-lifecycle.integration.test.ts`.
 * Every installation id comes from this suite's own deterministic reservation
 * (plugin-db-test-cleanup.ts): beforeAll pre-cleans it first (self-healing a prior interrupted
 * run without touching another lane's roles), and afterAll sweeps it again and asserts none of
 * this suite's own roles/schemas remain.
 */
const enabled =
  process.env.SARA_INTEGRATION_TESTS === '1' && Boolean(process.env.SARA_TEST_ADMIN_DATABASE_URL)

/** Deterministic name reservation for this suite alone (see plugin-db-test-cleanup.ts). */
const SUITE_KEY = 'apps/core/plugins/installation/release-lifecycle.integration.test'
const RESERVED_INSTALLATION_IDS = 16
const installationIds = createInstallationIdFactory(SUITE_KEY, RESERVED_INSTALLATION_IDS)

const REPOSITORY_ROOT = resolve(__dirname, '../../../../..')
const BASE_MANIFEST = JSON.parse(
  readFileSync(join(REPOSITORY_ROOT, 'plugins', 'dev-control', 'plugin.manifest.json'), 'utf8')
) as Record<string, any>

const hex = (bytes: number): string => randomBytes(bytes).toString('hex')
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

interface TestMigration {
  readonly key: string
  readonly sql: string
}

interface Installation {
  readonly tenantId: string
  readonly installationId: string
  readonly pluginId: string
  readonly schemaName: string
  readonly roleName: string
  readonly ownerRoleName: string
}

const NOTE: TestMigration = {
  key: '0001_note',
  sql: `CREATE TABLE note (
          id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
          tenant_id uuid NOT NULL,
          body text NOT NULL DEFAULT ''
        );`,
}
const TAG: TestMigration = {
  key: '0002_tag',
  sql: `CREATE TABLE tag (
          tenant_id uuid NOT NULL,
          label text NOT NULL,
          PRIMARY KEY (tenant_id, label)
        );`,
}
const FAILS: TestMigration = {
  key: '0002_fails',
  sql: `CREATE TABLE half_done (tenant_id uuid NOT NULL);
        SELECT 1 / 0;`,
}

describe.skipIf(!enabled)('plugin release lifecycle (sara_app, W1-B + M9 + PLAT-106)', () => {
  const tenantA = randomUUID()
  const tenantB = randomUUID()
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
  let appPool: pg.Pool
  let db: Kysely<any>
  let service: ReleaseLifecycleService
  let versionCounter = 0

  const deps = (
    overrides: Partial<ReleaseLifecycleDependencies> = {}
  ): ReleaseLifecycleDependencies => ({
    db,
    bundleReader: reader,
    lockTimeoutMs: 10_000,
    statementTimeoutMs: 30_000,
    ...overrides,
  })
  const actor = { type: 'platform_admin' as const, id: 'plat105-test-admin' }

  const createVersion = async (
    pluginId: string,
    migrations: readonly TestMigration[]
  ): Promise<string> => {
    versionCounter += 1
    const version = `1.0.${versionCounter}`
    const bundleRef = `test-bundle:${randomUUID()}`
    const files = new Map<string, string>()
    const declared = migrations.map((migration) => {
      const path = `sql/${migration.key}.sql`
      files.set(path, migration.sql)
      return { key: migration.key, path, sha256: sha256(migration.sql), destructive: false }
    })
    bundles.set(bundleRef, files)
    const manifest = {
      ...BASE_MANIFEST,
      plugin: { ...BASE_MANIFEST.plugin, version },
      storage: { migrations: declared },
    }
    const versionId = randomUUID()
    await admin.query(
      `INSERT INTO public.plugin_version (
         id, plugin_id, version, api_version, manifest_json, bundle_ref, bundle_sha256,
         ui_content_sha256, bundle_size_bytes, signature, signing_key_id, validation_status,
         release_status, released_at)
       VALUES ($1::uuid, $2::uuid, $3, '1', $4::jsonb, $5, $6, $7, 1, '\\x00'::bytea,
               'plat105-key', 'validated', 'released', now())`,
      [versionId, pluginId, version, JSON.stringify(manifest), bundleRef, hex(32), hex(32)]
    )
    return versionId
  }

  const createInstallation = async (tenantId: string, state = 'draft'): Promise<Installation> => {
    const pluginId = randomUUID()
    await admin.query(
      `INSERT INTO public.plugin_catalog (id, slug, name, publisher, trust_level)
       VALUES ($1::uuid, $2, 'PLAT-105 lifecycle', 'SARA', 'internal')`,
      [pluginId, `plat105-${hex(5)}`]
    )
    pluginIds.push(pluginId)
    const installationId = installationIds.next()
    const names = derivePluginInstallationNames(installationId)
    await admin.query(
      `INSERT INTO public.plugin_installation
         (id, tenant_id, plugin_id, state, storage_schema, storage_role, created_by_actor_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, 'plat105-test')`,
      [installationId, tenantId, pluginId, state, names.schemaName, names.roleName]
    )
    const installation = { tenantId, installationId, pluginId, ...names }
    installations.push(installation)
    await admin.query(buildInstallationStorageProvisioningSql({ installationId, tenantId }))
    return installation
  }

  const base = (installation: Installation, tenantId = installation.tenantId) => ({
    tenantId,
    installationId: installation.installationId,
    actor,
  })

  const approve = async (installation: Installation, releaseId: string) =>
    admin.query(
      `INSERT INTO public.plugin_permission_approval
         (tenant_id, installation_id, release_id, approved_by_actor_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'plat105-test-admin')`,
      [installation.tenantId, installation.installationId, releaseId]
    )

  /** stage + test (+ approve) + activate; returns the release id. */
  const ship = async (
    installation: Installation,
    migrations: readonly TestMigration[],
    options: { approve?: boolean } = {}
  ): Promise<string> => {
    const versionId = await createVersion(installation.pluginId, migrations)
    const { releaseId } = await service.stage({ ...base(installation), pluginVersionId: versionId })
    await service.test({ ...base(installation), releaseId })
    if (options.approve) await approve(installation, releaseId)
    await service.activate({ ...base(installation), releaseId })
    return releaseId
  }

  const release = async (releaseId: string) =>
    (
      await admin.query(
        'SELECT status, failure_json, previous_release_id::text AS previous FROM public.plugin_release WHERE id = $1::uuid',
        [releaseId]
      )
    ).rows[0] as { status: string; failure_json: unknown; previous: string | null }

  const publication = async (installation: Installation) =>
    (
      await admin.query(
        `SELECT active_release_id::text AS active, generation::int AS generation
           FROM public.plugin_publication WHERE installation_id = $1::uuid`,
        [installation.installationId]
      )
    ).rows[0] as { active: string; generation: number } | undefined

  const installationRow = async (installation: Installation) =>
    (
      await admin.query(
        `SELECT state, permission_epoch::int AS epoch, uninstall_requested_at, uninstalled_at
           FROM public.plugin_installation WHERE id = $1::uuid`,
        [installation.installationId]
      )
    ).rows[0] as {
      state: string
      epoch: number
      uninstall_requested_at: Date | null
      uninstalled_at: Date | null
    }

  const ledgerKeys = async (installation: Installation): Promise<string[]> =>
    (
      await admin.query(
        `SELECT migration_key FROM public.plugin_installation_migration
          WHERE installation_id = $1::uuid ORDER BY ordinal`,
        [installation.installationId]
      )
    ).rows.map((row) => row.migration_key)

  const audits = async (installation: Installation, operation: string) =>
    (
      await admin.query(
        `SELECT result, reason, actor_type, subject_id, metadata_json, before_json, after_json
           FROM public.plugin_audit
          WHERE installation_id = $1::uuid AND operation = $2
          ORDER BY created_at, id`,
        [installation.installationId, operation]
      )
    ).rows as Array<{
      result: string
      reason: string | null
      actor_type: string
      subject_id: string
      metadata_json: Record<string, any>
      before_json: Record<string, any> | null
      after_json: Record<string, any> | null
    }>

  const expectRefused = async (promise: Promise<unknown>, code: string) => {
    const error = await promise.then(
      () => null,
      (caught: unknown) => caught
    )
    expect(error, `expected refusal ${code}`).toBeInstanceOf(ReleaseLifecycleRefusedError)
    expect((error as ReleaseLifecycleRefusedError).code, (error as Error).message).toBe(code)
    return error as ReleaseLifecycleRefusedError
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 2 })
    const identity = await admin.query('SELECT session_user::text AS role')
    expect(identity.rows[0].role).toBe('supabase_admin')
    // Pre-clean: a prior run of this exact suite may have been interrupted before its own
    // afterAll ran, leaving cluster-global plugin_o_/plugin_r_ roles behind. Sweeping this
    // suite's own deterministic name reservation (never another lane's) before provisioning
    // anything makes this run self-healing instead of failing on NAMES_OCCUPIED.
    await sweepPluginObjects(admin, SUITE_KEY, RESERVED_INSTALLATION_IDS)
    appPool = new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 6 })
    installTenantContextPoolHardening(appPool)
    db = new Kysely<any>({
      dialect: new PostgresDialect({
        pool: appPool,
        onCreateConnection: async (connection) => {
          await connection.executeQuery(CompiledQuery.raw('SET SESSION AUTHORIZATION sara_app'))
        },
      }),
    })
    service = new ReleaseLifecycleService(deps())
    await admin.query(
      'INSERT INTO public.tenant (id, name) VALUES ($1::uuid, $2), ($3::uuid, $4)',
      [tenantA, `plat105-a-${tenantA.slice(0, 8)}`, tenantB, `plat105-b-${tenantB.slice(0, 8)}`]
    )
  })

  afterAll(async () => {
    await db?.destroy().catch(() => undefined)
    if (!admin) return
    const client = await admin.connect()
    try {
      // Disposable database: the append-only triggers are skipped for this cleanup only.
      await client.query('BEGIN')
      await client.query("SET LOCAL session_replication_role = 'replica'")
      const ids = installations.map((installation) => installation.installationId)
      for (const text of [
        'DELETE FROM public.plugin_installation_migration WHERE installation_id = ANY($1::uuid[])',
        'DELETE FROM public.plugin_audit WHERE installation_id = ANY($1::uuid[])',
        'DELETE FROM public.plugin_permission_grant WHERE installation_id = ANY($1::uuid[])',
        'DELETE FROM public.plugin_permission_approval WHERE installation_id = ANY($1::uuid[])',
        'DELETE FROM public.plugin_publication WHERE installation_id = ANY($1::uuid[])',
        'DELETE FROM public.plugin_release WHERE installation_id = ANY($1::uuid[])',
        'DELETE FROM public.plugin_installation WHERE id = ANY($1::uuid[])',
      ]) {
        await client.query(text, [ids])
      }
      await client.query('DELETE FROM public.plugin_audit WHERE plugin_id = ANY($1::uuid[])', [
        pluginIds,
      ])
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
    client.release()
    await appPool?.end().catch(() => undefined)
    await admin.end()
    expect(leftovers).toEqual([])
  })

  it('stage -> test -> activate: draft becomes testing then active, pointer generation 1, audited', async () => {
    const inst = await createInstallation(tenantA)
    const versionId = await createVersion(inst.pluginId, [NOTE])
    const staged = await service.stage({ ...base(inst), pluginVersionId: versionId })
    expect(staged).toEqual({
      releaseId: staged.releaseId,
      status: 'staged',
      previousReleaseId: null,
    })
    expect(await publication(inst)).toBeUndefined()

    const tested = await service.test({ ...base(inst), releaseId: staged.releaseId })
    expect(tested).toMatchObject({ status: 'eligible', applied: ['0001_note'] })
    expect((await release(staged.releaseId)).status).toBe('eligible')
    expect((await installationRow(inst)).state).toBe('testing')
    expect(await ledgerKeys(inst)).toEqual(['0001_note'])
    expect(await publication(inst)).toBeUndefined()

    // Repeating test is idempotent and applies nothing.
    expect(await service.test({ ...base(inst), releaseId: staged.releaseId })).toMatchObject({
      alreadyEligible: true,
      applied: [],
    })

    // The dev-control manifest declares permissions: the first activation needs an approval.
    await expectRefused(
      service.activate({ ...base(inst), releaseId: staged.releaseId }),
      'permission_approval_required'
    )
    expect(await publication(inst)).toBeUndefined()
    await approve(inst, staged.releaseId)
    const epochBefore = (await installationRow(inst)).epoch
    const activated = await service.activate({ ...base(inst), releaseId: staged.releaseId })
    expect(activated).toEqual({
      activeReleaseId: staged.releaseId,
      previousActiveReleaseId: null,
      generation: 1,
      changed: true,
    })
    expect(await publication(inst)).toEqual({ active: staged.releaseId, generation: 1 })
    expect((await release(staged.releaseId)).status).toBe('eligible')
    const row = await installationRow(inst)
    expect(row.state).toBe('active')
    expect(row.epoch).toBeGreaterThan(epochBefore)

    // Repeated activation is a no-op, not a new generation.
    expect((await service.activate({ ...base(inst), releaseId: staged.releaseId })).changed).toBe(
      false
    )
    expect((await publication(inst))?.generation).toBe(1)

    expect(
      (await audits(inst, RELEASE_LIFECYCLE_AUDIT_OPERATIONS.stage)).map((a) => a.result)
    ).toEqual(['succeeded'])
    expect(
      (await audits(inst, RELEASE_LIFECYCLE_AUDIT_OPERATIONS.test)).map((a) => a.result)
    ).toEqual(['succeeded'])
    const activation = await audits(inst, RELEASE_LIFECYCLE_AUDIT_OPERATIONS.activate)
    expect(activation.map((a) => [a.result, a.reason])).toEqual([
      ['denied', 'permission_approval_required'],
      ['succeeded', null],
    ])
    expect(activation[1]!.actor_type).toBe('platform_admin')
    expect(activation[1]!.metadata_json.permission_diff.added.length).toBeGreaterThan(0)
    expect(activation[1]!.after_json).toMatchObject({ active_release_id: staged.releaseId })
  })

  it('a failed test marks the release failed and leaves the active publication unchanged', async () => {
    const inst = await createInstallation(tenantA)
    const active = await ship(inst, [NOTE], { approve: true })
    const before = await publication(inst)

    const failing = await createVersion(inst.pluginId, [NOTE, FAILS])
    const { releaseId } = await service.stage({ ...base(inst), pluginVersionId: failing })
    expect((await release(releaseId)).previous).toBe(active)
    const error = await service.test({ ...base(inst), releaseId }).then(
      () => null,
      (caught: unknown) => caught
    )
    expect(error).toBeInstanceOf(ReleaseLifecycleStorageFailedError)
    expect((error as ReleaseLifecycleStorageFailedError).storageCode).toBe('migration_failed')
    expect((error as ReleaseLifecycleStorageFailedError).releaseMarkedFailed).toBe(true)

    expect((await release(releaseId)).status).toBe('failed')
    expect(await publication(inst)).toEqual(before)
    expect((await release(active)).status).toBe('eligible')
    expect(await ledgerKeys(inst)).toEqual(['0001_note'])
    expect((await installationRow(inst)).state).toBe('active')
    // A failed release can neither be tested again nor activated.
    await expectRefused(service.test({ ...base(inst), releaseId }), 'release_status_refused')
    await expectRefused(service.activate({ ...base(inst), releaseId }), 'release_status_refused')
    expect(await publication(inst)).toEqual(before)
  })

  it('update then rollback: pointer returns, newer storage and its data stay untouched', async () => {
    const inst = await createInstallation(tenantA)
    const v1 = await ship(inst, [NOTE], { approve: true })
    const v2 = await ship(inst, [NOTE, TAG])
    expect(await publication(inst)).toEqual({ active: v2, generation: 2 })
    expect((await release(v1)).status).toBe('retired')
    expect((await release(v2)).previous).toBe(v1)

    await admin.query(
      `INSERT INTO ${quoteIdentifier(inst.schemaName)}.tag (tenant_id, label) VALUES ($1::uuid, 'kept')`,
      [inst.tenantId]
    )
    await admin.query(
      `INSERT INTO ${quoteIdentifier(inst.schemaName)}.note (tenant_id, body) VALUES ($1::uuid, 'kept')`,
      [inst.tenantId]
    )

    const rolled = await service.rollback({ ...base(inst), expectedActiveReleaseId: v2 })
    expect(rolled).toEqual({
      activeReleaseId: v1,
      previousActiveReleaseId: v2,
      generation: 3,
      changed: true,
    })
    expect(await publication(inst)).toEqual({ active: v1, generation: 3 })
    expect((await release(v1)).status).toBe('eligible')
    expect((await release(v2)).status).toBe('retired')
    expect(await ledgerKeys(inst)).toEqual(['0001_note', '0002_tag'])
    const tagRows = await admin.query(`SELECT label FROM ${quoteIdentifier(inst.schemaName)}.tag`)
    expect(tagRows.rows).toEqual([{ label: 'kept' }])
    const noteRows = await admin.query(`SELECT body FROM ${quoteIdentifier(inst.schemaName)}.note`)
    expect(noteRows.rows).toEqual([{ body: 'kept' }])

    const rollbackAudit = await audits(inst, RELEASE_LIFECYCLE_AUDIT_OPERATIONS.rollback)
    expect(rollbackAudit).toHaveLength(1)
    expect(rollbackAudit[0]!.metadata_json).toMatchObject({
      storage_untouched: true,
      storage_ahead_of_target: ['0002_tag'],
    })
    // v1 has no previous release: a second rollback has no target and changes nothing.
    await expectRefused(service.rollback(base(inst)), 'no_rollback_target')
    expect(await publication(inst)).toEqual({ active: v1, generation: 3 })
  })

  it('refuses illegal transitions, each with a denied audit and no change', async () => {
    const inst = await createInstallation(tenantA)
    const versionId = await createVersion(inst.pluginId, [NOTE])
    // Activation needs a testing/active installation; a draft one is refused.
    const { releaseId } = await service.stage({ ...base(inst), pluginVersionId: versionId })
    await expectRefused(
      service.activate({ ...base(inst), releaseId }),
      'installation_state_refused'
    )
    await expectRefused(service.rollback(base(inst)), 'installation_state_refused')
    await expectRefused(service.completeUninstall(base(inst)), 'installation_state_refused')

    // A staged but untested release of a testing installation is refused.
    await admin.query(`UPDATE public.plugin_installation SET state = 'testing' WHERE id = $1`, [
      inst.installationId,
    ])
    await expectRefused(service.activate({ ...base(inst), releaseId }), 'release_status_refused')
    await expectRefused(service.rollback(base(inst)), 'no_active_release')
    await expectRefused(
      service.stage({ ...base(inst), pluginVersionId: randomUUID() }),
      'plugin_version_not_visible'
    )
    await expectRefused(
      service.test({ ...base(inst), releaseId: randomUUID() }),
      'release_not_found'
    )
    expect(await publication(inst)).toBeUndefined()
    expect((await release(releaseId)).status).toBe('staged')
    const denied = await audits(inst, RELEASE_LIFECYCLE_AUDIT_OPERATIONS.activate)
    expect(denied.map((a) => [a.result, a.reason])).toEqual([
      ['denied', 'installation_state_refused'],
      ['denied', 'release_status_refused'],
    ])

    // An eligible release staged over an older pointer is refused as stale lineage.
    const r1 = await ship(inst, [NOTE], { approve: true })
    const vA = await createVersion(inst.pluginId, [NOTE])
    const vB = await createVersion(inst.pluginId, [NOTE])
    const a = await service.stage({ ...base(inst), pluginVersionId: vA })
    const b = await service.stage({ ...base(inst), pluginVersionId: vB })
    await service.test({ ...base(inst), releaseId: a.releaseId })
    await service.test({ ...base(inst), releaseId: b.releaseId })
    await service.activate({ ...base(inst), releaseId: a.releaseId })
    await expectRefused(
      service.activate({ ...base(inst), releaseId: b.releaseId }),
      'release_lineage_stale'
    )
    expect((await publication(inst))?.active).toBe(a.releaseId)
    expect((await release(r1)).status).toBe('retired')

    // Without a bundle store, test refuses before anything runs.
    const noStore = new ReleaseLifecycleService(deps({ bundleReader: null }))
    const vC = await createVersion(inst.pluginId, [NOTE])
    const c = await service.stage({ ...base(inst), pluginVersionId: vC })
    await expectRefused(
      noStore.test({ ...base(inst), releaseId: c.releaseId }),
      'bundle_store_unavailable'
    )
    expect((await release(c.releaseId)).status).toBe('staged')
  })

  it('never crosses tenants: another tenant sees neither installation nor release', async () => {
    const instA = await createInstallation(tenantA)
    const instB = await createInstallation(tenantB)
    const releaseA = await ship(instA, [NOTE], { approve: true })
    const before = await publication(instA)
    const versionA = await createVersion(instA.pluginId, [NOTE])

    // Tenant B naming tenant A's installation: invisible under RLS.
    await expectRefused(
      service.stage({ ...base(instA, tenantB), pluginVersionId: versionA }),
      'installation_not_found'
    )
    await expectRefused(
      service.activate({ ...base(instA, tenantB), releaseId: releaseA }),
      'installation_not_found'
    )
    await expectRefused(service.rollback(base(instA, tenantB)), 'installation_not_found')
    await expectRefused(service.requestUninstall(base(instA, tenantB)), 'installation_not_found')
    // Tenant A's release named under tenant B's own installation: not that installation's release.
    await expectRefused(
      service.activate({ ...base(instB), releaseId: releaseA }),
      'installation_state_refused'
    )
    await expectRefused(service.test({ ...base(instB), releaseId: releaseA }), 'release_not_found')
    // Tenant A's plugin version under tenant B's installation of another plugin.
    await expectRefused(
      service.stage({ ...base(instB), pluginVersionId: versionA }),
      'plugin_version_not_visible'
    )
    expect(await publication(instA)).toEqual(before)
    expect(await publication(instB)).toBeUndefined()
    expect((await installationRow(instA)).state).toBe('active')
    // No audit row was written into tenant A for tenant B's attempts.
    const denied = await admin.query(
      `SELECT count(*)::int AS n FROM public.plugin_audit
        WHERE installation_id = $1::uuid AND result = 'denied'`,
      [instA.installationId]
    )
    expect(denied.rows[0].n).toBe(0)
  })

  it('uninstall: refused for non-empty storage; empty storage goes pending, then uninstalled', async () => {
    const full = await createInstallation(tenantA)
    await ship(full, [NOTE], { approve: true })
    await expectRefused(service.requestUninstall(base(full)), 'storage_not_empty')
    expect((await installationRow(full)).state).toBe('active')
    expect(await ledgerKeys(full)).toEqual(['0001_note'])
    const deniedUninstall = await audits(full, RELEASE_LIFECYCLE_AUDIT_OPERATIONS.uninstall_request)
    expect(deniedUninstall.map((a) => [a.result, a.reason])).toEqual([
      ['denied', 'storage_not_empty'],
    ])

    const empty = await createInstallation(tenantA)
    expect(await service.requestUninstall(base(empty))).toEqual({ state: 'uninstall_pending' })
    const pending = await installationRow(empty)
    expect(pending.state).toBe('uninstall_pending')
    expect(pending.uninstall_requested_at).not.toBeNull()
    // A pending uninstall stops every other transition.
    const versionId = await createVersion(empty.pluginId, [NOTE])
    await expectRefused(
      service.stage({ ...base(empty), pluginVersionId: versionId }),
      'installation_state_refused'
    )
    await expectRefused(service.requestUninstall(base(empty)), 'installation_state_refused')
    // Completion needs the reviewed template rollback first.
    await expectRefused(service.completeUninstall(base(empty)), 'storage_still_provisioned')
    await admin.query(buildInstallationStorageRollbackSql({ installationId: empty.installationId }))
    expect(await service.completeUninstall(base(empty))).toEqual({ state: 'uninstalled' })
    const done = await installationRow(empty)
    expect(done.state).toBe('uninstalled')
    expect(done.uninstalled_at).not.toBeNull()
    expect(
      (await audits(empty, RELEASE_LIFECYCLE_AUDIT_OPERATIONS.uninstall_complete)).map((a) => [
        a.result,
        a.reason,
      ])
    ).toEqual([
      ['denied', 'storage_still_provisioned'],
      ['succeeded', null],
    ])
  })

  it('serializes concurrent transitions: one rollback and one activation win, the other refuses', async () => {
    const inst = await createInstallation(tenantA)
    const v1 = await ship(inst, [NOTE], { approve: true })
    const v2 = await ship(inst, [NOTE])
    expect(await publication(inst)).toEqual({ active: v2, generation: 2 })

    const results = await Promise.allSettled([
      service.rollback({ ...base(inst), expectedActiveReleaseId: v2 }),
      service.rollback({ ...base(inst), expectedActiveReleaseId: v2 }),
    ])
    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1)
    const rejected = results.find((result) => result.status === 'rejected') as PromiseRejectedResult
    expect(rejected.reason).toBeInstanceOf(ReleaseLifecycleRefusedError)
    expect((rejected.reason as ReleaseLifecycleRefusedError).code).toBe('active_release_changed')
    expect(await publication(inst)).toEqual({ active: v1, generation: 3 })

    // Two releases staged over the same pointer, activated concurrently.
    const va = await createVersion(inst.pluginId, [NOTE])
    const vb = await createVersion(inst.pluginId, [NOTE])
    const a = await service.stage({ ...base(inst), pluginVersionId: va })
    const b = await service.stage({ ...base(inst), pluginVersionId: vb })
    await service.test({ ...base(inst), releaseId: a.releaseId })
    await service.test({ ...base(inst), releaseId: b.releaseId })
    const activations = await Promise.allSettled([
      service.activate({ ...base(inst), releaseId: a.releaseId }),
      service.activate({ ...base(inst), releaseId: b.releaseId }),
    ])
    const won = activations.filter((result) => result.status === 'fulfilled')
    expect(won).toHaveLength(1)
    const lost = activations.find((result) => result.status === 'rejected') as PromiseRejectedResult
    expect((lost.reason as ReleaseLifecycleRefusedError).code).toBe('release_lineage_stale')
    const final = await publication(inst)
    expect(final?.generation).toBe(4)
    expect([a.releaseId, b.releaseId]).toContain(final?.active)
  })
})
