import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { derivePluginInstallationNames } from '@sara/plugin-contracts'
import { CompiledQuery, Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { installTenantContextPoolHardening } from '../../config/tenant-context-pool'
import { evaluatePointer } from '../gateway/resolution-service'

import { createInstallationIdFactory, sweepPluginObjects } from './__tests__/plugin-db-test-cleanup'
import {
  INSTALLATION_ADMIN_AUDIT_OPERATIONS,
  InstallationAdminRefusedError,
  PluginInstallationAdminService,
} from './installation-admin'
import type { PluginReleaseBundleReader } from './migration-source'
import {
  RELEASE_LIFECYCLE_AUDIT_OPERATIONS,
  ReleaseLifecycleRefusedError,
  ReleaseLifecycleService,
} from './release-lifecycle'

/**
 * Installation administration (create / list / get / disable / enable / permission approval)
 * composed with the PLAT-105 lifecycle, against a disposable Schema V1 database.
 *
 * Both services run on a pool whose every connection is `SET SESSION AUTHORIZATION sara_app`
 * (tenant RLS, no platform-admin bypass). The admin pool (supabase_admin) only seeds catalog and
 * version rows and observes. No storage is provisioned: every release here declares no storage
 * migrations, which is the owner journey's probe case, so `test` needs no schema or role.
 *
 * Run with
 * `SARA_TEST_DB_LOCK_WAIT_SECONDS=900 pnpm test-db run --mode schema-v1 --timeout 600 -- \
 *    pnpm test:integration:core -- src/plugins/installation/installation-admin.integration.test.ts`.
 * Installation ids come from this suite's own deterministic reservation (plugin-db-test-cleanup.ts)
 * via the service's `newInstallationId` seam; beforeAll and afterAll sweep it and afterAll asserts
 * none of this suite's plugin roles or schemas remain.
 */
const enabled =
  process.env.SARA_INTEGRATION_TESTS === '1' && Boolean(process.env.SARA_TEST_ADMIN_DATABASE_URL)

const SUITE_KEY = 'apps/core/plugins/installation/installation-admin.integration.test'
const RESERVED_INSTALLATION_IDS = 16
const installationIds = createInstallationIdFactory(SUITE_KEY, RESERVED_INSTALLATION_IDS)

const REPOSITORY_ROOT = resolve(__dirname, '../../../../..')
const readManifest = (path: string) =>
  JSON.parse(readFileSync(join(REPOSITORY_ROOT, path), 'utf8')) as Record<string, any>
/**
 * The owner journey's probe with its permissions stripped: no permissions, no storage migrations.
 * (Since 0.2.0 the probe declares `secrets.get` for PLG-L02; this suite needs a scope-free plugin.)
 */
const PROBE_MANIFEST: Record<string, any> = {
  ...readManifest('plugins/mvp-light-probe/manifest.json'),
  permissions: [],
}
/** dev-control declares permission scopes; storage is emptied here so no schema is needed. */
const SCOPED_MANIFEST: Record<string, any> = {
  ...readManifest('plugins/dev-control/plugin.manifest.json'),
  storage: { migrations: [] },
}
const SCOPED_KEYS = [...new Set<string>(SCOPED_MANIFEST.permissions.map((p: any) => p.key))].sort()

const hex = (bytes: number): string => randomBytes(bytes).toString('hex')

describe.skipIf(!enabled)('plugin installation administration (sara_app, W1-B + PLAT-106)', () => {
  const tenantA = randomUUID()
  const tenantB = randomUUID()
  const reader: PluginReleaseBundleReader = {
    async readFile() {
      throw new Error('no release in this suite declares storage; the bundle must not be read')
    },
  }
  const pluginIds: string[] = []
  let admin: pg.Pool
  let appPool: pg.Pool
  let db: Kysely<any>
  let installations: PluginInstallationAdminService
  let lifecycle: ReleaseLifecycleService
  let versionCounter = 0
  const actor = { type: 'platform_admin' as const, id: 'install-admin-test' }

  const createPlugin = async (status = 'active'): Promise<string> => {
    const pluginId = randomUUID()
    await admin.query(
      `INSERT INTO public.plugin_catalog (id, slug, name, publisher, trust_level, status)
       VALUES ($1::uuid, $2, 'Install admin test', 'SARA', 'internal', $3)`,
      [pluginId, `inst-admin-${hex(5)}`, status]
    )
    pluginIds.push(pluginId)
    return pluginId
  }

  const createVersion = async (pluginId: string, manifest: Record<string, any>) => {
    versionCounter += 1
    const version = `1.0.${versionCounter}`
    const versionId = randomUUID()
    await admin.query(
      `INSERT INTO public.plugin_version (
         id, plugin_id, version, api_version, manifest_json, bundle_ref, bundle_sha256,
         ui_content_sha256, bundle_size_bytes, signature, signing_key_id, validation_status,
         release_status, released_at)
       VALUES ($1::uuid, $2::uuid, $3, '1', $4::jsonb, $5, $6, $7, 1, '\\x00'::bytea,
               'install-admin-key', 'validated', 'released', now())`,
      [
        versionId,
        pluginId,
        version,
        JSON.stringify({ ...manifest, plugin: { ...manifest.plugin, version } }),
        `test-bundle:${randomUUID()}`,
        hex(32),
        hex(32),
      ]
    )
    return versionId
  }

  const base = (tenantId: string, installationId: string) => ({ tenantId, installationId, actor })

  const installationRow = async (installationId: string) =>
    (
      await admin.query(
        `SELECT state, permission_epoch::int AS epoch, disabled_reason, disabled_at,
                storage_schema, storage_role, created_by_actor_id
           FROM public.plugin_installation WHERE id = $1::uuid`,
        [installationId]
      )
    ).rows[0] as
      | {
          state: string
          epoch: number
          disabled_reason: string | null
          disabled_at: Date | null
          storage_schema: string
          storage_role: string
          created_by_actor_id: string
        }
      | undefined

  const audits = async (installationId: string, operation: string) =>
    (
      await admin.query(
        `SELECT result, reason, actor_type, subject_type, after_json
           FROM public.plugin_audit
          WHERE installation_id = $1::uuid AND operation = $2
          ORDER BY created_at, id`,
        [installationId, operation]
      )
    ).rows as Array<{
      result: string
      reason: string | null
      actor_type: string
      subject_type: string
      after_json: Record<string, any> | null
    }>

  /** The gateway's own serveability decision over the pointer as sara_app sees it. */
  const resolveAs = async (tenantId: string, installationId: string) =>
    db.transaction().execute(async (trx) => {
      await trx.executeQuery(
        CompiledQuery.raw(
          `SELECT set_config('app.tenant_id', $1, true),
                  set_config('app.is_platform_admin', 'false', true)`,
          [tenantId]
        )
      )
      const { rows } = await trx.executeQuery<any>(
        CompiledQuery.raw(
          `SELECT pi.id AS installation_id, pi.tenant_id, pi.state AS installation_state,
                  pp.active_release_id, pp.generation::int AS generation,
                  pp.ui_content_sha256 AS publication_sha, pr.status AS release_status,
                  pr.ui_content_sha256 AS release_sha, pv.release_status AS version_status,
                  pc.status AS catalog_status
             FROM public.plugin_installation pi
             JOIN public.plugin_publication pp
               ON pp.installation_id = pi.id AND pp.tenant_id = pi.tenant_id
             JOIN public.plugin_release pr
               ON pr.id = pp.active_release_id AND pr.tenant_id = pp.tenant_id
              AND pr.installation_id = pp.installation_id
             LEFT JOIN public.plugin_version pv
               ON pv.id = pr.plugin_version_id AND pv.plugin_id = pr.plugin_id
             LEFT JOIN public.plugin_catalog pc ON pc.id = pi.plugin_id
            WHERE pi.id = $1::uuid AND pi.tenant_id = $2::uuid`,
          [installationId, tenantId]
        )
      )
      const row = rows[0]
      if (!row) return { ok: false as const, reason: 'absent' }
      const decision = evaluatePointer({
        installationId: row.installation_id,
        tenantId: row.tenant_id,
        installationState: row.installation_state,
        activeReleaseId: row.active_release_id,
        generation: row.generation,
        publicationContentSha256: row.publication_sha,
        releaseStatus: row.release_status,
        releaseContentSha256: row.release_sha,
        versionReleaseStatus: row.version_status,
        manifestJson: null,
        catalogStatus: row.catalog_status,
      })
      return decision.ok
        ? { ok: true as const, reason: 'serveable' }
        : { ok: false as const, reason: decision.reason }
    })

  const effectiveScopes = async (tenantId: string, installationId: string) =>
    db.transaction().execute(async (trx) => {
      await trx.executeQuery(
        CompiledQuery.raw(`SELECT set_config('app.tenant_id', $1, true)`, [tenantId])
      )
      const { rows } = await trx.executeQuery<{ granted_scopes: string[]; state: string }>(
        CompiledQuery.raw(
          `SELECT granted_scopes, installation_state AS state
             FROM public.plugin_effective_grants($1::uuid)`,
          [installationId]
        )
      )
      return rows[0]
    })

  const expectRefused = async (promise: Promise<unknown>, code: string) => {
    const error = await promise.then(
      () => null,
      (caught: unknown) => caught
    )
    expect(error, `expected refusal ${code}`).toBeInstanceOf(InstallationAdminRefusedError)
    expect((error as InstallationAdminRefusedError).code, (error as Error).message).toBe(code)
  }

  /** create -> stage -> test -> activate, for a release that needs no approval. */
  const shipProbe = async (tenantId: string) => {
    const pluginId = await createPlugin()
    const created = await installations.create({ tenantId, pluginId, actor })
    const versionId = await createVersion(pluginId, PROBE_MANIFEST)
    const { releaseId } = await lifecycle.stage({
      ...base(tenantId, created.installationId),
      pluginVersionId: versionId,
    })
    await lifecycle.test({ ...base(tenantId, created.installationId), releaseId })
    await lifecycle.activate({ ...base(tenantId, created.installationId), releaseId })
    return { pluginId, installationId: created.installationId, releaseId }
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 2 })
    const identity = await admin.query('SELECT session_user::text AS role')
    expect(identity.rows[0].role).toBe('supabase_admin')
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
    installations = new PluginInstallationAdminService({
      db,
      lockTimeoutMs: 10_000,
      statementTimeoutMs: 30_000,
      newInstallationId: () => installationIds.next(),
    })
    lifecycle = new ReleaseLifecycleService({
      db,
      bundleReader: reader,
      lockTimeoutMs: 10_000,
      statementTimeoutMs: 30_000,
    })
    await admin.query(
      'INSERT INTO public.tenant (id, name) VALUES ($1::uuid, $2), ($3::uuid, $4)',
      [
        tenantA,
        `inst-admin-a-${tenantA.slice(0, 8)}`,
        tenantB,
        `inst-admin-b-${tenantB.slice(0, 8)}`,
      ]
    )
  })

  afterAll(async () => {
    await db?.destroy().catch(() => undefined)
    if (!admin) return
    const client = await admin.connect()
    try {
      await client.query('BEGIN')
      // Disposable database: the append-only triggers are skipped for this cleanup only.
      await client.query("SET LOCAL session_replication_role = 'replica'")
      const ids = [...installationIds.issued]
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
    const leftovers = await sweepPluginObjects(client, SUITE_KEY, RESERVED_INSTALLATION_IDS)
    // This suite never provisions storage: no plugin role of its reservation may exist at all.
    const roles = await client.query(
      'SELECT count(*)::int AS n FROM pg_catalog.pg_roles WHERE rolname = ANY($1::text[])',
      [
        installationIds.issued.flatMap((id) => {
          const names = derivePluginInstallationNames(id)
          return [names.roleName, names.ownerRoleName]
        }),
      ]
    )
    client.release()
    await appPool?.end().catch(() => undefined)
    await admin.end()
    expect(leftovers).toEqual([])
    expect(roles.rows[0].n).toBe(0)
  })

  it('create -> stage -> test -> activate: draft installation with derived storage names, audited, serveable', async () => {
    const pluginId = await createPlugin()
    const created = await installations.create({ tenantId: tenantA, pluginId, actor })
    const names = derivePluginInstallationNames(created.installationId)
    expect(created).toEqual({
      installationId: created.installationId,
      state: 'draft',
      storageSchema: names.schemaName,
      storageRole: names.roleName,
    })
    const row = await installationRow(created.installationId)
    expect(row).toMatchObject({
      state: 'draft',
      epoch: 1,
      storage_schema: names.schemaName,
      storage_role: names.roleName,
      created_by_actor_id: actor.id,
    })
    const createAudit = await audits(
      created.installationId,
      INSTALLATION_ADMIN_AUDIT_OPERATIONS.create
    )
    expect(createAudit.map((a) => [a.result, a.actor_type, a.subject_type])).toEqual([
      ['succeeded', 'platform_admin', 'plugin_installation'],
    ])
    // A draft installation has no publication yet: listed without one, not serveable.
    const listedDraft = await installations.list({ tenantId: tenantA })
    expect(listedDraft.find((i) => i.installationId === created.installationId)).toMatchObject({
      state: 'draft',
      pluginId,
      publisher: 'SARA',
      publication: null,
    })
    expect((await resolveAs(tenantA, created.installationId)).reason).toBe('absent')

    const versionId = await createVersion(pluginId, PROBE_MANIFEST)
    const { releaseId } = await lifecycle.stage({
      ...base(tenantA, created.installationId),
      pluginVersionId: versionId,
    })
    const tested = await lifecycle.test({ ...base(tenantA, created.installationId), releaseId })
    expect(tested).toMatchObject({ status: 'eligible', applied: [] })
    // The probe declares no scope, so the first activation needs no approval.
    const activated = await lifecycle.activate({
      ...base(tenantA, created.installationId),
      releaseId,
    })
    expect(activated).toMatchObject({ activeReleaseId: releaseId, generation: 1, changed: true })

    const summary = await installations.get({
      tenantId: tenantA,
      installationId: created.installationId,
    })
    expect(summary).toMatchObject({
      state: 'active',
      pluginSlug: expect.stringMatching(/^inst-admin-/),
      publication: {
        activeReleaseId: releaseId,
        generation: 1,
        releaseStatus: 'eligible',
        pluginVersionId: versionId,
        version: expect.stringMatching(/^1\.0\./),
      },
    })
    // The probe declares no surfaces and no permissions: a publication exists, so `activeVersion`
    // is not null, but both its surfaces and its declared/effective scopes are empty.
    expect(summary.activeVersion).toMatchObject({ surfaces: [], declaredScopes: [] })
    expect(summary.effectiveScopes).toEqual([])
    expect(await resolveAs(tenantA, created.installationId)).toEqual({
      ok: true,
      reason: 'serveable',
    })
  })

  it('disable stops resolution and effective scopes and advances the epoch; enable restores it', async () => {
    const { installationId, releaseId } = await shipProbe(tenantA)
    const before = await installationRow(installationId)
    expect(before?.state).toBe('active')

    const disabled = await installations.disable({
      ...base(tenantA, installationId),
      reason: 'owner pause',
    })
    expect(disabled).toMatchObject({ state: 'disabled', previousState: 'active', changed: true })
    const off = await installationRow(installationId)
    expect(off).toMatchObject({ state: 'disabled', disabled_reason: 'owner pause' })
    expect(off!.disabled_at).not.toBeNull()
    expect(off!.epoch).toBeGreaterThan(before!.epoch)
    expect(disabled.permissionEpoch).toBe(off!.epoch)
    // Resolution: the gateway's decision refuses a disabled installation.
    expect(await resolveAs(tenantA, installationId)).toEqual({
      ok: false,
      reason: 'installation_not_active',
    })
    // Permissions: the single definition of "effective" yields nothing for a disabled installation.
    expect(await effectiveScopes(tenantA, installationId)).toEqual({
      granted_scopes: [],
      state: 'disabled',
    })
    // Lifecycle: a disabled installation cannot be (re)activated.
    const activateError = await lifecycle
      .activate({ ...base(tenantA, installationId), releaseId })
      .catch((caught: unknown) => caught)
    expect(activateError).toBeInstanceOf(ReleaseLifecycleRefusedError)
    expect((activateError as ReleaseLifecycleRefusedError).code).toBe('installation_state_refused')
    // Repeating disable changes nothing and writes no second audit row.
    expect((await installations.disable(base(tenantA, installationId))).changed).toBe(false)

    const enabled = await installations.enable(base(tenantA, installationId))
    expect(enabled).toMatchObject({ state: 'active', previousState: 'disabled', changed: true })
    const on = await installationRow(installationId)
    expect(on).toMatchObject({ state: 'active', disabled_reason: null, disabled_at: null })
    expect(on!.epoch).toBeGreaterThan(off!.epoch)
    expect(await resolveAs(tenantA, installationId)).toEqual({ ok: true, reason: 'serveable' })
    expect((await installations.enable(base(tenantA, installationId))).changed).toBe(false)

    expect(
      (await audits(installationId, INSTALLATION_ADMIN_AUDIT_OPERATIONS.disable)).map((a) => [
        a.result,
        a.after_json?.state,
      ])
    ).toEqual([['succeeded', 'disabled']])
    expect(
      (await audits(installationId, INSTALLATION_ADMIN_AUDIT_OPERATIONS.enable)).map((a) => [
        a.result,
        a.after_json?.state,
      ])
    ).toEqual([['succeeded', 'active']])
  })

  it('disable/enable refuse illegal states with a denied audit; enable without a publication returns to testing', async () => {
    const pluginId = await createPlugin()
    const { installationId } = await installations.create({ tenantId: tenantA, pluginId, actor })
    await expectRefused(
      installations.disable(base(tenantA, installationId)),
      'installation_state_refused'
    )
    await expectRefused(
      installations.enable(base(tenantA, installationId)),
      'installation_state_refused'
    )
    expect((await installationRow(installationId))?.state).toBe('draft')
    // A draft installation has no publication: `activeVersion` is null, not an empty object, and
    // `effectiveScopes` is still read (PLAT-106 answers empty for a non-scope-bearing state).
    const draft = await installations.get({ tenantId: tenantA, installationId })
    expect(draft.activeVersion).toBeNull()
    expect(draft.effectiveScopes).toEqual([])
    expect(
      (await audits(installationId, INSTALLATION_ADMIN_AUDIT_OPERATIONS.disable)).map((a) => [
        a.result,
        a.reason,
      ])
    ).toEqual([['denied', 'installation_state_refused']])

    // testing (tested, never activated) -> disabled -> testing.
    const versionId = await createVersion(pluginId, PROBE_MANIFEST)
    const { releaseId } = await lifecycle.stage({
      ...base(tenantA, installationId),
      pluginVersionId: versionId,
    })
    await lifecycle.test({ ...base(tenantA, installationId), releaseId })
    expect((await installationRow(installationId))?.state).toBe('testing')
    await installations.disable(base(tenantA, installationId))
    expect((await installations.enable(base(tenantA, installationId))).state).toBe('testing')
  })

  it('a release adding scopes needs an approval of exactly its declared set; activation then passes', async () => {
    expect(SCOPED_KEYS.length).toBeGreaterThan(0)
    const pluginId = await createPlugin()
    const { installationId } = await installations.create({ tenantId: tenantA, pluginId, actor })
    const versionId = await createVersion(pluginId, SCOPED_MANIFEST)
    const { releaseId } = await lifecycle.stage({
      ...base(tenantA, installationId),
      pluginVersionId: versionId,
    })
    await lifecycle.test({ ...base(tenantA, installationId), releaseId })
    const required = await lifecycle
      .activate({ ...base(tenantA, installationId), releaseId })
      .catch((caught: unknown) => caught)
    expect((required as ReleaseLifecycleRefusedError).code).toBe('permission_approval_required')

    // Wrong sets are refused, audited, and write no approval.
    await expectRefused(
      installations.approvePermissions({
        ...base(tenantA, installationId),
        releaseId,
        scopes: SCOPED_KEYS.slice(1),
      }),
      'approval_scopes_mismatch'
    )
    await expectRefused(
      installations.approvePermissions({
        ...base(tenantA, installationId),
        releaseId,
        scopes: [...SCOPED_KEYS, 'extra.scope'],
      }),
      'approval_scopes_mismatch'
    )
    await expectRefused(
      installations.approvePermissions({
        ...base(tenantA, installationId),
        releaseId: randomUUID(),
        scopes: SCOPED_KEYS,
      }),
      'release_not_found'
    )
    const none = await admin.query(
      'SELECT count(*)::int AS n FROM public.plugin_permission_approval WHERE installation_id = $1::uuid',
      [installationId]
    )
    expect(none.rows[0].n).toBe(0)

    const approval = await installations.approvePermissions({
      ...base(tenantA, installationId),
      releaseId,
      scopes: [...SCOPED_KEYS].reverse(),
    })
    expect(approval).toMatchObject({ releaseId, declaredScopes: SCOPED_KEYS })
    await expectRefused(
      installations.approvePermissions({
        ...base(tenantA, installationId),
        releaseId,
        scopes: SCOPED_KEYS,
      }),
      'approval_exists'
    )
    const approvalAudit = await audits(
      installationId,
      INSTALLATION_ADMIN_AUDIT_OPERATIONS.permission_approve
    )
    expect(approvalAudit.map((a) => [a.result, a.reason])).toEqual([
      ['denied', 'approval_scopes_mismatch'],
      ['denied', 'approval_scopes_mismatch'],
      ['denied', 'release_not_found'],
      ['succeeded', null],
      ['denied', 'approval_exists'],
    ])
    expect(approvalAudit[3]!.after_json).toMatchObject({
      release_id: releaseId,
      declared_scopes: SCOPED_KEYS,
    })

    const activated = await lifecycle.activate({ ...base(tenantA, installationId), releaseId })
    expect(activated).toMatchObject({ activeReleaseId: releaseId, changed: true })
    const activation = await audits(installationId, RELEASE_LIFECYCLE_AUDIT_OPERATIONS.activate)
    expect(activation.map((a) => a.result)).toEqual(['denied', 'succeeded'])

    // The read carries the active release's declared surfaces (id/title/entry/kind, never the
    // manifest's internal bundle entrypoint path) and declared scopes. `approvePermissions` writes
    // an installation-level allow grant for every approved scope in the same transaction as the
    // approval (dev's PLG-L07, f3a99e32e) -- an approval is no longer a bare declaration, it is
    // also what makes the scope effective -- so the installation's effective scopes already equal
    // the approved set here, with no separate admin step.
    const detail = await installations.get({ tenantId: tenantA, installationId })
    expect(detail.activeVersion).toMatchObject({
      surfaces: [
        {
          id: 'sessions',
          title: 'plugins.devControl.surfaces.sessions',
          entry: '/dev-control/sessions',
          kind: 'page',
        },
      ],
      declaredScopes: SCOPED_KEYS,
    })
    expect(detail.activeVersion?.surfaces[0]).not.toHaveProperty('entrypoint')
    expect(detail.effectiveScopes).toEqual(SCOPED_KEYS)
    expect(await effectiveScopes(tenantA, installationId)).toEqual({
      granted_scopes: SCOPED_KEYS,
      state: 'active',
    })

    // Deny still wins: an installation-level deny for one declared scope drops exactly that scope
    // from the effective set without touching the approval's own declared scopes or the other
    // grants -- `plugin_effective_grants`' own rule, read back here rather than asserted in the
    // abstract.
    const deniedScope = SCOPED_KEYS[0]!
    // A deny never descends from an approval (`plugin_permission_grant_approval_check`): only
    // `effect = 'allow'` carries an `approval_id`, so this row's is NULL.
    await admin.query(
      `INSERT INTO public.plugin_permission_grant
         (tenant_id, installation_id, approval_id, subject_type, subject_id, scope, effect,
          created_by_actor_id)
       VALUES ($1::uuid, $2::uuid, NULL, 'installation', $2::text, $3, 'deny',
               'install-admin-test')`,
      [tenantA, installationId, deniedScope]
    )
    const afterDeny = await installations.get({ tenantId: tenantA, installationId })
    expect(afterDeny.effectiveScopes).toEqual(SCOPED_KEYS.filter((scope) => scope !== deniedScope))
    expect(afterDeny.activeVersion?.declaredScopes).toEqual(SCOPED_KEYS)
    expect(await effectiveScopes(tenantA, installationId)).toEqual({
      granted_scopes: SCOPED_KEYS.filter((scope) => scope !== deniedScope),
      state: 'active',
    })
  })

  it('navigation entries list only active installations with a UI surface, per tenant', async () => {
    // dev-control's manifest declares one page surface (`sessions`) gated by a declared scope.
    expect(SCOPED_MANIFEST.ui.surfaces.length).toBeGreaterThan(0)
    const pluginId = await createPlugin()
    const created = await installations.create({ tenantId: tenantA, pluginId, actor })
    const versionId = await createVersion(pluginId, SCOPED_MANIFEST)
    const { releaseId } = await lifecycle.stage({
      ...base(tenantA, created.installationId),
      pluginVersionId: versionId,
    })
    await lifecycle.test({ ...base(tenantA, created.installationId), releaseId })
    await installations.approvePermissions({
      ...base(tenantA, created.installationId),
      releaseId,
      scopes: SCOPED_KEYS,
    })
    // testing is not active: no entry yet.
    const beforeActivation = await installations.listNavigationEntries({ tenantId: tenantA })
    expect(beforeActivation.map((e) => e.installationId)).not.toContain(created.installationId)

    await lifecycle.activate({ ...base(tenantA, created.installationId), releaseId })
    // A surface-less active installation (the plain probe) never appears.
    const surfaceless = await shipProbe(tenantA)
    const active = await installations.listNavigationEntries({ tenantId: tenantA })
    const entry = active.find((e) => e.installationId === created.installationId)
    expect(entry).toEqual({
      installationId: created.installationId,
      pluginName: 'Install admin test',
      pluginSlug: expect.any(String),
      surface: {
        id: SCOPED_MANIFEST.ui.surfaces[0].key,
        title: SCOPED_MANIFEST.ui.surfaces[0].label_i18n_key,
        entry: SCOPED_MANIFEST.ui.surfaces[0].route,
        kind: SCOPED_MANIFEST.ui.surfaces[0].kind,
      },
      surfaceGranted: true,
    })
    expect(active.map((e) => e.installationId)).not.toContain(surfaceless.installationId)
    expect(
      (await installations.listNavigationEntries({ tenantId: tenantB })).map(
        (e) => e.installationId
      )
    ).not.toContain(created.installationId)

    await installations.disable(base(tenantA, created.installationId))
    expect(
      (await installations.listNavigationEntries({ tenantId: tenantA })).map(
        (e) => e.installationId
      )
    ).not.toContain(created.installationId)
  })

  it('never crosses tenants: tenant B neither sees nor changes tenant A installations', async () => {
    const { installationId, releaseId } = await shipProbe(tenantA)
    const epoch = (await installationRow(installationId))!.epoch

    await expectRefused(
      installations.get({ tenantId: tenantB, installationId }),
      'installation_not_found'
    )
    await expectRefused(
      installations.disable(base(tenantB, installationId)),
      'installation_not_found'
    )
    await expectRefused(
      installations.enable(base(tenantB, installationId)),
      'installation_not_found'
    )
    await expectRefused(
      installations.approvePermissions({
        ...base(tenantB, installationId),
        releaseId,
        scopes: [],
      }),
      'installation_not_found'
    )
    const listedB = await installations.list({ tenantId: tenantB })
    expect(listedB.map((i) => i.installationId)).not.toContain(installationId)
    expect(listedB.every((i) => i.tenantId === tenantB)).toBe(true)
    expect(await resolveAs(tenantB, installationId)).toEqual({ ok: false, reason: 'absent' })

    const after = await installationRow(installationId)
    expect(after).toMatchObject({ state: 'active', epoch })
    const denied = await admin.query(
      `SELECT count(*)::int AS n FROM public.plugin_audit
        WHERE installation_id = $1::uuid AND result = 'denied'`,
      [installationId]
    )
    expect(denied.rows[0].n).toBe(0)
  })

  it('refuses a duplicate, an unknown or blocked plugin and an unknown tenant', async () => {
    const pluginId = await createPlugin()
    const first = await installations.create({ tenantId: tenantA, pluginId, actor })
    await expectRefused(
      installations.create({ tenantId: tenantA, pluginId, actor }),
      'installation_exists'
    )
    const duplicateAudit = await audits(
      first.installationId,
      INSTALLATION_ADMIN_AUDIT_OPERATIONS.create
    )
    expect(duplicateAudit.map((a) => [a.result, a.reason])).toEqual([
      ['succeeded', null],
      ['denied', 'installation_exists'],
    ])
    // The same plugin in another tenant is a separate installation.
    const other = await installations.create({ tenantId: tenantB, pluginId, actor })
    expect(other.installationId).not.toBe(first.installationId)

    await expectRefused(
      installations.create({ tenantId: tenantA, pluginId: randomUUID(), actor }),
      'plugin_not_found'
    )
    const blocked = await createPlugin('blocked')
    await expectRefused(
      installations.create({ tenantId: tenantA, pluginId: blocked, actor }),
      'plugin_not_found'
    )
    await expectRefused(
      installations.create({ tenantId: randomUUID(), pluginId, actor }),
      'tenant_not_found'
    )
    const rows = await admin.query(
      `SELECT count(*)::int AS n FROM public.plugin_installation
        WHERE plugin_id = ANY($1::uuid[])`,
      [[pluginId, blocked]]
    )
    expect(rows.rows[0].n).toBe(2)
    await expectRefused(
      installations.create({ tenantId: 'not-a-uuid', pluginId, actor }),
      'invalid_input'
    )
  })
})
