import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { derivePluginInstallationNames } from '@sara/plugin-contracts'
import { CompiledQuery, Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  buildInstallationStorageProvisioningSql,
  buildInstallationStorageVerificationSql,
  evaluateInstallationStorageFacts,
  quoteIdentifier,
} from '../../../../../scripts/db-v1/plugin-installation-storage-template.mjs'

import { installTenantContextPoolHardening } from '../../config/tenant-context-pool'
import { createInstallationIdFactory, sweepPluginObjects } from './__tests__/plugin-db-test-cleanup'
import { createDirectoryBundleReader, type PluginReleaseBundleReader } from './migration-source'
import {
  INSTALLATION_STORAGE_AUDIT_OPERATION,
  InstallationStorageFailedError,
  InstallationStorageRefusedError,
  applyReleaseStorage,
  installationStorageLockKey,
  type ApplyReleaseStorageInput,
  type InstallationStorageDependencies,
} from './storage-installer'

/**
 * PLAT-101 S3 installation service against a disposable Schema V1 database (template v2 + M9).
 *
 * The installer runs on its own pool whose every connection is `SET SESSION AUTHORIZATION
 * sara_app`, so session_user AND current_user are sara_app — the production condition under
 * which `SET LOCAL ROLE plugin_o_<suffix>` is authorized by sara_app's own SET-only membership,
 * and under which every control-plane read is subject to tenant RLS. The admin pool (the direct
 * supabase_admin session of the test database) only seeds control-plane rows, provisions storage
 * with the reviewed template v2, and observes.
 *
 * Run with
 * `SARA_TEST_DB_LOCK_WAIT_SECONDS=0 pnpm test-db run --mode schema-v1 --timeout 600 -- \
 *    pnpm test:integration:core -- src/plugins/installation/storage-installer.integration.test.ts`.
 * Every plugin role it provisions is cluster-global. Every installation id comes from this
 * suite's own deterministic reservation (plugin-db-test-cleanup.ts): beforeAll pre-cleans it
 * first (self-healing a prior interrupted run without touching another lane's roles), and
 * afterAll sweeps it again and asserts none of this suite's own roles/schemas remain.
 */
const enabled =
  process.env.SARA_INTEGRATION_TESTS === '1' && Boolean(process.env.SARA_TEST_ADMIN_DATABASE_URL)

/**
 * Deterministic name reservation for this suite alone (see plugin-db-test-cleanup.ts). 32 covers
 * the 11 installations this file creates today with headroom for tests added later; raise it if
 * `createInstallationIdFactory` throws "exhausted its reserved ids".
 */
const SUITE_KEY = 'apps/core/plugins/installation/storage-installer.integration.test'
const RESERVED_INSTALLATION_IDS = 32
const installationIds = createInstallationIdFactory(SUITE_KEY, RESERVED_INSTALLATION_IDS)

const REPOSITORY_ROOT = resolve(__dirname, '../../../../..')
const DEV_CONTROL_ROOT = join(REPOSITORY_ROOT, 'plugins', 'dev-control')
const BASE_MANIFEST = JSON.parse(
  readFileSync(join(DEV_CONTROL_ROOT, 'plugin.manifest.json'), 'utf8')
) as Record<string, any>

const hex = (bytes: number): string => randomBytes(bytes).toString('hex')
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

interface TestMigration {
  readonly key: string
  readonly sql: string
  readonly destructive?: boolean
  /** Declare a digest other than the file's (drift). */
  readonly declaredSha256?: string
}

interface Installation {
  readonly tenantId: string
  readonly installationId: string
  readonly pluginId: string
  readonly schemaName: string
  readonly roleName: string
  readonly ownerRoleName: string
}

