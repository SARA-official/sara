import { execFile } from 'node:child_process'
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  sign,
} from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { promisify } from 'node:util'

import {
  PLUGIN_RUNTIME_VERSION_SET_V1,
  getBundleSignatureSigningBytesV1,
} from '@sara/plugin-contracts'
import { CompiledQuery, Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { installTenantContextPoolHardening } from '../../config/tenant-context-pool'
import { runWithDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { PluginVersionRegistrationService } from '../catalog/registration'
import { KyselyRegistrationStore } from '../catalog/registration-store'
import { createTrustedPublisherKeyRegistry } from '../catalog/trusted-publisher-keys'
import {
  createInstallationIdFactory,
  sweepPluginObjects,
} from '../installation/__tests__/plugin-db-test-cleanup'
import { PluginConfigurationService, type PluginSecretCipher } from '../installation/configuration'
import { PluginInstallationAdminService } from '../installation/installation-admin'
import { createDirectoryBundleReader } from '../installation/migration-source'
import { ReleaseLifecycleService, resolveBundleStoreRoot } from '../installation/release-lifecycle'
import { createPluginStoragePool, type PluginStoragePool } from '../storage/pool'

import {
  composeInstallationRunnerAuthority,
  type InstallationRunnerAuthority,
} from './installation-authority'
import {
  INSTALLATION_INVOCATION_AUDIT_OPERATION,
  InstallationInvocationRefusedError,
  InstallationInvocationService,
} from './installation-invocation'

/**
 * D2 end to end on a disposable Schema V1 database: register (PLAT-103, a key generated for this
 * run only) -> create installation -> stage -> test -> activate (PLAT-105) -> the probe's built
 * bundle unpacked into a temporary bundle store -> `InstallationInvocationService.invoke` runs it
 * through the real supervisor with the installation's REAL ids and the store-backed authority.
 *
 * Registration leaves a version `uploaded`/`unreleased`, and no product path promotes it yet; the
 * one admin UPDATE below stands in for that promotion and is the only row this suite writes as
 * supabase_admin besides tenants.
 *
 * Run with
 * `SARA_TEST_DB_LOCK_WAIT_SECONDS=900 pnpm test-db run --mode schema-v1 --timeout 900 -- \
 *    pnpm test:integration:core -- src/plugins/runner-host/installation-invocation.integration.test.ts`.
 */
const enabled =
  process.env.SARA_INTEGRATION_TESTS === '1' && Boolean(process.env.SARA_TEST_ADMIN_DATABASE_URL)

const SUITE_KEY = 'apps/core/plugins/runner-host/installation-invocation.integration.test'
const RESERVED_INSTALLATION_IDS = 8
const installationIds = createInstallationIdFactory(SUITE_KEY, RESERVED_INSTALLATION_IDS)

const execFileAsync = promisify(execFile)
const REPOSITORY_ROOT = resolve(__dirname, '../../../../..')
const PROBE_ROOT = join(REPOSITORY_ROOT, 'plugins', 'mvp-light-probe')
const RUN_TIMEOUT_MS = 90_000

const signer = generateKeyPairSync('ed25519')
const spki = signer.publicKey.export({ format: 'der', type: 'spki' })
const KEY_ID = `d2-invoke-test-${randomBytes(4).toString('hex')}`

const sha256 = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex')

/** AES-GCM stand-in for EncryptionService in the general envelope shape (no key ring needed). */
const testCipher = (): PluginSecretCipher => {
  const key = randomBytes(32)
  return {
    async encrypt(plaintext) {
      const iv = randomBytes(12)
      const cipher = createCipheriv('aes-256-gcm', key, iv)
      const body = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()])
      return `sara-general:v1:test:${Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')}`
    },
    async decrypt(ciphertext) {
      const raw = Buffer.from(ciphertext.slice('sara-general:v1:test:'.length), 'base64')
      const decipher = createDecipheriv('aes-256-gcm', key, raw.subarray(0, 12))
      decipher.setAuthTag(raw.subarray(12, 28))
      return Buffer.concat([decipher.update(raw.subarray(28)), decipher.final()]).toString('utf8')
    },
  }
}
const SECRET_VALUE = `plg-l02-invoke-canary-${randomBytes(12).toString('hex')}`

