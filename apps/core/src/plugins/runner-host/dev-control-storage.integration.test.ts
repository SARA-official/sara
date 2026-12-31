import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

import type { JsonValue } from '@sara/plugin-contracts'
import { derivePluginInstallationNames } from '@sara/plugin-contracts'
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
import { createDirectoryBundleReader } from '../installation/migration-source'
import { applyReleaseStorage } from '../installation/storage-installer'
import type { PermissionReauthorizationDecision } from '../permissions/reauthorization'
import { createPluginStoragePool, type PluginStoragePool } from '../storage/pool'

import { runDevelopmentPluginOnce, type DevelopmentPluginRun } from './index'
import {
  composeInstallationRunnerAuthority,
  type InstallationRunnerAuthority,
} from './installation-authority'
import { DEV_CONTROL_PLUGIN, type DevelopmentPluginIdentity } from './release-bundle'

/**
 * PLAT-101 / PLAT-104 / DEV-603 S5: the real consumer, end to end, on a disposable Schema V1
 * database.
 *
 * register (catalog + released version carrying dev-control's REAL manifest) -> installation row
 * -> template v2 provisioning (supabase_admin, test setup only) -> S3 `applyReleaseStorage` of
 * dev-control's REAL migrations from its bundle directory (as sara_app) -> publication, approval and
 * PLAT-106 grants of storage.query + storage.transaction -> dev-control's `workitems.*` handlers
 * invoked through `runDevelopmentPluginOnce`: the real `RunnerSupervisor`, a detached plugin child
 * built by dev-control's own build step, the minted storage authority and the store-backed
 * permission reauthorization port (deny wins, epoch equality) -- nothing in between is a test
 * double except where a test says so (the race wrappers below).
 *
 * Run with
 * `SARA_TEST_DB_LOCK_WAIT_SECONDS=0 pnpm test-db run --mode schema-v1 --timeout 900 -- \
 *    pnpm test:integration:core -- src/plugins/runner-host/dev-control-storage.integration.test.ts`.
 * Every installation id comes from this suite's own deterministic reservation
 * (plugin-db-test-cleanup.ts): beforeAll pre-cleans it first (self-healing a prior interrupted
 * run without touching another lane's roles), and afterAll sweeps it again and asserts none of
 * this suite's own roles/schemas remain.
 */
const enabled =
  process.env.SARA_INTEGRATION_TESTS === '1' && Boolean(process.env.SARA_TEST_ADMIN_DATABASE_URL)

/** Deterministic name reservation for this suite alone (see plugin-db-test-cleanup.ts). */
const SUITE_KEY = 'apps/core/plugins/runner-host/dev-control-storage.integration.test'
const RESERVED_INSTALLATION_IDS = 16
const installationIds = createInstallationIdFactory(SUITE_KEY, RESERVED_INSTALLATION_IDS)

const execFileAsync = promisify(execFile)
const REPOSITORY_ROOT = resolve(__dirname, '../../../../..')
const DEV_CONTROL_ROOT = join(REPOSITORY_ROOT, 'plugins', 'dev-control')
const DEV_CONTROL_BUNDLE_REF = 'repository:plugins/dev-control'
const MANIFEST = JSON.parse(
  readFileSync(join(DEV_CONTROL_ROOT, 'plugin.manifest.json'), 'utf8')
) as Record<string, any>
const STORAGE_SCOPES = ['storage.query', 'storage.transaction'] as const
const RUN_TIMEOUT_MS = 90_000
const T0 = Date.parse('2026-09-28T10:00:00.000Z')
const MINUTE = 60_000

const hex = (bytes: number): string => randomBytes(bytes).toString('hex')

interface Installation {
  readonly tenantId: string
  readonly installationId: string
  readonly pluginId: string
  readonly versionId: string
  readonly releaseId: string
  readonly schemaName: string
  readonly roleName: string
  readonly ownerRoleName: string
}