describe.skipIf(!enabled)('plugin installation storage service (sara_app, template v2, M9)', () => {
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
  let versionCounter = 0

  const deps = (
    overrides: Partial<InstallationStorageDependencies> = {}
  ): InstallationStorageDependencies => ({
    db,
    bundleReader: reader,
    lockTimeoutMs: 10_000,
    statementTimeoutMs: 30_000,
    ...overrides,
  })

  const createPlugin = async (): Promise<string> => {
    const pluginId = randomUUID()
    await admin.query(
      `INSERT INTO public.plugin_catalog (id, slug, name, publisher, trust_level)
       VALUES ($1::uuid, $2, 'PLAT-101 S3 installer', 'SARA', 'internal')`,
      [pluginId, `plat101-s3-${hex(5)}`]
    )
    pluginIds.push(pluginId)
    return pluginId
  }

  const createVersion = async (
    pluginId: string,
    migrations: readonly TestMigration[],
    options: { bundle?: { ref: string; files?: Map<string, string> }; manifest?: unknown } = {}
  ): Promise<string> => {
    versionCounter += 1
    const version = `1.0.${versionCounter}`
    const bundleRef = options.bundle?.ref ?? `test-bundle:${randomUUID()}`
    const files = options.bundle?.files ?? new Map<string, string>()
    const declared = migrations.map((migration) => {
      const path = `sql/${migration.key}.sql`
      files.set(path, migration.sql)
      return {
        key: migration.key,
        path,
        sha256: migration.declaredSha256 ?? sha256(migration.sql),
        destructive: migration.destructive ?? false,
      }
    })
    bundles.set(bundleRef, files)
    const manifest = options.manifest ?? {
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
               'plat101-s3-key', 'validated', 'released', now())`,
      [versionId, pluginId, version, JSON.stringify(manifest), bundleRef, hex(32), hex(32)]
    )
    return versionId
  }

  const createInstallation = async (tenantId: string): Promise<Installation> => {
    const pluginId = await createPlugin()
    const installationId = installationIds.next()
    const names = derivePluginInstallationNames(installationId)
    await admin.query(
      `INSERT INTO public.plugin_installation
         (id, tenant_id, plugin_id, state, storage_schema, storage_role, created_by_actor_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'active', $4, $5, 'plat101-s3-test')`,
      [installationId, tenantId, pluginId, names.schemaName, names.roleName]
    )
    const installation = { tenantId, installationId, pluginId, ...names }
    installations.push(installation)
    await admin.query(buildInstallationStorageProvisioningSql({ installationId, tenantId }))
    return installation
  }

  const createRelease = async (
    installation: Installation,
    versionId: string,
    status = 'staged'
  ): Promise<string> => {
    const releaseId = randomUUID()
    await admin.query(
      `INSERT INTO public.plugin_release (
         id, tenant_id, installation_id, plugin_id, plugin_version_id, bundle_sha256,
         ui_content_sha256, status, created_by_actor_id)
       SELECT $1::uuid, $2::uuid, $3::uuid, $4::uuid, version.id, version.bundle_sha256,
              version.ui_content_sha256, $6, 'plat101-s3-test'
         FROM public.plugin_version AS version WHERE version.id = $5::uuid`,
      [
        releaseId,
        installation.tenantId,
        installation.installationId,
        installation.pluginId,
        versionId,
        status,
      ]
    )
    return releaseId
  }

  const input = (
    installation: Installation,
    releaseId: string,
    extra: Partial<ApplyReleaseStorageInput> = {}
  ): ApplyReleaseStorageInput => ({
    tenantId: installation.tenantId,
    installationId: installation.installationId,
    releaseId,
    actor: { type: 'system', id: 'plat101-s3-test' },
    ...extra,
  })

  const ledgerKeys = async (installation: Installation): Promise<string[]> =>
    (
      await admin.query(
        `SELECT migration_key FROM public.plugin_installation_migration
          WHERE installation_id = $1::uuid ORDER BY ordinal`,
        [installation.installationId]
      )
    ).rows.map((row) => row.migration_key)

  const releaseState = async (releaseId: string) =>
    (
      await admin.query(
        'SELECT status, failure_json FROM public.plugin_release WHERE id = $1::uuid',
        [releaseId]
      )
    ).rows[0] as { status: string; failure_json: Record<string, unknown> | null }

  const auditRows = async (releaseId: string) =>
    (
      await admin.query(
        `SELECT result, reason, metadata_json, actor_type, actor_id, tenant_id::text AS tenant_id
           FROM public.plugin_audit
          WHERE subject_type = 'plugin_release' AND subject_id = $1 AND operation = $2
          ORDER BY created_at, id`,
        [releaseId, INSTALLATION_STORAGE_AUDIT_OPERATION]
      )
    ).rows as Array<{
      result: string
      reason: string | null
      metadata_json: Record<string, unknown>
      actor_type: string
      actor_id: string
      tenant_id: string
    }>

  /** Every relation, constraint, policy and ACL of one installation schema, as text. */
  const catalogSnapshot = async (installation: Installation): Promise<string> =>
    JSON.stringify(
      (
        await admin.query(
          `SELECT relation.relname, relation.relkind, relation.relacl::text,
                  relation.relrowsecurity, relation.relforcerowsecurity,
                  (SELECT pg_catalog.array_agg(conname ORDER BY conname)
                     FROM pg_catalog.pg_constraint WHERE conrelid = relation.oid) AS constraints,
                  (SELECT pg_catalog.array_agg(polname ORDER BY polname)
                     FROM pg_catalog.pg_policy WHERE polrelid = relation.oid) AS policies
             FROM pg_catalog.pg_class AS relation
            WHERE relation.relnamespace = pg_catalog.to_regnamespace($1)
            ORDER BY relation.relname`,
          [installation.schemaName]
        )
      ).rows
    )

  const relationExists = async (installation: Installation, name: string): Promise<boolean> =>
    (
      await admin.query('SELECT pg_catalog.to_regclass($1) IS NOT NULL AS present', [
        `${installation.schemaName}.${name}`,
      ])
    ).rows[0].present

  const comparator = async (installation: Installation) => {
    const facts = await admin.query(
      buildInstallationStorageVerificationSql({ installationId: installation.installationId })
    )
    return evaluateInstallationStorageFacts(facts.rows[0], {
      installationId: installation.installationId,
    })
  }

  const expectRefused = async (promise: Promise<unknown>, code: string) => {
    const error = await promise.then(
      () => null,
      (caught: unknown) => caught
    )
    expect(error, `expected refusal ${code}`).toBeInstanceOf(InstallationStorageRefusedError)
    expect((error as InstallationStorageRefusedError).code).toBe(code)
    return error as InstallationStorageRefusedError
  }

  const expectFailed = async (promise: Promise<unknown>, code: string) => {
    const error = await promise.then(
      () => null,
      (caught: unknown) => caught
    )
    expect(error, `expected failure ${code}`).toBeInstanceOf(InstallationStorageFailedError)
    expect((error as InstallationStorageFailedError).code, (error as Error).message).toBe(code)
    return error as InstallationStorageFailedError
  }

  const NOTE_TABLE: TestMigration = {
    key: '0001_note',
    sql: `CREATE TABLE note (
            id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
            tenant_id uuid NOT NULL,
            body text NOT NULL DEFAULT ''
          );
          CREATE INDEX note_tenant_idx ON note (tenant_id, id);`,
  }
  const TAG_TABLE: TestMigration = {
    key: '0002_tag',
    sql: `CREATE SEQUENCE tag_export_seq;
          CREATE TABLE tag (
            tenant_id uuid NOT NULL,
            note_id bigint NOT NULL REFERENCES note (id) ON DELETE CASCADE,
            label text NOT NULL,
            PRIMARY KEY (tenant_id, note_id, label)
          );`,
  }

  let a1: Installation
  let a2: Installation
  let b1: Installation
  let b2: Installation

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 2 })
    const identity = await admin.query('SELECT session_user::text AS role')
    expect(identity.rows[0].role).toBe('supabase_admin')
    // Pre-clean: a prior run of this exact suite may have been interrupted before its own
    // afterAll ran, leaving cluster-global plugin_o_/plugin_r_ roles behind. Sweeping this
    // suite's own deterministic name reservation (never another lane's) before provisioning
    // anything makes this run self-healing instead of failing on NAMES_OCCUPIED.
    await sweepPluginObjects(admin, SUITE_KEY, RESERVED_INSTALLATION_IDS)
    appPool = new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 4 })
    installTenantContextPoolHardening(appPool)
    db = new Kysely<any>({
      dialect: new PostgresDialect({
        pool: appPool,
        onCreateConnection: async (connection) => {
          await connection.executeQuery(CompiledQuery.raw('SET SESSION AUTHORIZATION sara_app'))
        },
      }),
    })
    await admin.query(
      'INSERT INTO public.tenant (id, name) VALUES ($1::uuid, $2), ($3::uuid, $4)',
      [
        tenantA,
        `plat101-s3-a-${tenantA.slice(0, 8)}`,
        tenantB,
        `plat101-s3-b-${tenantB.slice(0, 8)}`,
      ]
    )
    a1 = await createInstallation(tenantA)
    a2 = await createInstallation(tenantA)
    b1 = await createInstallation(tenantB)
    b2 = await createInstallation(tenantB)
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
    client.release()
    await appPool?.end().catch(() => undefined)
    await admin.end()
    expect(leftovers).toEqual([])
  })

  it('runs as sara_app (session and current user) without platform privilege', async () => {
    const result = await db.connection().execute((connection) =>
      connection.executeQuery<{ session: string; current: string; bypass: boolean }>(
        CompiledQuery.raw(
          `SELECT session_user::text AS session, current_user::text AS current,
                    (SELECT rolbypassrls FROM pg_catalog.pg_roles WHERE rolname = current_user) AS bypass`
        )
      )
    )
    expect(result.rows[0]).toEqual({ session: 'sara_app', current: 'sara_app', bypass: false })
  })

  it('fresh apply on 2 tenants x 2 installations: ledger, audit, hardening, comparator', async () => {
    for (const installation of [a1, a2, b1, b2]) {
      const versionId = await createVersion(installation.pluginId, [NOTE_TABLE])
      const releaseId = await createRelease(installation, versionId)
      const result = await applyReleaseStorage(input(installation, releaseId), deps())
      expect(result).toEqual({ plan: 'fresh', applied: ['0001_note'] })
      expect(await ledgerKeys(installation)).toEqual(['0001_note'])
      const audit = await auditRows(releaseId)
      expect(audit.map((row) => [row.result, row.tenant_id])).toEqual([
        ['succeeded', installation.tenantId],
      ])
      expect(audit[0]!.metadata_json).toMatchObject({ migration_key: '0001_note', ordinal: 1 })
      const evaluation = await comparator(installation)
      expect(evaluation.violations).toEqual([])
      expect(evaluation).toMatchObject({ ok: true, populated: true })
      expect((await releaseState(releaseId)).status).toBe('staged')
    }

    // The plugin SQL declared no CHECK, RLS or policy: the provisioner's hardening is what binds
    // the rows. Runtime role, tenant A context: own tenant writes, another tenant is refused by
    // the CHECK and invisible by FORCE RLS.
    const client = await admin.connect()
    try {
      await client.query('BEGIN')
      await client.query('SET LOCAL SESSION AUTHORIZATION sara_app')
      await client.query(`SET LOCAL ROLE ${quoteIdentifier(a1.roleName)}`)
      await client.query("SELECT pg_catalog.set_config('app.tenant_id', $1, true)", [tenantA])
      await client.query(
        `INSERT INTO ${quoteIdentifier(a1.schemaName)}.note (tenant_id, body)
                          VALUES ($1::uuid, 'a')`,
        [tenantA]
      )
      const note = `${quoteIdentifier(a1.schemaName)}.note`
      // Tenant A context, tenant B row: the forced RLS policy's WITH CHECK refuses it.
      await client.query('SAVEPOINT cross_tenant')
      await expect(
        client.query(`INSERT INTO ${note} (tenant_id, body) VALUES ($1::uuid, 'b')`, [tenantB])
      ).rejects.toMatchObject({ code: '42501' })
      await client.query('ROLLBACK TO SAVEPOINT cross_tenant')
      // Tenant B context, tenant B row: RLS admits it, the injected tenant CHECK refuses it.
      await client.query("SELECT pg_catalog.set_config('app.tenant_id', $1, true)", [tenantB])
      await expect(
        client.query(`INSERT INTO ${note} (tenant_id, body) VALUES ($1::uuid, 'b')`, [tenantB])
      ).rejects.toMatchObject({ code: '23514', constraint: 'sara_tenant_binding' })
      await client.query('ROLLBACK TO SAVEPOINT cross_tenant')
      // ROLLBACK TO SAVEPOINT also rolled the tenant context back to A; tenant B sees nothing.
      await client.query("SELECT pg_catalog.set_config('app.tenant_id', $1, true)", [tenantB])
      const hidden = await client.query(
        `SELECT count(*)::int AS n FROM ${quoteIdentifier(a1.schemaName)}.note`
      )
      expect(hidden.rows[0].n).toBe(0)
      await client.query('SAVEPOINT cross_installation')
      await expect(
        client.query(`SELECT count(*) FROM ${quoteIdentifier(a2.schemaName)}.note`)
      ).rejects.toMatchObject({ code: '42501' })
    } finally {
      await client.query('ROLLBACK').catch(() => undefined)
      client.release()
    }
  })

  it('upgrade applies only the appended migration; a second run is a no-op', async () => {
    const versionId = await createVersion(a1.pluginId, [NOTE_TABLE, TAG_TABLE])
    const releaseId = await createRelease(a1, versionId)
    expect(await applyReleaseStorage(input(a1, releaseId), deps())).toEqual({
      plan: 'upgrade',
      applied: ['0002_tag'],
    })
    expect(await ledgerKeys(a1)).toEqual(['0001_note', '0002_tag'])
    expect((await comparator(a1)).ok).toBe(true)

    const auditBefore = (await auditRows(releaseId)).length
    expect(await applyReleaseStorage(input(a1, releaseId), deps())).toEqual({
      plan: 'no_op',
      applied: [],
    })
    expect(await ledgerKeys(a1)).toEqual(['0001_note', '0002_tag'])
    expect((await auditRows(releaseId)).length).toBe(auditBefore)
  })

  it('refuses digest drift and an undeclared applied migration; marks the release failed', async () => {
    // a1 ledger: 0001_note, 0002_tag.
    const drifted = await createVersion(a1.pluginId, [
      { ...NOTE_TABLE, sql: `${NOTE_TABLE.sql}\n-- edited after it ran` },
      TAG_TABLE,
    ])
    const driftRelease = await createRelease(a1, drifted)
    const drift = await expectFailed(
      applyReleaseStorage(input(a1, driftRelease), deps()),
      'plan_refused'
    )
    expect(drift.message).toMatch(/was applied with digest/u)
    expect(drift.releaseMarkedFailed).toBe(true)
    expect(await releaseState(driftRelease)).toMatchObject({
      status: 'failed',
      failure_json: { code: 'plan_refused' },
    })

    const dropped = await createVersion(a1.pluginId, [NOTE_TABLE])
    const droppedRelease = await createRelease(a1, dropped)
    const undeclared = await expectFailed(
      applyReleaseStorage(input(a1, droppedRelease), deps()),
      'plan_refused'
    )
    expect(undeclared.message).toMatch(/does not declare/u)

    const inserted = await createVersion(a1.pluginId, [
      NOTE_TABLE,
      { key: '0001b_inserted', sql: 'CREATE TABLE inserted (tenant_id uuid NOT NULL);' },
      TAG_TABLE,
    ])
    const insertedRelease = await createRelease(a1, inserted)
    const midList = await expectFailed(
      applyReleaseStorage(input(a1, insertedRelease), deps()),
      'plan_refused'
    )
    expect(midList.message).toMatch(/prefix of the declared order/u)
    expect(await relationExists(a1, 'inserted')).toBe(false)
    expect(await ledgerKeys(a1)).toEqual(['0001_note', '0002_tag'])
    expect((await auditRows(insertedRelease)).map((row) => row.result)).toEqual(['failed'])

    // A bundle file whose bytes differ from the manifest digest is refused before parsing.
    const tamperedFiles = new Map<string, string>()
    const tamperedRef = `test-bundle:${randomUUID()}`
    const tampered = await createVersion(
      b2.pluginId,
      [
        NOTE_TABLE,
        { key: '0002_tampered', sql: 'CREATE TABLE tampered (tenant_id uuid NOT NULL);' },
      ],
      { bundle: { ref: tamperedRef, files: tamperedFiles } }
    )
    tamperedFiles.set('sql/0002_tampered.sql', 'CREATE TABLE swapped (tenant_id uuid NOT NULL);')
    const tamperedRelease = await createRelease(b2, tampered)
    const source = await expectFailed(
      applyReleaseStorage(input(b2, tamperedRelease), deps()),
      'migration_source_refused'
    )
    expect(source.details).toMatchObject({ source_code: 'migration_digest_mismatch' })
    expect(await relationExists(b2, 'swapped')).toBe(false)
    expect(await ledgerKeys(b2)).toEqual(['0001_note'])
  })

  it('a failing migration leaves ledger, schema and publication unchanged; release failed', async () => {
    // a2 ledger: 0001_note. Publish that release, then fail an upgrade.
    const goodVersion = await createVersion(a2.pluginId, [NOTE_TABLE])
    const publishedRelease = await createRelease(a2, goodVersion, 'eligible')
    expect((await applyReleaseStorage(input(a2, publishedRelease), deps())).plan).toBe('no_op')
    await admin.query(
      `INSERT INTO public.plugin_publication (
         installation_id, tenant_id, active_release_id, ui_content_sha256, generation,
         activated_by_actor_id)
       SELECT installation_id, tenant_id, id, ui_content_sha256, 1, 'plat101-s3-test'
         FROM public.plugin_release WHERE id = $1::uuid`,
      [publishedRelease]
    )
    const publicationBefore = (
      await admin.query('SELECT * FROM public.plugin_publication WHERE installation_id = $1', [
        a2.installationId,
      ])
    ).rows
    const snapshotBefore = await catalogSnapshot(a2)

    const failing = await createVersion(a2.pluginId, [
      NOTE_TABLE,
      {
        key: '0002_fails',
        sql: `CREATE TABLE half_done (tenant_id uuid NOT NULL);
              ALTER TABLE note ADD COLUMN half_done_marker text;
              SELECT 1 / 0;`,
      },
    ])
    const failingRelease = await createRelease(a2, failing)
    const failure = await expectFailed(
      applyReleaseStorage(input(a2, failingRelease), deps()),
      'migration_failed'
    )
    expect(failure.details).toMatchObject({ sqlstate: '22012' })
    expect(failure.migrationKey).toBe('0002_fails')

    expect(await ledgerKeys(a2)).toEqual(['0001_note'])
    expect(await relationExists(a2, 'half_done')).toBe(false)
    expect(await catalogSnapshot(a2)).toBe(snapshotBefore)
    const marker = await admin.query(
      `SELECT count(*)::int AS n FROM pg_catalog.pg_attribute
        WHERE attrelid = pg_catalog.to_regclass($1) AND attname = 'half_done_marker'`,
      [`${a2.schemaName}.note`]
    )
    expect(marker.rows[0].n).toBe(0)
    expect(await releaseState(failingRelease)).toMatchObject({
      status: 'failed',
      failure_json: { code: 'migration_failed', migration_key: '0002_fails' },
    })
    expect((await auditRows(failingRelease)).map((row) => [row.result, row.reason])).toEqual([
      ['failed', 'migration_failed'],
    ])
    const publicationAfter = (
      await admin.query('SELECT * FROM public.plugin_publication WHERE installation_id = $1', [
        a2.installationId,
      ])
    ).rows
    expect(publicationAfter).toEqual(publicationBefore)
    expect((await releaseState(publishedRelease)).status).toBe('eligible')

    // A failed release is not retried; a new release is required.
    await expectRefused(
      applyReleaseStorage(input(a2, failingRelease), deps()),
      'release_status_refused'
    )
  })

  it('resumes after a crash between two migrations', async () => {
    const steps: TestMigration[] = [
      { key: '0002_crash_one', sql: 'CREATE TABLE crash_one (tenant_id uuid NOT NULL);' },
      { key: '0003_crash_two', sql: 'CREATE TABLE crash_two (tenant_id uuid NOT NULL);' },
      { key: '0004_crash_three', sql: 'CREATE TABLE crash_three (tenant_id uuid NOT NULL);' },
    ]
    const versionId = await createVersion(b1.pluginId, [NOTE_TABLE, ...steps])
    const releaseId = await createRelease(b1, versionId)
    const crash = new Error('process died after the first commit')
    await expect(
      applyReleaseStorage(
        input(b1, releaseId),
        deps({
          onMigrationApplied: () => {
            throw crash
          },
        })
      )
    ).rejects.toBe(crash)
    expect(await ledgerKeys(b1)).toEqual(['0001_note', '0002_crash_one'])
    expect((await releaseState(releaseId)).status).toBe('staged')

    expect(await applyReleaseStorage(input(b1, releaseId), deps())).toEqual({
      plan: 'upgrade',
      applied: ['0003_crash_two', '0004_crash_three'],
    })
    expect(await ledgerKeys(b1)).toEqual([
      '0001_note',
      '0002_crash_one',
      '0003_crash_two',
      '0004_crash_three',
    ])
    expect((await comparator(b1)).ok).toBe(true)
  })

  it('serializes two concurrent runs with the advisory lock', async () => {
    const installation = await createInstallation(tenantB)
    const slow = (index: number): TestMigration => ({
      key: `000${index}_slow`,
      sql: `CREATE TABLE slow_${index} (tenant_id uuid NOT NULL); SELECT pg_catalog.pg_sleep(0.3);`,
    })
    const versionId = await createVersion(installation.pluginId, [slow(1), slow(2), slow(3)])
    const releaseId = await createRelease(installation, versionId)
    const [first, second] = await Promise.all([
      applyReleaseStorage(input(installation, releaseId), deps()),
      applyReleaseStorage(input(installation, releaseId), deps()),
    ])
    expect([...first.applied, ...second.applied].sort()).toEqual([
      '0001_slow',
      '0002_slow',
      '0003_slow',
    ])
    expect(await ledgerKeys(installation)).toEqual(['0001_slow', '0002_slow', '0003_slow'])
    expect((await auditRows(releaseId)).filter((row) => row.result === 'succeeded')).toHaveLength(3)

    // Negative pole: while another session holds the installation's lock, a run with a short
    // lock timeout is refused as busy, applies nothing and does not fail the release.
    const next = await createVersion(installation.pluginId, [
      slow(1),
      slow(2),
      slow(3),
      { key: '0004_after_lock', sql: 'CREATE TABLE after_lock (tenant_id uuid NOT NULL);' },
    ])
    const nextRelease = await createRelease(installation, next)
    const holder = await admin.connect()
    try {
      await holder.query('BEGIN')
      await holder.query(
        'SELECT pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended($1, 0))',
        [installationStorageLockKey(installation.installationId)]
      )
      await expectRefused(
        applyReleaseStorage(input(installation, nextRelease), deps({ lockTimeoutMs: 300 })),
        'installation_busy'
      )
      await holder.query('ROLLBACK')
    } finally {
      holder.release()
    }
    expect(await relationExists(installation, 'after_lock')).toBe(false)
    expect((await releaseState(nextRelease)).status).toBe('staged')
    expect((await applyReleaseStorage(input(installation, nextRelease), deps())).applied).toEqual([
      '0004_after_lock',
    ])
  })

  it('refuses an uninstall_pending installation and applies nothing', async () => {
    const installation = await createInstallation(tenantA)
    const versionId = await createVersion(installation.pluginId, [NOTE_TABLE])
    const releaseId = await createRelease(installation, versionId)
    await admin.query(
      `UPDATE public.plugin_installation
          SET state = 'uninstall_pending', uninstall_requested_at = now() WHERE id = $1::uuid`,
      [installation.installationId]
    )
    await expectRefused(
      applyReleaseStorage(input(installation, releaseId), deps()),
      'installation_state_refused'
    )
    expect(await ledgerKeys(installation)).toEqual([])
    expect(await relationExists(installation, 'note')).toBe(false)
    expect((await releaseState(releaseId)).status).toBe('staged')
    expect((await auditRows(releaseId)).map((row) => [row.result, row.reason])).toEqual([
      ['denied', 'installation_state_refused'],
    ])

    // Negative pole: the same release on the same installation, back to active, applies.
    await admin.query(
      `UPDATE public.plugin_installation
          SET state = 'active', uninstall_requested_at = NULL WHERE id = $1::uuid`,
      [installation.installationId]
    )
    expect((await applyReleaseStorage(input(installation, releaseId), deps())).applied).toEqual([
      '0001_note',
    ])
  })

  it('refuses a destructive migration without approval, applies it with approval', async () => {
    const installation = await createInstallation(tenantA)
    const base = await createVersion(installation.pluginId, [NOTE_TABLE, TAG_TABLE])
    await applyReleaseStorage(input(installation, await createRelease(installation, base)), deps())
    const destructive: TestMigration = {
      key: '0003_drop_tag',
      sql: 'DROP TABLE tag; DROP SEQUENCE tag_export_seq;',
      destructive: true,
    }
    const versionId = await createVersion(installation.pluginId, [
      NOTE_TABLE,
      TAG_TABLE,
      destructive,
    ])
    const releaseId = await createRelease(installation, versionId)
    await expectRefused(
      applyReleaseStorage(input(installation, releaseId), deps()),
      'destructive_not_approved'
    )
    expect(await relationExists(installation, 'tag')).toBe(true)
    expect((await releaseState(releaseId)).status).toBe('staged')

    // The same statements declared NOT destructive are refused as undeclared destructive.
    const undeclared = await createVersion(installation.pluginId, [
      NOTE_TABLE,
      TAG_TABLE,
      { ...destructive, key: '0003_sneaky_drop', destructive: false },
    ])
    const undeclaredRelease = await createRelease(installation, undeclared)
    await expectFailed(
      applyReleaseStorage(
        input(installation, undeclaredRelease, { approveDestructive: true }),
        deps()
      ),
      'undeclared_destructive'
    )
    expect(await relationExists(installation, 'tag')).toBe(true)

    expect(
      await applyReleaseStorage(
        input(installation, releaseId, { approveDestructive: true }),
        deps()
      )
    ).toEqual({ plan: 'upgrade', applied: ['0003_drop_tag'] })
    expect(await relationExists(installation, 'tag')).toBe(false)
    const ledger = await admin.query(
      `SELECT destructive FROM public.plugin_installation_migration
        WHERE installation_id = $1::uuid AND migration_key = '0003_drop_tag'`,
      [installation.installationId]
    )
    expect(ledger.rows).toEqual([{ destructive: true }])
    expect((await comparator(installation)).ok).toBe(true)
  })

  it('never executes guard-refused DDL (catalog unchanged in both installations)', async () => {
    const installation = await createInstallation(tenantB)
    const other = b2
    const beforeOwn = await catalogSnapshot(installation)
    const beforeOther = await catalogSnapshot(other)
    const escapes = [
      `CREATE TABLE guarded (tenant_id uuid NOT NULL);
       SET ROLE ${quoteIdentifier(other.ownerRoleName)};
       CREATE TABLE ${quoteIdentifier(other.schemaName)}.leak (tenant_id uuid NOT NULL);`,
      `CREATE TABLE guarded (tenant_id uuid NOT NULL);
       SELECT pg_catalog.set_config('app.tenant_id', '${tenantA}', true);`,
      `CREATE TABLE guarded (tenant_id uuid NOT NULL);
       DO $$ BEGIN EXECUTE 'CREATE TABLE guarded_two (tenant_id uuid NOT NULL)'; END $$;`,
      `CREATE TABLE guarded (tenant_id uuid NOT NULL); COMMIT; CREATE TABLE after_commit (id int);`,
    ]
    for (const [index, sql] of escapes.entries()) {
      const versionId = await createVersion(installation.pluginId, [
        { key: `0001_escape_${index}`, sql },
      ])
      const releaseId = await createRelease(installation, versionId)
      await expectFailed(
        applyReleaseStorage(input(installation, releaseId), deps()),
        'sql_guard_refused'
      )
      expect(await catalogSnapshot(installation)).toBe(beforeOwn)
      expect(await catalogSnapshot(other)).toBe(beforeOther)
      expect(await ledgerKeys(installation)).toEqual([])
    }
    expect(await relationExists(installation, 'guarded')).toBe(false)
    expect(await relationExists(other, 'leak')).toBe(false)

    // Negative pole: the same CREATE TABLE alone passes the guard and is applied.
    const allowed = await createVersion(installation.pluginId, [
      { key: '0001_guarded', sql: 'CREATE TABLE guarded (tenant_id uuid NOT NULL);' },
    ])
    await applyReleaseStorage(
      input(installation, await createRelease(installation, allowed)),
      deps()
    )
    expect(await relationExists(installation, 'guarded')).toBe(true)
    expect(await catalogSnapshot(other)).toBe(beforeOther)
  })

  it('refuses shapes the hardening or the catalog postflight cannot accept', async () => {
    const installation = await createInstallation(tenantA)
    const cases: Array<[string, string, string]> = [
      ['no tenant column', 'CREATE TABLE bare (id int PRIMARY KEY);', 'hardening_failed'],
      ['nullable tenant column', 'CREATE TABLE loose (tenant_id uuid);', 'hardening_failed'],
      [
        'view',
        'CREATE TABLE base (tenant_id uuid NOT NULL); CREATE VIEW peek AS SELECT tenant_id FROM base;',
        'hardening_failed',
      ],
      [
        'grant to PUBLIC',
        'CREATE TABLE shared (tenant_id uuid NOT NULL); GRANT SELECT ON shared TO PUBLIC;',
        'postflight_failed',
      ],
      [
        'widened policy',
        `CREATE TABLE widened (tenant_id uuid NOT NULL);
         CREATE POLICY everything ON widened FOR SELECT TO ${quoteIdentifier(installation.roleName)} USING (true);`,
        'postflight_failed',
      ],
      [
        'unlogged table',
        'CREATE UNLOGGED TABLE fleeting (tenant_id uuid NOT NULL);',
        'postflight_failed',
      ],
    ]
    const before = await catalogSnapshot(installation)
    for (const [label, sql, code] of cases) {
      const versionId = await createVersion(installation.pluginId, [{ key: '0001_shape', sql }])
      const releaseId = await createRelease(installation, versionId)
      const failure = await expectFailed(
        applyReleaseStorage(input(installation, releaseId), deps()),
        code
      )
      expect(failure.message, label).toBeTruthy()
      expect(await catalogSnapshot(installation), label).toBe(before)
      expect(await ledgerKeys(installation), label).toEqual([])
    }
  })

  it('denies cross-tenant and cross-installation attempts', async () => {
    const versionId = await createVersion(b2.pluginId, [
      NOTE_TABLE,
      { key: '0002_cross', sql: 'CREATE TABLE cross_tenant (tenant_id uuid NOT NULL);' },
    ])
    const releaseB2 = await createRelease(b2, versionId)
    const ledgerBefore = await ledgerKeys(b2)

    // Tenant A names tenant B's installation: RLS makes it absent.
    await expectRefused(
      applyReleaseStorage({ ...input(b2, releaseB2), tenantId: tenantA }, deps()),
      'installation_not_found'
    )
    // Tenant A's own installation paired with tenant B's release.
    await expectRefused(
      applyReleaseStorage({ ...input(a1, releaseB2) }, deps()),
      'release_not_found'
    )
    // Same tenant, another installation's release.
    const releaseB1 = await createRelease(b1, await createVersion(b1.pluginId, [NOTE_TABLE]))
    await expectRefused(
      applyReleaseStorage({ ...input(b2, releaseB1) }, deps()),
      'release_not_found'
    )
    expect(await ledgerKeys(b2)).toEqual(ledgerBefore)
    expect(await relationExists(b2, 'cross_tenant')).toBe(false)
    expect((await releaseState(releaseB2)).status).toBe('staged')
    // Only the attempt through tenant A's own installation is auditable, and only in tenant A.
    expect(
      (await auditRows(releaseB2)).map((row) => [row.result, row.reason, row.tenant_id])
    ).toEqual([['denied', 'release_not_found', tenantA]])

    // Negative pole: the rightful tenant applies the same release.
    expect((await applyReleaseStorage(input(b2, releaseB2), deps())).applied).toEqual([
      '0002_cross',
    ])
  })

  it('applies the current dev-control migrations from its bundle; the 0.1.0 file is refused', async () => {
    const devControlReader = createDirectoryBundleReader(({ bundleRef }) =>
      bundleRef === 'repository:plugins/dev-control' ? DEV_CONTROL_ROOT : null
    )
    const installation = await createInstallation(tenantA)
    const versionId = await createVersion(installation.pluginId, [], {
      bundle: { ref: 'repository:plugins/dev-control' },
      manifest: BASE_MANIFEST,
    })
    const releaseId = await createRelease(installation, versionId)
    const result = await applyReleaseStorage(
      input(installation, releaseId),
      deps({ bundleReader: devControlReader })
    )
    expect(result.applied).toEqual(
      BASE_MANIFEST.storage.migrations.map((migration: { key: string }) => migration.key)
    )
    const evaluation = await comparator(installation)
    expect(evaluation.violations).toEqual([])

    // Negative pole: 0.1.0 declared 0001 (no tenant_id, IF NOT EXISTS); the service refuses it.
    const legacyPath = 'sql/0001_dev_control_installation_state.sql'
    const legacySql = readFileSync(join(DEV_CONTROL_ROOT, legacyPath), 'utf8')
    const legacyInstallation = await createInstallation(tenantB)
    const legacyVersion = await createVersion(legacyInstallation.pluginId, [], {
      bundle: { ref: 'repository:plugins/dev-control' },
      manifest: {
        ...BASE_MANIFEST,
        plugin: { ...BASE_MANIFEST.plugin, version: '0.1.0' },
        storage: {
          migrations: [
            {
              key: '0001_dev_control_installation_state',
              path: legacyPath,
              sha256: sha256(legacySql),
              destructive: false,
            },
          ],
        },
      },
    })
    const legacyRelease = await createRelease(legacyInstallation, legacyVersion)
    const failure = await expectFailed(
      applyReleaseStorage(
        input(legacyInstallation, legacyRelease),
        deps({ bundleReader: devControlReader })
      ),
      'hardening_failed'
    )
    expect(failure.details).toMatchObject({ hardening_code: 'tenant_column_missing' })
    expect(await ledgerKeys(legacyInstallation)).toEqual([])
  })
})
