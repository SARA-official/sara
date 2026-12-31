import { execFile } from 'node:child_process'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

import { derivePluginInstallationNames } from '@sara/plugin-contracts'
import Fastify, { type FastifyReply, type FastifyRequest } from 'fastify'
import { CompiledQuery, Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const session = vi.hoisted(() => ({ tenantId: '', userId: '' }))

vi.mock('../../middleware/auth', () => ({
  requireAuth: async (request: FastifyRequest, reply: FastifyReply) => {
    if (!session.tenantId) return reply.status(401).send({ error: 'Unauthorized' })
    request.tenantId = session.tenantId
    request.user = { id: session.userId } as never
  },
  requirePlatformAdmin: async () => undefined,
}))

import { buildInstallationStorageProvisioningSql } from '../../../../../scripts/db-v1/plugin-installation-storage-template.mjs'
import { devControlItemsRoutes } from '../../routes/plugins-dev-control'
import {
  createInstallationIdFactory,
  sweepPluginObjects,
} from '../installation/__tests__/plugin-db-test-cleanup'
import { PluginInstallationAdminService } from '../installation/installation-admin'
import { createDirectoryBundleReader } from '../installation/migration-source'
import { ReleaseLifecycleService } from '../installation/release-lifecycle'
import { createPluginStoragePool, type PluginStoragePool } from '../storage/pool'

import {
  composeInstallationRunnerAuthority,
  type InstallationRunnerAuthority,
} from './installation-authority'
import { InstallationInvocationService } from './installation-invocation'

/**
 * D3 + PLG-L06 end to end on a disposable Schema V1 database, as the UPDATE journey Demo walks:
 * dev-control 0.4.0 (the real manifest without `decisions.ask` / `decisions.answer` and 0005)
 * installed, provisioned, approved and published for tenant A -> a text decision is recorded, and
 * asking or answering answers `update_required` 0.5.0 -> 0.5.0 (the repository manifest without its 0.6.0 additions, built bundle)
 * staged, approved, tested (the S3 installer applies exactly `0005_dev_control_decision_answers`)
 * and activated through the release lifecycle -> the 0.4.0 record still lists; a decision asked
 * with options and a recipient is answered through `POST .../decisions/:id/answer` (session tenant,
 * auth mocked); a second, different answer and an unknown option are refused; the list shows it
 * decided with the chosen option; tenant B sees `not_installed`.
 *
 * Run with
 * `SARA_TEST_DB_LOCK_WAIT_SECONDS=900 pnpm test-db run --mode schema-v1 --timeout 900 -- \
 *    pnpm test:integration:core -- src/plugins/runner-host/dev-control-decisions.integration.test.ts`.
 */
const enabled =
  process.env.SARA_INTEGRATION_TESTS === '1' && Boolean(process.env.SARA_TEST_ADMIN_DATABASE_URL)

const SUITE_KEY = 'apps/core/plugins/runner-host/dev-control-decisions.integration.test'
const RESERVED_INSTALLATION_IDS = 4
const installationIds = createInstallationIdFactory(SUITE_KEY, RESERVED_INSTALLATION_IDS)

const execFileAsync = promisify(execFile)
const REPOSITORY_ROOT = resolve(__dirname, '../../../../..')
const DEV_CONTROL_ROOT = join(REPOSITORY_ROOT, 'plugins', 'dev-control')
const RUN_TIMEOUT_MS = 90_000
const ROUTE = '/api/plugins/dev-control/decisions'
const DECISION_MIGRATION = '0004_dev_control_decisions'
const ANSWER_MIGRATION = '0005_dev_control_decision_answers'
const ANSWER_HANDLERS = new Set(['decisions.ask', 'decisions.answer'])

const sha256 = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex')

describe.skipIf(!enabled)('dev-control decisions through the tenant route (D3, PLG-L06)', () => {
  const tenantA = randomUUID()
  const tenantB = randomUUID()
  const ownerA = randomUUID()
  const platformAdmin = { type: 'platform_admin' as const, id: randomUUID() }
  const pools: PluginStoragePool[] = []
  let pluginId = ''
  let admin: pg.Pool
  let appPool: pg.Pool
  let db: Kysely<any>
  let storeRoot: string
  let authority: InstallationRunnerAuthority
  let installations: PluginInstallationAdminService
  let lifecycle: ReleaseLifecycleService
  let app: ReturnType<typeof Fastify>
  let installationId = ''
  let version050Id = ''
  let scopes: string[] = []

  const as = (tenantId: string, userId: string) => {
    session.tenantId = tenantId
    session.userId = userId
  }

  /** Puts one version's bundle into the temporary store and registers it as released. */
  const releaseVersion = async (manifestJson: string, entrypoint: Buffer): Promise<string> => {
    const manifest = JSON.parse(manifestJson)
    const bundleSha256 = sha256(Buffer.concat([Buffer.from(manifestJson), entrypoint]))
    const releaseRoot = join(storeRoot, 'sha256', bundleSha256)
    await mkdir(join(releaseRoot, 'backend'), { recursive: true })
    await writeFile(join(releaseRoot, 'manifest.json'), manifestJson)
    await writeFile(join(releaseRoot, manifest.backend.entrypoint), entrypoint)
    const versionId = randomUUID()
    await admin.query(
      `INSERT INTO public.plugin_version (
         id, plugin_id, version, api_version, manifest_json, bundle_ref, bundle_sha256,
         ui_content_sha256, bundle_size_bytes, signature, signing_key_id, validation_status,
         validation_report_json, release_status, released_at)
       VALUES ($1::uuid, $2::uuid, $3, '1', $4::jsonb, $5, $6, $7, $8, '\\x00'::bytea,
               'd3-test-key', 'validated', $9::jsonb, 'released', now())`,
      [
        versionId,
        pluginId,
        manifest.plugin.version,
        manifestJson,
        `sha256/${bundleSha256}`,
        bundleSha256,
        sha256(`ui:${bundleSha256}`),
        entrypoint.length,
        JSON.stringify({ manifest_sha256: sha256(manifestJson) }),
      ]
    )
    return versionId
  }

  beforeAll(async () => {
    await execFileAsync('node', ['build-bundle.mjs'], { cwd: DEV_CONTROL_ROOT })
    admin = new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 2 })
    expect((await admin.query('SELECT session_user::text AS role')).rows[0].role).toBe(
      'supabase_admin'
    )
    await sweepPluginObjects(admin, SUITE_KEY, RESERVED_INSTALLATION_IDS)

    appPool = new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 4 })
    db = new Kysely<any>({
      dialect: new PostgresDialect({
        pool: appPool,
        onCreateConnection: async (connection) => {
          await connection.executeQuery(CompiledQuery.raw('SET SESSION AUTHORIZATION sara_app'))
        },
      }),
    })
    const brokerPool = createPluginStoragePool({
      connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL!,
      max: 2,
      initializeConnection: async (client) => {
        await client.query('SET SESSION AUTHORIZATION sara_app')
      },
    })
    pools.push(brokerPool)
    authority = composeInstallationRunnerAuthority({ storage: brokerPool })
    installations = new PluginInstallationAdminService({
      db,
      lockTimeoutMs: 10_000,
      statementTimeoutMs: 30_000,
      newInstallationId: () => installationIds.next(),
    })
    const bundleReader = createDirectoryBundleReader(() => DEV_CONTROL_ROOT)
    lifecycle = new ReleaseLifecycleService({
      db,
      bundleReader,
      lockTimeoutMs: 10_000,
      statementTimeoutMs: 30_000,
    })

    // 0.5.0 is the repository manifest without what 0.6.0 added (PLG-L04: `site.check`, its
    // `network.fetch` permission and the `sites` setting); 0.4.0 is 0.5.0 without what it added.
    // 0.7.0's additions (`projector.status` callable as `ui_request`, the sessions surface's
    // `handlers`) change no handler, permission or migration these versions are tested on.
    const repositoryManifest = JSON.parse(
      await readFile(join(DEV_CONTROL_ROOT, 'plugin.manifest.json'), 'utf8')
    )
    expect(repositoryManifest.plugin.version).toBe('0.7.0')
    const manifest050 = {
      ...repositoryManifest,
      plugin: { ...repositoryManifest.plugin, version: '0.5.0' },
      handlers: repositoryManifest.handlers.filter(
        (handler: { key: string }) => handler.key !== 'site.check'
      ),
      permissions: repositoryManifest.permissions.filter(
        (permission: { key: string }) => permission.key !== 'network.fetch'
      ),
      settings: {
        schema: { type: 'object', properties: {}, additionalProperties: false },
        defaults: {},
      },
    }
    const manifest050Json = JSON.stringify(manifest050)
    const manifest040Json = JSON.stringify({
      ...manifest050,
      plugin: { ...manifest050.plugin, version: '0.4.0' },
      handlers: manifest050.handlers.filter(
        (handler: { key: string }) => !ANSWER_HANDLERS.has(handler.key)
      ),
      storage: {
        migrations: manifest050.storage.migrations.filter(
          (migration: { key: string }) => migration.key !== ANSWER_MIGRATION
        ),
      },
    })
    scopes = [...new Set<string>(manifest050.permissions.map((p: { key: string }) => p.key))].sort()
    const entrypoint = await readFile(join(DEV_CONTROL_ROOT, manifest050.backend.entrypoint))
    storeRoot = await mkdtemp(join(tmpdir(), 'sara-d3-store-'))

    await admin.query(
      'INSERT INTO public.tenant (id, name) VALUES ($1::uuid, $2), ($3::uuid, $4)',
      [tenantA, `d3-a-${tenantA.slice(0, 8)}`, tenantB, `d3-b-${tenantB.slice(0, 8)}`]
    )
    pluginId = randomUUID()
    await admin.query(
      `INSERT INTO public.plugin_catalog (id, slug, name, publisher, trust_level)
       VALUES ($1::uuid, 'dev-control', 'SARA Dev Control', 'SARA', 'internal')`,
      [pluginId]
    )
    const version040Id = await releaseVersion(manifest040Json, entrypoint)
    version050Id = await releaseVersion(manifest050Json, entrypoint)

    installationId = installationIds.next()
    const names = derivePluginInstallationNames(installationId)
    await admin.query(
      `INSERT INTO public.plugin_installation
         (id, tenant_id, plugin_id, state, storage_schema, storage_role, created_by_actor_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'draft', $4, $5, 'd3-test')`,
      [installationId, tenantA, pluginId, names.schemaName, names.roleName]
    )
    await admin.query(
      buildInstallationStorageProvisioningSql({ installationId, tenantId: tenantA })
    )

    // 0.4.0 through the same lifecycle Demo used: stage, approve, test (0002-0004), activate.
    const base = { tenantId: tenantA, installationId, actor: platformAdmin }
    const staged = await lifecycle.stage({ ...base, pluginVersionId: version040Id })
    await installations.approvePermissions({ ...base, releaseId: staged.releaseId, scopes })
    const tested = await lifecycle.test({ ...base, releaseId: staged.releaseId })
    expect(tested.applied).toContain(DECISION_MIGRATION)
    expect(tested.applied).not.toContain(ANSWER_MIGRATION)
    await lifecycle.activate({ ...base, releaseId: staged.releaseId })

    app = Fastify()
    await devControlItemsRoutes(app, {
      db,
      invocationService: new InstallationInvocationService({
        db,
        bundleStoreRoot: storeRoot,
        runnerAuthority: () => authority,
        statementTimeoutMs: 30_000,
      }),
      env: { NODE_ENV: 'development', SARA_RUNTIME_ENVIRONMENT: 'demo' } as NodeJS.ProcessEnv,
    })
    await app.ready()
  }, 240_000)

  afterAll(async () => {
    await app?.close().catch(() => undefined)
    for (const pool of pools) await pool.end().catch(() => undefined)
    await db?.destroy().catch(() => undefined)
    if (storeRoot) await rm(storeRoot, { recursive: true, force: true })
    if (!admin) return
    const client = await admin.connect()
    try {
      await client.query('BEGIN')
      // Disposable database: the append-only triggers are skipped for this cleanup only.
      await client.query("SET LOCAL session_replication_role = 'replica'")
      const ids = [...installationIds.issued]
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
      if (pluginId) {
        await client.query('DELETE FROM public.plugin_audit WHERE plugin_id = $1::uuid', [pluginId])
        await client.query('DELETE FROM public.plugin_version WHERE plugin_id = $1::uuid', [
          pluginId,
        ])
        await client.query('DELETE FROM public.plugin_catalog WHERE id = $1::uuid', [pluginId])
      }
      await client.query('DELETE FROM public.tenant WHERE id = ANY($1::uuid[])', [
        [tenantA, tenantB],
      ])
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      process.stderr.write(`d3 cleanup failed: ${(error as Error).message}\n`)
    }
    const leftovers = await sweepPluginObjects(client, SUITE_KEY, RESERVED_INSTALLATION_IDS)
    process.stdout.write(`d3 cleanup: own leftover roles=${leftovers.length}\n`)
    client.release()
    await admin.end()
    expect(leftovers).toEqual([])
  }, 120_000)

  it(
    'on 0.4.0 asking and answering say update_required; the update applies exactly 0005; then a decision is asked, answered and listed',
    async () => {
      as(tenantA, ownerA)
      // A decision as dev-control 0.4.0 stored it (this test ships one bundle for both manifests,
      // so the 0.4.0 row is written the way the 0.4.0 store wrote it).
      const names = derivePluginInstallationNames(installationId)
      const legacyTitle = `D3 ${randomBytes(3).toString('hex')}`
      const legacyId = randomUUID()
      const at = Date.now()
      await admin.query(
        `INSERT INTO ${names.schemaName}.dev_control_decision
           (tenant_id, decision_id, revision, status, record)
         VALUES ($1::uuid, $2, 1, 'decided', $3::jsonb)`,
        [
          tenantA,
          legacyId,
          JSON.stringify({
            id: legacyId,
            title: legacyTitle,
            question: '',
            status: 'decided',
            decision: 'Use the plugin path.',
            decidedAtMs: at,
            workItemId: null,
            createdAtMs: at,
            updatedAtMs: at,
          }),
        ]
      )

      const updateRequired = { state: 'update_required', installationId, requiredVersion: '0.5.0' }
      const oldAnswer = await app.inject({
        method: 'POST',
        url: `${ROUTE}/${legacyId}/answer`,
        payload: { optionId: 'o1' },
      })
      expect(oldAnswer.statusCode, oldAnswer.body).toBe(200)
      expect(oldAnswer.json()).toEqual(updateRequired)
      const asked = {
        title: `L06 ${randomBytes(3).toString('hex')}`,
        question: 'Who builds the plugin UI host?',
        status: 'proposed',
        options: [
          { label: 'Web lane', consequence: 'Plugins wait for the web lane.' },
          { label: 'Plugins lane', consequence: 'Web review is needed later.' },
        ],
        recipients: [{ kind: 'lane', id: 'owner', label: 'Owner' }],
      }
      const oldAsk = await app.inject({ method: 'POST', url: ROUTE, payload: asked })
      expect(oldAsk.statusCode, oldAsk.body).toBe(200)
      expect(oldAsk.json()).toEqual(updateRequired)

      // The UPDATE journey: stage 0.5.0 on the existing installation, approve, test, activate.
      const base = { tenantId: tenantA, installationId, actor: platformAdmin }
      const staged = await lifecycle.stage({ ...base, pluginVersionId: version050Id })
      await installations.approvePermissions({ ...base, releaseId: staged.releaseId, scopes })
      const tested = await lifecycle.test({ ...base, releaseId: staged.releaseId })
      expect(tested.applied).toEqual([ANSWER_MIGRATION])
      await lifecycle.activate({ ...base, releaseId: staged.releaseId })

      const created = await app.inject({ method: 'POST', url: ROUTE, payload: asked })
      expect(created.statusCode, created.body).toBe(201)
      expect(created.json()).toMatchObject({
        state: 'ok',
        created: true,
        decision: {
          title: asked.title,
          status: 'proposed',
          options: [
            { id: 'o1', label: 'Web lane', consequence: 'Plugins wait for the web lane.' },
            { id: 'o2', label: 'Plugins lane', consequence: 'Web review is needed later.' },
          ],
          recipients: asked.recipients,
          answer: null,
        },
      })
      const id: string = created.json().decision.id
      const oneOption = await app.inject({
        method: 'POST',
        url: ROUTE,
        payload: { ...asked, options: [asked.options[0]] },
      })
      expect(oneOption.statusCode).toBe(502)

      const answer = (optionId: string) =>
        app.inject({ method: 'POST', url: `${ROUTE}/${id}/answer`, payload: { optionId } })
      const unknown = await answer('o9')
      expect(unknown.statusCode).toBe(409)
      expect(unknown.json().error.reason).toBe('UNKNOWN_OPTION')
      const answered = await answer('o2')
      expect(answered.statusCode, answered.body).toBe(200)
      expect(answered.json()).toMatchObject({
        state: 'ok',
        changed: true,
        decision: {
          id,
          status: 'decided',
          decision: 'Plugins lane',
          answer: { requestId: id, optionId: 'o2', answeredBy: ownerA },
        },
      })
      const again = await answer('o2')
      expect([again.statusCode, again.json().changed]).toEqual([200, false])
      const other = await answer('o1')
      expect(other.statusCode).toBe(409)
      expect(other.json().error.reason).toBe('ALREADY_ANSWERED')

      const listed = await app.inject({ method: 'GET', url: ROUTE })
      expect(listed.statusCode, listed.body).toBe(200)
      const body = listed.json()
      expect(body).toMatchObject({ state: 'ok', installationId, truncated: false })
      const byId = new Map(
        body.decisions.map((decision: { id: string }) => [decision.id, decision])
      )
      expect(byId.get(id)).toMatchObject({
        status: 'decided',
        decision: 'Plugins lane',
        answer: { optionId: 'o2', answeredBy: ownerA },
      })
      expect(byId.get(legacyId)).toMatchObject({
        title: legacyTitle,
        status: 'decided',
        options: [],
        recipients: [],
        answer: null,
      })

      // Stored in the installation's own schema, bound to tenant A, the answer as columns.
      const stored = await admin.query(
        `SELECT tenant_id::text AS tenant_id, status, answer_option_id, answered_by,
                answered_at IS NOT NULL AS answered, jsonb_array_length(options) AS options
           FROM ${names.schemaName}.dev_control_decision ORDER BY created_at`
      )
      expect(stored.rows).toEqual([
        {
          tenant_id: tenantA,
          status: 'decided',
          answer_option_id: null,
          answered_by: null,
          answered: false,
          options: 0,
        },
        {
          tenant_id: tenantA,
          status: 'decided',
          answer_option_id: 'o2',
          answered_by: ownerA,
          answered: true,
          options: 2,
        },
      ])

      // Tenant B: its own session sees "not installed", never tenant A's decisions.
      as(tenantB, randomUUID())
      const otherTenant = await app.inject({ method: 'GET', url: ROUTE })
      expect(otherTenant.statusCode).toBe(200)
      expect(otherTenant.json()).toEqual({ state: 'not_installed', installation: null })
      const otherAnswer = await app.inject({
        method: 'POST',
        url: `${ROUTE}/${id}/answer`,
        payload: { optionId: 'o1' },
      })
      expect(otherAnswer.json()).toEqual({ state: 'not_installed', installation: null })
    },
    RUN_TIMEOUT_MS * 3
  )
})