interface StoredItemView {
  readonly id: string
  readonly refs: { source: string; externalId: string }[]
  readonly title: { value: string; source: string }
  readonly status: { value: string; source: string }
  readonly rawStatus: string
}

const observation = (
  source: string,
  externalId: string,
  title: string,
  rawStatus: string,
  observedAtMs: number
) => ({ observation: { ref: { source, externalId }, title, rawStatus, observedAtMs } })

describe.skipIf(!enabled)('dev-control work items through the real runner (S5)', () => {
  const tenantA = randomUUID()
  const tenantB = randomUUID()
  const userActor = randomUUID()
  const installations: Installation[] = []
  const pluginIds: string[] = []
  const decisions: PermissionReauthorizationDecision[] = []
  const contaminations: Error[] = []
  const pools: PluginStoragePool[] = []
  const bundleReader = createDirectoryBundleReader(({ bundleRef }) =>
    bundleRef === DEV_CONTROL_BUNDLE_REF ? DEV_CONTROL_ROOT : null
  )
  let admin: pg.Pool
  let installerPool: pg.Pool
  let installerDb: Kysely<any>
  let authority: InstallationRunnerAuthority

  let a1: Installation
  let a2: Installation
  let b1: Installation

  const newBrokerPool = (): PluginStoragePool => {
    const pool = createPluginStoragePool({
      connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL!,
      max: 2,
      initializeConnection: async (client) => {
        await client.query('SET SESSION AUTHORIZATION sara_app')
      },
    })
    pools.push(pool)
    return pool
  }

  const newAuthority = (): InstallationRunnerAuthority =>
    composeInstallationRunnerAuthority({
      storage: newBrokerPool(),
      onContamination: (error) => contaminations.push(error),
      onReauthorization: (decision) => decisions.push(decision),
    })

  const createInstallation = async (tenantId: string): Promise<Installation> => {
    const pluginId = randomUUID()
    await admin.query(
      `INSERT INTO public.plugin_catalog (id, slug, name, publisher, trust_level)
       VALUES ($1::uuid, $2, 'SARA Dev Control (S5)', 'SARA', 'internal')`,
      [pluginId, `dev-control-s5-${hex(5)}`]
    )
    pluginIds.push(pluginId)
    const versionId = randomUUID()
    const uiSha = hex(32)
    await admin.query(
      `INSERT INTO public.plugin_version (
         id, plugin_id, version, api_version, manifest_json, bundle_ref, bundle_sha256,
         ui_content_sha256, bundle_size_bytes, signature, signing_key_id, validation_status,
         release_status, released_at)
       VALUES ($1::uuid, $2::uuid, $3, '1', $4::jsonb, $5, $6, $7, 1, '\\x00'::bytea,
               'dev-control-s5-key', 'validated', 'released', now())`,
      [
        versionId,
        pluginId,
        MANIFEST.plugin.version,
        JSON.stringify(MANIFEST),
        DEV_CONTROL_BUNDLE_REF,
        hex(32),
        uiSha,
      ]
    )
    const installationId = installationIds.next()
    const names = derivePluginInstallationNames(installationId)
    await admin.query(
      `INSERT INTO public.plugin_installation
         (id, tenant_id, plugin_id, state, storage_schema, storage_role, created_by_actor_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'active', $4, $5, 'dev-control-s5-test')`,
      [installationId, tenantId, pluginId, names.schemaName, names.roleName]
    )
    const releaseId = randomUUID()
    const installation = { tenantId, installationId, pluginId, versionId, releaseId, ...names }
    installations.push(installation)
    await admin.query(buildInstallationStorageProvisioningSql({ installationId, tenantId }))
    await admin.query(
      `INSERT INTO public.plugin_release (
         id, tenant_id, installation_id, plugin_id, plugin_version_id, bundle_sha256,
         ui_content_sha256, status, created_by_actor_id)
       SELECT $1::uuid, $2::uuid, $3::uuid, $4::uuid, version.id, version.bundle_sha256,
              version.ui_content_sha256, 'eligible', 'dev-control-s5-test'
         FROM public.plugin_version AS version WHERE version.id = $5::uuid`,
      [releaseId, tenantId, installationId, pluginId, versionId]
    )
    const applied = await applyReleaseStorage(
      { tenantId, installationId, releaseId, actor: { type: 'system', id: 'dev-control-s5-test' } },
      { db: installerDb, bundleReader, lockTimeoutMs: 10_000, statementTimeoutMs: 30_000 }
    )
    expect(applied.applied).toEqual(
      MANIFEST.storage.migrations.map((migration: { key: string }) => migration.key)
    )
    await admin.query(
      `INSERT INTO public.plugin_publication
         (installation_id, tenant_id, active_release_id, ui_content_sha256, activated_by_actor_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'dev-control-s5-test')`,
      [installationId, tenantId, releaseId, uiSha]
    )
    const approval = await admin.query(
      `INSERT INTO public.plugin_permission_approval
         (tenant_id, installation_id, release_id, approved_by_actor_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'dev-control-s5-test') RETURNING id`,
      [tenantId, installationId, releaseId]
    )
    for (const scope of STORAGE_SCOPES) {
      await admin.query(
        `INSERT INTO public.plugin_permission_grant
           (tenant_id, installation_id, approval_id, subject_type, subject_id, scope, effect,
            created_by_actor_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'installation', $2::text, $4, 'allow',
                 'dev-control-s5-test')`,
        [tenantId, installationId, approval.rows[0].id, scope]
      )
    }
    return installation
  }

  /** dev-control's identity bound to a REAL installation row (tenant, installation, plugin, release). */
  const identityFor = (
    installation: Installation,
    handlerKey: string,
    overrides: Partial<DevelopmentPluginIdentity['ids']> = {}
  ): DevelopmentPluginIdentity => ({
    ...DEV_CONTROL_PLUGIN,
    handlerKey,
    ids: {
      ...DEV_CONTROL_PLUGIN.ids,
      tenant: installation.tenantId,
      installation: installation.installationId,
      plugin: installation.pluginId,
      pluginVersion: installation.versionId,
      release: installation.releaseId,
      ...overrides,
    },
  })

  const run = (
    installation: Installation,
    handlerKey: string,
    input: JsonValue,
    options: Parameters<typeof runDevelopmentPluginOnce>[2] = { installation: authority }
  ): Promise<DevelopmentPluginRun> =>
    runDevelopmentPluginOnce(identityFor(installation, handlerKey), input, options)

  const completionOf = (outcome: DevelopmentPluginRun) => {
    expect(outcome.outcome.status).toBe('completed')
    if (outcome.outcome.status !== 'completed') throw new Error('run did not complete')
    return outcome.outcome.completion
  }

  const succeeded = async (promise: Promise<DevelopmentPluginRun>): Promise<any> => {
    const completion = completionOf(await promise)
    expect(completion.error, JSON.stringify(completion.error)).toBeNull()
    expect(completion.attemptState).toBe('succeeded')
    return completion.result
  }

  const refused = async (promise: Promise<DevelopmentPluginRun>) => {
    const completion = completionOf(await promise)
    expect(completion.attemptState).not.toBe('succeeded')
    expect(completion.error?.code).toBe('PLUGIN_CAPABILITY_DENIED')
    return completion
  }

  const listItems = async (
    installation: Installation,
    options?: Parameters<typeof runDevelopmentPluginOnce>[2]
  ): Promise<StoredItemView[]> =>
    (await succeeded(run(installation, 'workitems.list', {}, options))).items

  const rowCounts = async (installation: Installation) => {
    const schema = quoteIdentifier(installation.schemaName)
    const { rows } = await admin.query(
      `SELECT (SELECT count(*)::int FROM ${schema}.dev_control_work_item) AS items,
              (SELECT count(*)::int FROM ${schema}.dev_control_work_item_ref) AS refs,
              (SELECT count(*)::int FROM ${schema}.dev_control_work_item
                WHERE tenant_id <> $1::uuid) AS foreign_tenant_rows`,
      [installation.tenantId]
    )
    return rows[0] as { items: number; refs: number; foreign_tenant_rows: number }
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

  const insertGrant = async (
    installation: Installation,
    subjectType: 'installation' | 'user',
    subjectId: string,
    scope: string,
    effect: 'allow' | 'deny'
  ): Promise<string> =>
    (
      await admin.query(
        `INSERT INTO public.plugin_permission_grant
           (tenant_id, installation_id, subject_type, subject_id, scope, effect, created_by_actor_id)
         VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, 'dev-control-s5-test') RETURNING id`,
        [installation.tenantId, installation.installationId, subjectType, subjectId, scope, effect]
      )
    ).rows[0].id

  const revokeGrant = async (id: string): Promise<void> => {
    await admin.query(
      `UPDATE public.plugin_permission_grant
          SET revoked_at = now(), revoked_by_actor_id = 'dev-control-s5-test' WHERE id = $1`,
      [id]
    )
  }

  /** Runs `onFirstUse` once, right before the FIRST reauthorization reaches the store. */
  const racing = (
    base: InstallationRunnerAuthority,
    onFirstUse: () => Promise<void>
  ): InstallationRunnerAuthority => {
    let fired = false
    return {
      ...base,
      permissionStoreFor: base.permissionStoreFor,
      permissionReauthorization: {
        reauthorize: async (input) => {
          if (!fired) {
            fired = true
            await onFirstUse()
          }
          return base.permissionReauthorization.reauthorize(input)
        },
      },
    }
  }

  beforeAll(async () => {
    // dev-control's own build step produces the bundle; Core never compiles a plugin.
    await execFileAsync('node', ['build-bundle.mjs'], { cwd: DEV_CONTROL_ROOT })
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
    authority = newAuthority()
    await admin.query(
      'INSERT INTO public.tenant (id, name) VALUES ($1::uuid, $2), ($3::uuid, $4)',
      [
        tenantA,
        `dev-control-s5-a-${tenantA.slice(0, 8)}`,
        tenantB,
        `dev-control-s5-b-${tenantB.slice(0, 8)}`,
      ]
    )
    a1 = await createInstallation(tenantA)
    a2 = await createInstallation(tenantA)
    b1 = await createInstallation(tenantB)
  }, 180_000)

  afterAll(async () => {
    for (const pool of pools) await pool.end().catch(() => undefined)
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
    // Roles are cluster-global: never leave one behind on the test cluster. Sweep this suite's
    // whole deterministic reservation (not just what `installations` tracked this run), then
    // assert none of this suite's own names remain.
    const leftovers = await sweepPluginObjects(client, SUITE_KEY, RESERVED_INSTALLATION_IDS)
    process.stdout.write(`dev-control-s5 cleanup: own leftover roles=${leftovers.length}\n`)
    client.release()
    await installerPool?.end().catch(() => undefined)
    await admin.end()
    expect(leftovers).toEqual([])
  }, 120_000)

  it(
    'upserts through the real runner into plugin_i_<suffix> and reads it back through storage.query',
    async () => {
      const created = await succeeded(
        run(a1, 'workitems.upsert', observation('github', '42', 'Fix login', 'triage', T0))
      )
      expect(created).toMatchObject({ created: true, revision: 1 })
      // Unknown stays unknown, with the raw string kept.
      expect(created.item.status).toEqual({ value: 'unknown', source: 'github', observedAtMs: T0 })
      expect(created.item.rawStatus).toBe('triage')

      // The rows are in the installation's own schema, bound to its tenant.
      expect(await rowCounts(a1)).toEqual({ items: 1, refs: 1, foreign_tenant_rows: 0 })

      const listed = await succeeded(run(a1, 'workitems.list', {}))
      expect(listed.items).toEqual([created.item])
      expect(listed.coverage).toMatchObject({
        total: 1,
        unknown: 1,
        unmappedRawStatuses: ['triage'],
      })

      // Every storage call passed the store-backed reauthorization, at the current epoch.
      const epoch = await epochOf(a1)
      const own = decisions.filter((decision) => decision.installationId === a1.installationId)
      expect(new Set(own.map((decision) => decision.permission))).toEqual(new Set(STORAGE_SCOPES))
      expect(own.every((decision) => decision.decision === 'allow')).toBe(true)
      expect(own.every((decision) => decision.currentEpoch === epoch)).toBe(true)
      expect(contaminations).toEqual([])
    },
    RUN_TIMEOUT_MS
  )

  it(
    'identity is the source reference, and a manual edit wins against a newer sync',
    async () => {
      // Same title, different reference: a second item, never a title-based dedupe.
      const other = await succeeded(
        run(a1, 'workitems.upsert', observation('github', '43', 'Fix login', 'open', T0))
      )
      expect(other.created).toBe(true)

      const manual = await succeeded(
        run(
          a1,
          'workitems.upsert',
          observation('manual', 'local-1', 'Corrected title', 'open', T0 + MINUTE)
        )
      )
      const github42 = (await listItems(a1)).find((item) =>
        item.refs.some((ref) => ref.source === 'github' && ref.externalId === '42')
      )!
      const merged = await succeeded(
        run(a1, 'workitems.merge', { keep_id: manual.item.id, merge_id: github42.id })
      )
      expect(merged.merged).toBe(true)

      // A newer automated observation of github#42 lands on the merged item and does not revert it.
      const synced = await succeeded(
        run(
          a1,
          'workitems.upsert',
          observation('github', '42', 'Sync title', 'closed', T0 + 2 * MINUTE)
        )
      )
      expect(synced.created).toBe(false)
      expect(synced.item.id).toBe(manual.item.id)
      expect(synced.item.title).toMatchObject({ value: 'Corrected title', source: 'manual' })
      expect(synced.item.status).toMatchObject({ value: 'open', source: 'manual' })

      const items = await listItems(a1)
      expect(items).toHaveLength(2)
      const kept = items.find((item) => item.id === manual.item.id)!
      expect(kept.refs).toEqual([
        { source: 'manual', externalId: 'local-1' },
        { source: 'github', externalId: '42' },
      ])
      expect(await rowCounts(a1)).toEqual({ items: 2, refs: 3, foreign_tenant_rows: 0 })
    },
    RUN_TIMEOUT_MS * 2
  )

  it(
    'a second installation and a second tenant are isolated',
    async () => {
      expect(await listItems(a2)).toEqual([])
      expect(await listItems(b1)).toEqual([])
      const own = await succeeded(
        run(b1, 'workitems.upsert', observation('github', '42', 'Tenant B issue', 'open', T0))
      )
      expect(own.created).toBe(true)
      expect(await rowCounts(b1)).toEqual({ items: 1, refs: 1, foreign_tenant_rows: 0 })
      expect((await listItems(a1)).map((item) => item.title.value)).not.toContain('Tenant B issue')
      expect(await rowCounts(a2)).toEqual({ items: 0, refs: 0, foreign_tenant_rows: 0 })

      // Negative pole: tenant B's identity on tenant A's installation gets no claim at all.
      await expect(
        runDevelopmentPluginOnce(
          identityFor(a1, 'workitems.list', { tenant: tenantB }),
          {},
          { installation: authority }
        )
      ).rejects.toThrow(/installation has no grants row/u)
    },
    RUN_TIMEOUT_MS
  )

  it(
    'a user deny wins for that user; the system actor keeps its grant',
    async () => {
      const before = await rowCounts(a1)
      const deny = await insertGrant(a1, 'user', userActor, 'storage.transaction', 'deny')
      try {
        await refused(
          run(a1, 'workitems.upsert', observation('github', '77', 'Denied', 'open', T0), {
            installation: authority,
            actorId: userActor,
          })
        )
        expect(await rowCounts(a1)).toEqual(before)
        // Reads are not denied for the user.
        expect(await listItems(a1, { installation: authority, actorId: userActor })).toHaveLength(2)
        // Negative pole: the system actor writes under the same epoch.
        expect(
          (
            await succeeded(
              run(a1, 'workitems.upsert', observation('github', '77', 'Allowed', 'open', T0))
            )
          ).created
        ).toBe(true)
      } finally {
        await revokeGrant(deny)
      }

      // At the store: same epoch, deny wins for the user only.
      const denyQuery = await insertGrant(a1, 'user', userActor, 'storage.query', 'deny')
      const epoch = await epochOf(a1)
      try {
        const subject = {
          tenantId: a1.tenantId,
          installationId: a1.installationId,
          pluginId: a1.pluginId,
          pluginSlug: 'dev-control',
          actor: { actor_id: userActor, actor_type: 'user' as const, scopes: [] },
          permissionEpoch: epoch,
          dispatchId: randomUUID(),
          attemptId: randomUUID(),
        }
        const signal = new AbortController().signal
        const forUser = await authority.permissionReauthorization.reauthorize({
          subject,
          permission: 'storage.query',
          signal,
        })
        expect(forUser).toMatchObject({ decision: 'deny', declared: true, granted: false })
        const forSystem = await authority.permissionReauthorization.reauthorize({
          subject: { ...subject, actor: { actor_id: null, actor_type: 'system', scopes: [] } },
          permission: 'storage.query',
          signal,
        })
        expect(forSystem).toMatchObject({ decision: 'allow', granted: true })
      } finally {
        await revokeGrant(denyQuery)
      }
    },
    RUN_TIMEOUT_MS * 2
  )

  it(
    'a grant change between claim and use refuses the call as stale (runner path)',
    async () => {
      const before = await rowCounts(a1)
      const epoch = await epochOf(a1)
      let unrelated: string | null = null
      const completion = await refused(
        run(a1, 'workitems.upsert', observation('github', '88', 'Stale', 'open', T0), {
          installation: racing(authority, async () => {
            unrelated = await insertGrant(
              a1,
              'installation',
              a1.installationId,
              'unrelated.scope',
              'deny'
            )
          }),
        })
      )
      expect(completion.result).toBeNull()
      expect(await epochOf(a1)).toBe(epoch + 1)
      expect(decisions.at(-1)).toMatchObject({
        installationId: a1.installationId,
        decision: 'deny',
        reason: 'stale_epoch',
        heldEpoch: epoch,
        currentEpoch: epoch + 1,
      })
      expect(await rowCounts(a1)).toEqual(before)
      if (unrelated !== null) await revokeGrant(unrelated)

      // Positive pole: a fresh claim at the new epoch writes.
      expect(
        (
          await succeeded(
            run(a1, 'workitems.upsert', observation('github', '88', 'Fresh', 'open', T0))
          )
        ).created
      ).toBe(true)
    },
    RUN_TIMEOUT_MS
  )

  it(
    'without the store-backed port the same run is refused (the development stand-in denies)',
    async () => {
      const before = await rowCounts(a1)
      await refused(
        run(
          a1,
          'workitems.list',
          {},
          {
            permissionStore: authority.permissionStoreFor(a1.tenantId),
            storage: authority.storage,
          }
        )
      )
      expect(await rowCounts(a1)).toEqual(before)
    },
    RUN_TIMEOUT_MS
  )

  it(
    'data survives a new broker pool, a new authority and a new runner (durability)',
    async () => {
      const beforeItems = await listItems(a1)
      for (const pool of pools) await pool.end()
      pools.length = 0
      authority = newAuthority()
      const afterItems = await listItems(a1)
      expect(afterItems).toEqual(beforeItems)
      expect(afterItems.length).toBeGreaterThanOrEqual(4)
      expect(contaminations).toEqual([])
    },
    RUN_TIMEOUT_MS
  )
})
