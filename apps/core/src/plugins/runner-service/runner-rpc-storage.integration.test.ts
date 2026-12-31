import { execFile } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

import {
  RUNNER_RPC_ROUTES,
  RunnerClaimNextResponseSchema,
  derivePluginInstallationNames,
  type JsonValue,
  type RunnerRpcSubject,
  type RunnerWireClaim,
} from '@sara/plugin-contracts'
import { CompiledQuery, Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import {
  buildInstallationStorageProvisioningSql,
  quoteIdentifier,
} from '../../../../../scripts/db-v1/plugin-installation-storage-template.mjs'
import { createDirectoryBundleReader } from '../installation/migration-source'
import { applyReleaseStorage } from '../installation/storage-installer'
import type { PermissionReauthorizationDecision } from '../permissions/reauthorization'
import {
  composeInstallationRunnerAuthority,
  type InstallationRunnerAuthority,
} from '../runner-host/installation-authority'
import { DEV_CONTROL_PLUGIN, type DevelopmentPluginIdentity } from '../runner-host/release-bundle'
import { createPluginStoragePool, type PluginStoragePool } from '../storage/pool'

import { startRpcHarness, type RpcHarness } from './__tests__/rpc-harness'
import { enqueueDevelopmentPluginRun } from './development-work'

/**
 * TD-046 S2: the S5 dev-control storage path, end to end THROUGH the runner RPC, on a disposable
 * Schema V1 database.
 *
 * Same fixture as `runner-host/dev-control-storage.integration.test.ts` (real manifest, template v2
 * provisioning, S3 `applyReleaseStorage`, PLAT-106 grants), but the `RunnerSupervisor` in this test
 * process reaches Core only over loopback HTTP: claims, lease, outcome, audit, log, permission
 * reauthorization, storage scope/query/transaction and idempotency all cross
 * `/internal/plugin-runner/v1/*`, and Core serves them from its own minted storage authority and
 * store-backed reauthorization port. Negative poles: tenant isolation, user deny, a stale epoch,
 * and a subject swap on a live claim at the storage port (403, audited, no rows touched).
 *
 * Run with
 * `SARA_TEST_DB_LOCK_WAIT_SECONDS=0 pnpm test-db run --mode schema-v1 --timeout 900 -- \
 *    pnpm test:integration:core -- src/plugins/runner-service/runner-rpc-storage.integration.test.ts`.
 * afterAll drops every schema and role it provisioned and asserts none is left on the cluster.
 */
const enabled =
  process.env.SARA_INTEGRATION_TESTS === '1' && Boolean(process.env.SARA_TEST_ADMIN_DATABASE_URL)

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
const TEST_ACTOR = 'td046-s2-rpc-test'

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

const observation = (source: string, externalId: string, title: string, rawStatus: string) => ({
  observation: { ref: { source, externalId }, title, rawStatus, observedAtMs: T0 },
})

describe.skipIf(!enabled)('dev-control storage through the runner RPC (TD-046 S2)', () => {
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
  let harness: RpcHarness
  let a1: Installation
  let b1: Installation

  const createInstallation = async (tenantId: string): Promise<Installation> => {
    const pluginId = randomUUID()
    await admin.query(
      `INSERT INTO public.plugin_catalog (id, slug, name, publisher, trust_level)
       VALUES ($1::uuid, $2, 'SARA Dev Control (TD-046 S2)', 'SARA', 'internal')`,
      [pluginId, `dev-control-s2-${hex(5)}`]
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
               'dev-control-s2-key', 'validated', 'released', now())`,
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
    const installationId = randomUUID()
    const names = derivePluginInstallationNames(installationId)
    await admin.query(
      `INSERT INTO public.plugin_installation
         (id, tenant_id, plugin_id, state, storage_schema, storage_role, created_by_actor_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'active', $4, $5, $6)`,
      [installationId, tenantId, pluginId, names.schemaName, names.roleName, TEST_ACTOR]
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
              version.ui_content_sha256, 'eligible', $6
         FROM public.plugin_version AS version WHERE version.id = $5::uuid`,
      [releaseId, tenantId, installationId, pluginId, versionId, TEST_ACTOR]
    )
    const applied = await applyReleaseStorage(
      { tenantId, installationId, releaseId, actor: { type: 'system', id: TEST_ACTOR } },
      { db: installerDb, bundleReader, lockTimeoutMs: 10_000, statementTimeoutMs: 30_000 }
    )
    expect(applied.applied).toEqual(
      MANIFEST.storage.migrations.map((migration: { key: string }) => migration.key)
    )
    await admin.query(
      `INSERT INTO public.plugin_publication
         (installation_id, tenant_id, active_release_id, ui_content_sha256, activated_by_actor_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5)`,
      [installationId, tenantId, releaseId, uiSha, TEST_ACTOR]
    )
    const approval = await admin.query(
      `INSERT INTO public.plugin_permission_approval
         (tenant_id, installation_id, release_id, approved_by_actor_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, $4) RETURNING id`,
      [tenantId, installationId, releaseId, TEST_ACTOR]
    )
    for (const scope of STORAGE_SCOPES) {
      await admin.query(
        `INSERT INTO public.plugin_permission_grant
           (tenant_id, installation_id, approval_id, subject_type, subject_id, scope, effect,
            created_by_actor_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'installation', $2::text, $4, 'allow', $5)`,
        [tenantId, installationId, approval.rows[0].id, scope, TEST_ACTOR]
      )
    }
    return installation
  }

  const identityFor = (
    installation: Installation,
    handlerKey: string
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
    },
  })

  const runRpc = async (
    installation: Installation,
    handlerKey: string,
    input: JsonValue,
    options: Parameters<RpcHarness['run']>[2] = { installation: authority }
  ) => {
    const { outcome, settled } = await harness.run(
      identityFor(installation, handlerKey),
      input,
      options
    )
    expect(outcome.status).toBe('completed')
    if (outcome.status !== 'completed') throw new Error('run did not complete')
    expect(settled).toMatchObject({ status: 'committed' })
    return outcome.completion
  }

  const succeeded = async (promise: ReturnType<typeof runRpc>): Promise<any> => {
    const completion = await promise
    expect(completion.error, JSON.stringify(completion.error)).toBeNull()
    expect(completion.attemptState).toBe('succeeded')
    return completion.result
  }

  const refused = async (promise: ReturnType<typeof runRpc>) => {
    const completion = await promise
    expect(completion.attemptState).not.toBe('succeeded')
    expect(completion.error?.code).toBe('PLUGIN_CAPABILITY_DENIED')
    return completion
  }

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
         VALUES ($1::uuid, $2::uuid, $3, $4, $5, $6, $7) RETURNING id`,
        [
          installation.tenantId,
          installation.installationId,
          subjectType,
          subjectId,
          scope,
          effect,
          TEST_ACTOR,
        ]
      )
    ).rows[0].id

  const revokeGrant = async (id: string): Promise<void> => {
    await admin.query(
      `UPDATE public.plugin_permission_grant
          SET revoked_at = now(), revoked_by_actor_id = $2 WHERE id = $1`,
      [id, TEST_ACTOR]
    )
  }

  const rpc = (route: keyof typeof RUNNER_RPC_ROUTES, payload: unknown) =>
    harness.app.inject({
      method: 'POST',
      url: RUNNER_RPC_ROUTES[route],
      remoteAddress: '127.0.0.1',
      headers: { authorization: `Bearer ${harness.serviceToken}` },
      payload: payload as Record<string, unknown>,
    })

  beforeAll(async () => {
    await execFileAsync('node', ['build-bundle.mjs'], { cwd: DEV_CONTROL_ROOT })
    admin = new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 2 })
    expect((await admin.query('SELECT session_user::text AS role')).rows[0].role).toBe(
      'supabase_admin'
    )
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
    const pool = createPluginStoragePool({
      connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL!,
      max: 2,
      initializeConnection: async (client) => {
        await client.query('SET SESSION AUTHORIZATION sara_app')
      },
    })
    pools.push(pool)
    authority = composeInstallationRunnerAuthority({
      storage: pool,
      onContamination: (error) => contaminations.push(error),
      onReauthorization: (decision) => decisions.push(decision),
    })
    await admin.query(
      'INSERT INTO public.tenant (id, name) VALUES ($1::uuid, $2), ($3::uuid, $4)',
      [
        tenantA,
        `dev-control-s2-a-${tenantA.slice(0, 8)}`,
        tenantB,
        `dev-control-s2-b-${tenantB.slice(0, 8)}`,
      ]
    )
    a1 = await createInstallation(tenantA)
    b1 = await createInstallation(tenantB)
    harness = await startRpcHarness()
  }, 180_000)

  afterAll(async () => {
    await harness?.close().catch(() => undefined)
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
    // Roles are cluster-global: never leave one behind on the test cluster.
    for (const installation of installations) {
      await client
        .query(`DROP SCHEMA IF EXISTS ${quoteIdentifier(installation.schemaName)} CASCADE`)
        .catch(() => undefined)
      for (const roleName of [installation.roleName, installation.ownerRoleName]) {
        const exists = await client.query('SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = $1', [
          roleName,
        ])
        if (exists.rowCount === 0) continue
        await client
          .query(`DROP OWNED BY ${quoteIdentifier(roleName)} CASCADE`)
          .catch(() => undefined)
        await client.query(`DROP ROLE ${quoteIdentifier(roleName)}`)
      }
    }
    const pluginRoles = await client.query(
      "SELECT rolname FROM pg_catalog.pg_roles WHERE rolname ~ '^plugin_[or]_'"
    )
    process.stdout.write(
      `td046-s2 cleanup: plugin_[or]_ roles on cluster=${pluginRoles.rowCount}\n`
    )
    client.release()
    await installerPool?.end().catch(() => undefined)
    await admin.end()
    expect(pluginRoles.rows).toEqual([])
  }, 120_000)

  it(
    'upserts and lists through the RPC into plugin_i_<suffix>, reauthorized at the current epoch',
    async () => {
      const created = await succeeded(
        runRpc(a1, 'workitems.upsert', observation('github', '42', 'Fix login', 'triage'))
      )
      expect(created).toMatchObject({ created: true, revision: 1 })
      expect(await rowCounts(a1)).toEqual({ items: 1, refs: 1, foreign_tenant_rows: 0 })

      const listed = await succeeded(runRpc(a1, 'workitems.list', {}))
      expect(listed.items).toEqual([created.item])

      const epoch = await epochOf(a1)
      const own = decisions.filter((decision) => decision.installationId === a1.installationId)
      expect(new Set(own.map((decision) => decision.permission))).toEqual(new Set(STORAGE_SCOPES))
      expect(own.every((decision) => decision.decision === 'allow')).toBe(true)
      expect(own.every((decision) => decision.currentEpoch === epoch)).toBe(true)
      expect(contaminations).toEqual([])
      // Every storage call crossed the wire, and none was refused at the claim.
      expect(
        harness.events.filter(
          (event) =>
            event.type === 'runner_rpc.claim_rejected' ||
            event.type === 'runner_rpc.subject_mismatch'
        )
      ).toEqual([])
      expect(harness.client.activeClaims()).toBe(0)
    },
    RUN_TIMEOUT_MS
  )

  it(
    'keeps a second tenant isolated through the RPC',
    async () => {
      const own = await succeeded(
        runRpc(b1, 'workitems.upsert', observation('github', '42', 'Tenant B issue', 'open'))
      )
      expect(own.created).toBe(true)
      expect(await rowCounts(b1)).toEqual({ items: 1, refs: 1, foreign_tenant_rows: 0 })
      const listed = await succeeded(runRpc(a1, 'workitems.list', {}))
      expect(
        listed.items.map((item: { title: { value: string } }) => item.title.value)
      ).not.toContain('Tenant B issue')
    },
    RUN_TIMEOUT_MS
  )

  it(
    'lets a user deny win for that user through the RPC, and not for the system actor',
    async () => {
      const before = await rowCounts(a1)
      const deny = await insertGrant(a1, 'user', userActor, 'storage.transaction', 'deny')
      try {
        await refused(
          runRpc(a1, 'workitems.upsert', observation('github', '77', 'Denied', 'open'), {
            installation: authority,
            actorId: userActor,
          })
        )
        expect(await rowCounts(a1)).toEqual(before)
        expect(
          (
            await succeeded(
              runRpc(a1, 'workitems.upsert', observation('github', '77', 'Allowed', 'open'))
            )
          ).created
        ).toBe(true)
      } finally {
        await revokeGrant(deny)
      }
    },
    RUN_TIMEOUT_MS * 2
  )

  it(
    'refuses a grant change between claim and use as stale through the RPC',
    async () => {
      const before = await rowCounts(a1)
      const epoch = await epochOf(a1)
      let unrelated: string | null = null
      let fired = false
      const racing: InstallationRunnerAuthority = {
        ...authority,
        permissionReauthorization: {
          reauthorize: async (input) => {
            if (!fired) {
              fired = true
              unrelated = await insertGrant(
                a1,
                'installation',
                a1.installationId,
                'unrelated.scope',
                'deny'
              )
            }
            return authority.permissionReauthorization.reauthorize(input)
          },
        },
      }
      const completion = await refused(
        runRpc(a1, 'workitems.upsert', observation('github', '88', 'Stale', 'open'), {
          installation: racing,
        })
      )
      expect(completion.result).toBeNull()
      expect(decisions.at(-1)).toMatchObject({
        installationId: a1.installationId,
        decision: 'deny',
        reason: 'stale_epoch',
        heldEpoch: epoch,
        currentEpoch: epoch + 1,
      })
      expect(await rowCounts(a1)).toEqual(before)
      if (unrelated !== null) await revokeGrant(unrelated)
    },
    RUN_TIMEOUT_MS
  )

  it(
    'denies and audits another tenant named on a live claim at the storage port',
    async () => {
      const before = await rowCounts(a1)
      await enqueueDevelopmentPluginRun(
        harness.queue,
        identityFor(a1, 'workitems.list'),
        {},
        {
          installation: authority,
        }
      )
      const response = await rpc('claimNext', {
        runner_id: '00000000-0000-4000-8000-0000000000bb',
        requested_lease_expires_at: new Date(Date.now() + 30_000).toISOString(),
      })
      const claim: RunnerWireClaim = RunnerClaimNextResponseSchema.parse(response.json()).claim!
      const subject: RunnerRpcSubject = {
        tenant_id: claim.dispatch.tenant_id,
        installation_id: claim.dispatch.installation_id,
        plugin_id: claim.plugin_id,
        plugin_slug: claim.invocation.launch_authorization.plugin_slug,
        actor: claim.invocation.actor,
        permission_epoch: claim.dispatch.permission_epoch,
        dispatch_id: claim.dispatch.id,
        attempt_id: claim.attempt.id,
      }
      const scope = await rpc('storageScope', { credential: claim.credential, subject })
      expect(scope.statusCode).toBe(200)
      const resolved = (scope.json() as { scope: { scope_id: string } | null }).scope
      expect(resolved).not.toBeNull()

      const swapped = { ...subject, tenant_id: tenantB, installation_id: b1.installationId }
      for (const [route, extra] of [
        ['storageScope', {}],
        [
          'storageQuery',
          {
            scope: resolved,
            statement: { sql: 'SELECT 1 AS one' },
            idempotency_key: `td046-s2:${claim.dispatch.id}`,
          },
        ],
      ] as const) {
        const denied = await rpc(route, {
          credential: claim.credential,
          subject: swapped,
          ...extra,
        })
        expect(denied.statusCode, route).toBe(403)
        expect(denied.json()).toEqual({ error: 'subject_mismatch' })
      }
      expect(harness.events).toContainEqual(
        expect.objectContaining({
          type: 'runner_rpc.subject_mismatch',
          attemptId: claim.attempt.id,
          fields: ['tenant_id', 'installation_id'],
        })
      )
      expect(await rowCounts(a1)).toEqual(before)
      expect(await rowCounts(b1)).toMatchObject({ foreign_tenant_rows: 0 })
    },
    RUN_TIMEOUT_MS
  )
})