describe.skipIf(!enabled)('invoke an installed plugin by installation (D2)', () => {
  const tenantA = randomUUID()
  const tenantB = randomUUID()
  const actor = { type: 'platform_admin' as const, id: randomUUID() }
  const pluginIds: string[] = []
  const pools: PluginStoragePool[] = []
  let admin: pg.Pool
  let registrationPool: pg.Pool
  let registrationDb: Kysely<any>
  let appPool: pg.Pool
  let db: Kysely<any>
  let storeRoot: string
  let emptyStoreRoot: string
  let authority: InstallationRunnerAuthority
  let installations: PluginInstallationAdminService
  let lifecycle: ReleaseLifecycleService
  let configuration: PluginConfigurationService
  let shipped: {
    installationId: string
    pluginId: string
    versionId: string
    releaseId: string
    slug: string
    bundleSha256: string
  }

  const serviceWith = (bundleStoreRoot: string | null) =>
    new InstallationInvocationService({
      db,
      bundleStoreRoot,
      runnerAuthority: () => authority,
      statementTimeoutMs: 30_000,
      configuration,
    })

  const invoke = (
    tenantId: string,
    handler = 'probe.run',
    bundleStoreRoot: string | null = storeRoot,
    input: Record<string, unknown> = { acceptance: 'd2' }
  ) =>
    serviceWith(bundleStoreRoot).invoke({
      tenantId,
      installationId: shipped.installationId,
      handler,
      input: input as never,
      actor,
      requestId: 'd2-integration',
    })

  const refusalOf = async (promise: Promise<unknown>): Promise<string> => {
    const error = await promise.then(
      () => null,
      (caught: unknown) => caught
    )
    expect(error).toBeInstanceOf(InstallationInvocationRefusedError)
    return (error as InstallationInvocationRefusedError).code
  }

  const audits = async (tenantId: string) =>
    (
      await admin.query(
        `SELECT result, reason, actor_type, actor_id, plugin_version_id::text AS version_id,
                metadata_json
           FROM public.plugin_audit
          WHERE tenant_id = $1::uuid AND installation_id = $2::uuid AND operation = $3
          ORDER BY created_at, id`,
        [tenantId, shipped.installationId, INSTALLATION_INVOCATION_AUDIT_OPERATION]
      )
    ).rows as Array<{
      result: string
      reason: string | null
      actor_type: string
      actor_id: string
      version_id: string | null
      metadata_json: Record<string, any>
    }>

  /** Build the probe, write its bundle into a store at `sha256/<bundleSha256>`, return digests. */
  const publishProbeBundle = async (slug: string) => {
    await execFileAsync('node', ['build-bundle.mjs'], { cwd: PROBE_ROOT })
    const manifest = JSON.parse(await readFile(join(PROBE_ROOT, 'manifest.json'), 'utf8'))
    manifest.plugin.slug = slug
    const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`
    const entrypoint = await readFile(join(PROBE_ROOT, manifest.backend.entrypoint))
    const bundleSha256 = sha256(Buffer.concat([Buffer.from(manifestJson), entrypoint]))
    const releaseRoot = join(storeRoot, 'sha256', bundleSha256)
    await mkdir(dirname(join(releaseRoot, manifest.backend.entrypoint)), { recursive: true })
    await writeFile(join(releaseRoot, 'manifest.json'), manifestJson)
    await writeFile(join(releaseRoot, manifest.backend.entrypoint), entrypoint)
    return { manifest, manifestJson, bundleSha256, entrypointBytes: entrypoint.length }
  }

  const register = async (slug: string) => {
    const bundle = await publishProbeBundle(slug)
    const uiContentSha256 = sha256(`ui:${slug}`)
    const payload = {
      signature_payload_version: 1,
      signature_context: 'sara.plugin-bundle.v1',
      signature_algorithm: 'ed25519',
      key_id: KEY_ID,
      plugin_slug: slug,
      plugin_version: bundle.manifest.plugin.version,
      manifest_sha256: sha256(bundle.manifestJson),
      content_tree_sha256: uiContentSha256,
      bundle_sha256: bundle.bundleSha256,
      runtime_versions: PLUGIN_RUNTIME_VERSION_SET_V1,
    }
    const registration = new PluginVersionRegistrationService({
      store: new KyselyRegistrationStore(registrationDb),
      trustedKeys: createTrustedPublisherKeyRegistry([
        {
          keyId: KEY_ID,
          publicKeyBase64: Buffer.from(spki.subarray(spki.length - 32)).toString('base64'),
          publisher: bundle.manifest.plugin.publisher,
          trustLevel: 'internal',
          status: 'active',
          allowedDeployments: ['dev-preview'],
        },
      ]),
      readDeployment: () => 'dev-preview',
    })
    const result = await runWithDatabaseTenantContext(
      { userId: actor.id, isPlatformAdmin: true },
      () =>
        registration.register(
          {
            slug,
            name: bundle.manifest.plugin.name,
            publisher: bundle.manifest.plugin.publisher,
            trustLevel: 'internal',
            version: bundle.manifest.plugin.version,
            apiVersion: '1',
            manifestJson: bundle.manifestJson,
            bundleRef: `sha256/${bundle.bundleSha256}`,
            bundleSha256: bundle.bundleSha256,
            uiContentSha256,
            bundleSizeBytes: bundle.entrypointBytes,
            signature: sign(
              null,
              getBundleSignatureSigningBytesV1(payload),
              signer.privateKey
            ).toString('base64'),
            signingKeyId: KEY_ID,
          },
          { actorId: actor.id, requestId: 'd2-integration' }
        )
    )
    expect(result.status).toBe('registered')
    pluginIds.push(result.pluginId)
    // Stand-in for the release promotion no product path performs yet (see the suite comment).
    await admin.query(
      `UPDATE public.plugin_version
          SET validation_status = 'validated', release_status = 'released', released_at = now()
        WHERE id = $1::uuid`,
      [result.versionId]
    )
    return { ...result, bundleSha256: bundle.bundleSha256 }
  }

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 2 })
    expect((await admin.query('SELECT session_user::text AS role')).rows[0].role).toBe(
      'supabase_admin'
    )
    await sweepPluginObjects(admin, SUITE_KEY, RESERVED_INSTALLATION_IDS)
    storeRoot = await mkdtemp(join(tmpdir(), 'sara-d2-store-'))
    emptyStoreRoot = await mkdtemp(join(tmpdir(), 'sara-d2-empty-store-'))

    // Registration runs as sara_app on the hardened pool, like Core (platform-admin GUCs).
    const registrationUrl = new URL(process.env.SARA_TEST_ADMIN_DATABASE_URL!)
    registrationUrl.searchParams.set('options', '-c role=sara_app')
    registrationPool = new pg.Pool({ connectionString: registrationUrl.toString(), max: 2 })
    installTenantContextPoolHardening(registrationPool)
    registrationDb = new Kysely<any>({ dialect: new PostgresDialect({ pool: registrationPool }) })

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
    lifecycle = new ReleaseLifecycleService({
      db,
      bundleReader: createDirectoryBundleReader(resolveBundleStoreRoot(storeRoot)),
      lockTimeoutMs: 10_000,
      statementTimeoutMs: 30_000,
    })
    configuration = new PluginConfigurationService({ db, cipher: testCipher() })
    await admin.query(
      'INSERT INTO public.tenant (id, name) VALUES ($1::uuid, $2), ($3::uuid, $4)',
      [tenantA, `d2-invoke-a-${tenantA.slice(0, 8)}`, tenantB, `d2-invoke-b-${tenantB.slice(0, 8)}`]
    )

    const slug = `d2-probe-${randomBytes(4).toString('hex')}`
    const registered = await register(slug)
    const created = await installations.create({
      tenantId: tenantA,
      pluginId: registered.pluginId,
      actor,
    })
    const base = { tenantId: tenantA, installationId: created.installationId, actor }
    const { releaseId } = await lifecycle.stage({ ...base, pluginVersionId: registered.versionId })
    await lifecycle.test({ ...base, releaseId })
    // The probe declares `secrets.get` (PLG-L02), so activation needs the approval of that scope.
    await installations.approvePermissions({ ...base, releaseId, scopes: ['secrets.get'] })
    await lifecycle.activate({ ...base, releaseId })
    shipped = {
      installationId: created.installationId,
      pluginId: registered.pluginId,
      versionId: registered.versionId,
      releaseId,
      slug,
      bundleSha256: registered.bundleSha256,
    }
  }, 180_000)

  afterAll(async () => {
    for (const pool of pools) await pool.end().catch(() => undefined)
    await db?.destroy().catch(() => undefined)
    await registrationDb?.destroy().catch(() => undefined)
    if (storeRoot) await rm(storeRoot, { recursive: true, force: true })
    if (emptyStoreRoot) await rm(emptyStoreRoot, { recursive: true, force: true })
    if (!admin) return
    const client = await admin.connect()
    try {
      await client.query('BEGIN')
      // Disposable database: the append-only triggers are skipped for this cleanup only.
      await client.query("SET LOCAL session_replication_role = 'replica'")
      const ids = [...installationIds.issued]
      for (const text of [
        'DELETE FROM public.plugin_secret WHERE installation_id = ANY($1::uuid[])',
        'DELETE FROM public.plugin_setting WHERE installation_id = ANY($1::uuid[])',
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
      process.stderr.write(`d2 cleanup failed: ${(error as Error).message}\n`)
    }
    const leftovers = await sweepPluginObjects(client, SUITE_KEY, RESERVED_INSTALLATION_IDS)
    process.stdout.write(`d2-invoke cleanup: own leftover roles=${leftovers.length}\n`)
    client.release()
    await admin.end()
    expect(leftovers).toEqual([])
  }, 120_000)

  it(
    'runs the active release from the bundle store with the real ids and audits it',
    async () => {
      const result = await invoke(tenantA)
      expect(result).toMatchObject({
        tenantId: tenantA,
        installationId: shipped.installationId,
        pluginId: shipped.pluginId,
        pluginSlug: shipped.slug,
        pluginVersionId: shipped.versionId,
        releaseId: shipped.releaseId,
        handlerKey: 'probe.run',
      })
      expect(result.permissionEpoch).toBeGreaterThanOrEqual(1)
      expect(result.outcome.status).toBe('completed')
      if (result.outcome.status !== 'completed') throw new Error('not completed')
      const completion = result.outcome.completion
      expect(completion.error, JSON.stringify(completion.error)).toBeNull()
      expect(completion.attemptState).toBe('succeeded')
      expect(completion.result).toMatchObject({
        plugin: 'mvp-light-probe',
        handler: 'probe.run',
        echoed_input: { acceptance: 'd2' },
      })
      const rows = await audits(tenantA)
      expect(rows.at(-1)).toMatchObject({
        result: 'succeeded',
        actor_type: 'platform_admin',
        actor_id: actor.id,
        version_id: shipped.versionId,
      })
      expect(rows.at(-1)!.metadata_json).toMatchObject({
        handler: 'probe.run',
        release_id: shipped.releaseId,
        attempt_state: 'succeeded',
        dispatch_id: result.outcome.dispatchId,
      })
    },
    RUN_TIMEOUT_MS
  )

  it('refuses a handler the manifest does not declare, and audits the denial', async () => {
    expect(await refusalOf(invoke(tenantA, 'probe.missing'))).toBe('unknown_handler')
    expect((await audits(tenantA)).at(-1)).toMatchObject({
      result: 'denied',
      reason: 'unknown_handler',
    })
  })

  it('another tenant does not see the installation: not found, nothing audited for it', async () => {
    expect(await refusalOf(invoke(tenantB))).toBe('installation_not_found')
    expect(await audits(tenantB)).toEqual([])
  })

  it('without a store: bundle_store_unavailable; an empty store: bundle_unavailable', async () => {
    expect(await refusalOf(invoke(tenantA, 'probe.run', null))).toBe('bundle_store_unavailable')
    expect(await refusalOf(invoke(tenantA, 'probe.run', emptyStoreRoot))).toBe('bundle_unavailable')
    const rows = await audits(tenantA)
    expect(rows.slice(-2).map((row) => [row.result, row.reason])).toEqual([
      ['failed', 'bundle_store_unavailable'],
      ['failed', 'bundle_unavailable'],
    ])
  })

  it('refuses a stored manifest whose bytes do not hash to the registered digest', async () => {
    const tampered = await mkdtemp(join(tmpdir(), 'sara-d2-tampered-store-'))
    try {
      const source = join(storeRoot, 'sha256', shipped.bundleSha256)
      const target = join(tampered, 'sha256', shipped.bundleSha256)
      await mkdir(join(target, 'backend'), { recursive: true })
      const manifest = await readFile(join(source, 'manifest.json'), 'utf8')
      await writeFile(join(target, 'manifest.json'), `${manifest} `)
      await writeFile(
        join(target, 'backend/index.generated.mjs'),
        await readFile(join(source, 'backend/index.generated.mjs'))
      )
      expect(await refusalOf(invoke(tenantA, 'probe.run', tampered))).toBe(
        'bundle_integrity_failed'
      )
    } finally {
      await rm(tampered, { recursive: true, force: true })
    }
  })

  it(
    'PLG-L02: the run sees the setting and resolves the secret by reference; the value leaks nowhere',
    async () => {
      const base = { tenantId: tenantA, installationId: shipped.installationId, actor }
      await configuration.putSettings({
        ...base,
        values: { greeting: 'servus' },
        expectedRevision: 0,
      })
      await configuration.putSecret({ ...base, key: 'PROBE_TOKEN', value: SECRET_VALUE })

      const captured: string[] = []
      const capture =
        <T extends (...args: any[]) => any>(original: T) =>
        (...args: Parameters<T>) => {
          captured.push(args.map((arg) => (typeof arg === 'string' ? arg : String(arg))).join(' '))
          return original(...args)
        }
      const stdout = process.stdout.write.bind(process.stdout)
      const stderr = process.stderr.write.bind(process.stderr)
      const consoleMethods = ['log', 'info', 'warn', 'error', 'debug'] as const
      const originals = consoleMethods.map((name) => console[name])
      process.stdout.write = capture(stdout) as typeof process.stdout.write
      process.stderr.write = capture(stderr) as typeof process.stderr.write
      consoleMethods.forEach((name, index) => {
        console[name] = capture(originals[index]!)
      })
      let configured: Awaited<ReturnType<typeof invoke>>
      let wrongHandler: Awaited<ReturnType<typeof invoke>>
      try {
        configured = await invoke(tenantA, 'probe.config', storeRoot, {})
        wrongHandler = await invoke(tenantA, 'probe.run', storeRoot, { try_secret: true })
      } finally {
        process.stdout.write = stdout
        process.stderr.write = stderr
        consoleMethods.forEach((name, index) => {
          console[name] = originals[index]!
        })
      }

      expect(configured.outcome.status).toBe('completed')
      if (configured.outcome.status !== 'completed') throw new Error('not completed')
      expect(configured.outcome.completion.error).toBeNull()
      expect(configured.outcome.completion.result).toEqual({
        plugin: 'mvp-light-probe',
        handler: 'probe.config',
        greeting: 'servus',
        secret: { status: 'resolved', reference_kind: 'secret_handle' },
      })
      // A handler outside the declaration's usage cannot resolve it.
      if (wrongHandler.outcome.status !== 'completed') throw new Error('not completed')
      expect(wrongHandler.outcome.completion.result).toMatchObject({
        handler: 'probe.run',
        secret: { status: 'refused', code: 'PLUGIN_SECRET_MISSING' },
      })

      expect(JSON.stringify([configured, wrongHandler])).not.toContain(SECRET_VALUE)
      expect(captured.join('\n')).not.toContain(SECRET_VALUE)
      const everything = JSON.stringify(
        (
          await admin.query('SELECT * FROM public.plugin_audit WHERE installation_id = $1::uuid', [
            shipped.installationId,
          ])
        ).rows
      )
      expect(everything).not.toContain(SECRET_VALUE)
      const stored = await admin.query(
        'SELECT ciphertext FROM public.plugin_secret WHERE installation_id = $1::uuid',
        [shipped.installationId]
      )
      expect(stored.rows[0].ciphertext).not.toContain(SECRET_VALUE)
    },
    RUN_TIMEOUT_MS
  )

  it('a disabled installation is refused with installation_not_active and nothing runs', async () => {
    await installations.disable({
      tenantId: tenantA,
      installationId: shipped.installationId,
      actor,
    })
    expect(await refusalOf(invoke(tenantA))).toBe('installation_not_active')
    expect((await audits(tenantA)).at(-1)).toMatchObject({
      result: 'denied',
      reason: 'installation_not_active',
    })
  })
})
