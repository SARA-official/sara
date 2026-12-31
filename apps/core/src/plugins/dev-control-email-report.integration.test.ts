import { execFile } from 'node:child_process'
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'

import { derivePluginInstallationNames } from '@sara/plugin-contracts'
import { CompiledQuery, Kysely, PostgresDialect } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const current = vi.hoisted(() => ({ hook: null as unknown }))

vi.mock('./dev-control-email-report', async (original) => ({
  ...(await original<typeof import('./dev-control-email-report')>()),
  devControlEmailReportHook: () => current.hook,
}))

import { buildInstallationStorageProvisioningSql } from '../../../../scripts/db-v1/plugin-installation-storage-template.mjs'
import { ExternalSyncService } from '../services/ExternalSyncService'

import { DevControlEmailReportHook } from './dev-control-email-report'
import {
  createInstallationIdFactory,
  sweepPluginObjects,
} from './installation/__tests__/plugin-db-test-cleanup'
import { PluginConfigurationService, type PluginSecretCipher } from './installation/configuration'
import { PluginInstallationAdminService } from './installation/installation-admin'
import { createDirectoryBundleReader } from './installation/migration-source'
import { ReleaseLifecycleService } from './installation/release-lifecycle'
import { runDevelopmentPluginOnce } from './runner-host'
import { DevControlItemsService } from './runner-host/dev-control-work-items'
import {
  composeInstallationRunnerAuthority,
  type InstallationRunnerAuthority,
} from './runner-host/installation-authority'
import { InstallationInvocationService } from './runner-host/installation-invocation'
import {
  sitesFromSettings,
  withSiteAllowlist,
  type NetworkBrokerPorts,
} from './runner-host/network-ports'
import { createPluginStoragePool, type PluginStoragePool } from './storage/pool'

/**
 * PLG-L04 end to end on a disposable Schema V1 database: dev-control 0.7.0 (the REAL manifest and
 * built bundle) installed, `network.fetch` approved, `sites` put through the settings service ->
 * `ExternalSyncService.upsertEmailMessage` inserts an inbound message -> the hook runs `site.check`
 * as `core_event` against a FAKE network port (behind Core's real `sites` allowlist; nothing leaves
 * this host) -> the decision `site-report:<id>` is stored and listed; the same message synced
 * again invokes nothing, and a repeated run writes nothing.
 *
 * Run with
 * `SARA_TEST_DB_LOCK_WAIT_SECONDS=900 pnpm test-db run --mode schema-v1 --timeout 900 -- \
 *    pnpm test:integration:core -- src/plugins/dev-control-email-report.integration.test.ts`.
 */
const enabled =
  process.env.SARA_INTEGRATION_TESTS === '1' && Boolean(process.env.SARA_TEST_ADMIN_DATABASE_URL)

const SUITE_KEY = 'apps/core/plugins/dev-control-email-report.integration.test'
const RESERVED_INSTALLATION_IDS = 2
const installationIds = createInstallationIdFactory(SUITE_KEY, RESERVED_INSTALLATION_IDS)

const execFileAsync = promisify(execFile)
const REPOSITORY_ROOT = resolve(__dirname, '../../../..')
const DEV_CONTROL_ROOT = join(REPOSITORY_ROOT, 'plugins', 'dev-control')
const RUN_TIMEOUT_MS = 90_000
const PUBLIC_ADDRESS = '93.184.216.34'

const sha256 = (bytes: Uint8Array | string): string =>
  createHash('sha256').update(bytes).digest('hex')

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

describe.skipIf(!enabled)('inbound email -> dev-control site.check -> decision (PLG-L04)', () => {
  const tenantA = randomUUID()
  const userA = randomUUID()
  const platformAdmin = { type: 'platform_admin' as const, id: randomUUID() }
  const pools: PluginStoragePool[] = []
  const dialed: string[] = []
  let pluginId = ''
  let admin: pg.Pool
  let appPool: pg.Pool
  let db: Kysely<any>
  let adminDb: Kysely<any>
  let storeRoot: string
  let authority: InstallationRunnerAuthority
  let installationId = ''
  let accountId = ''
  let threadId = ''
  let configuration: PluginConfigurationService
  let items: DevControlItemsService
  let hook: DevControlEmailReportHook
  let invocationService: InstallationInvocationService

  /** A fake egress behind Core's REAL allowlist: DNS answers a public address, the site answers. */
  const fakeNetwork = (settings: Readonly<Record<string, unknown>>): NetworkBrokerPorts =>
    withSiteAllowlist(
      {
        dns: { resolve: async () => [PUBLIC_ADDRESS] },
        network: {
          execute: async (request) => {
            dialed.push(request.url)
            const { pathname } = new URL(request.url)
            if (pathname === '/moved') {
              return {
                kind: 'redirect',
                connectedAddress: request.address,
                status: 302,
                location: 'https://elsewhere.example.net/landing',
              }
            }
            return {
              kind: 'response',
              connectedAddress: request.address,
              status: pathname === '/cart' ? 503 : 200,
              headers: {},
              body: new Uint8Array(Buffer.from('<html>body is never kept</html>')),
              truncated: false,
            }
          },
        },
      },
      sitesFromSettings(settings)
    )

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
    adminDb = new Kysely<any>({ dialect: new PostgresDialect({ pool: admin }) })
    const brokerPool = createPluginStoragePool({
      connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL!,
      max: 2,
      initializeConnection: async (client) => {
        await client.query('SET SESSION AUTHORIZATION sara_app')
      },
    })
    pools.push(brokerPool)
    authority = composeInstallationRunnerAuthority({ storage: brokerPool })
    const installations = new PluginInstallationAdminService({
      db,
      lockTimeoutMs: 10_000,
      statementTimeoutMs: 30_000,
      newInstallationId: () => installationIds.next(),
    })
    const lifecycle = new ReleaseLifecycleService({
      db,
      bundleReader: createDirectoryBundleReader(() => DEV_CONTROL_ROOT),
      lockTimeoutMs: 10_000,
      statementTimeoutMs: 30_000,
    })
    configuration = new PluginConfigurationService({ db, cipher: testCipher() })

    const manifestJson = await readFile(join(DEV_CONTROL_ROOT, 'plugin.manifest.json'), 'utf8')
    const manifest = JSON.parse(manifestJson)
    expect(manifest.plugin.version).toBe('0.7.0')
    const entrypoint = await readFile(join(DEV_CONTROL_ROOT, manifest.backend.entrypoint))
    storeRoot = await mkdtemp(join(tmpdir(), 'sara-l04-store-'))
    const bundleSha256 = sha256(Buffer.concat([Buffer.from(manifestJson), entrypoint]))
    const releaseRoot = join(storeRoot, 'sha256', bundleSha256)
    await mkdir(join(releaseRoot, 'backend'), { recursive: true })
    await writeFile(join(releaseRoot, 'manifest.json'), manifestJson)
    await writeFile(join(releaseRoot, manifest.backend.entrypoint), entrypoint)

    await admin.query('INSERT INTO public.tenant (id, name) VALUES ($1::uuid, $2)', [
      tenantA,
      `l04-a-${tenantA.slice(0, 8)}`,
    ])
    pluginId = randomUUID()
    await admin.query(
      `INSERT INTO public.plugin_catalog (id, slug, name, publisher, trust_level)
       VALUES ($1::uuid, 'dev-control', 'SARA Dev Control', 'SARA', 'internal')`,
      [pluginId]
    )
    const versionId = randomUUID()
    await admin.query(
      `INSERT INTO public.plugin_version (
         id, plugin_id, version, api_version, manifest_json, bundle_ref, bundle_sha256,
         ui_content_sha256, bundle_size_bytes, signature, signing_key_id, validation_status,
         validation_report_json, release_status, released_at)
       VALUES ($1::uuid, $2::uuid, '0.7.0', '1', $3::jsonb, $4, $5, $6, $7, '\\x00'::bytea,
               'l04-test-key', 'validated', $8::jsonb, 'released', now())`,
      [
        versionId,
        pluginId,
        manifestJson,
        `sha256/${bundleSha256}`,
        bundleSha256,
        sha256(`ui:${bundleSha256}`),
        entrypoint.length,
        JSON.stringify({ manifest_sha256: sha256(manifestJson) }),
      ]
    )
    installationId = installationIds.next()
    const names = derivePluginInstallationNames(installationId)
    await admin.query(
      `INSERT INTO public.plugin_installation
         (id, tenant_id, plugin_id, state, storage_schema, storage_role, created_by_actor_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'draft', $4, $5, 'l04-test')`,
      [installationId, tenantA, pluginId, names.schemaName, names.roleName]
    )
    await admin.query(
      buildInstallationStorageProvisioningSql({ installationId, tenantId: tenantA })
    )
    const base = { tenantId: tenantA, installationId, actor: platformAdmin }
    const staged = await lifecycle.stage({ ...base, pluginVersionId: versionId })
    const scopes = [
      ...new Set<string>(manifest.permissions.map((p: { key: string }) => p.key)),
    ].sort()
    expect(scopes).toContain('network.fetch')
    await installations.approvePermissions({ ...base, releaseId: staged.releaseId, scopes })
    await lifecycle.test({ ...base, releaseId: staged.releaseId })
    await lifecycle.activate({ ...base, releaseId: staged.releaseId })

    // The settings API refuses an IP literal as a site and accepts hostnames.
    await expect(
      configuration.putSettings({ ...base, values: { sites: ['10.0.0.1'] }, expectedRevision: 0 })
    ).rejects.toMatchObject({ code: 'settings_rejected' })
    await configuration.putSettings({
      ...base,
      values: { sites: ['shop.example.at'] },
      expectedRevision: 0,
    })

    const invocations = new InstallationInvocationService({
      db,
      bundleStoreRoot: storeRoot,
      runnerAuthority: () => authority,
      statementTimeoutMs: 30_000,
      configuration,
      // The real run, with the fake egress in place of system DNS + pinned HTTPS.
      run: (identity, input, options) =>
        runDevelopmentPluginOnce(identity, input, {
          ...options,
          network: fakeNetwork(options?.settings ?? {}),
        }),
    })
    invocationService = invocations
    items = new DevControlItemsService({ db, invocations })
    hook = new DevControlEmailReportHook({
      resolveInstallation: (tenantId) => items.resolveInstallation(tenantId),
      invocations,
    })
    current.hook = hook

    accountId = randomUUID()
    await admin.query(
      `INSERT INTO public.integration_account
         (id, tenant_id, user_id, provider, account_label, provider_account_id)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'imap', 'l04', $4)`,
      [accountId, tenantA, userA, `l04-${accountId.slice(0, 8)}`]
    )
    threadId = randomUUID()
    await admin.query(
      `INSERT INTO public.email_thread
         (id, tenant_id, user_id, source_provider, source_account_id, source_object_id,
          last_message_at)
       VALUES ($1::uuid, $2::uuid, $3::uuid, 'imap', $4::uuid, 'l04-thread', now())`,
      [threadId, tenantA, userA, accountId]
    )
  }, 240_000)

  afterAll(async () => {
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
        'DELETE FROM public.plugin_setting WHERE installation_id = ANY($1::uuid[])',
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
      await client.query('DELETE FROM public.email_message WHERE tenant_id = $1::uuid', [tenantA])
      await client.query('DELETE FROM public.email_thread WHERE tenant_id = $1::uuid', [tenantA])
      await client.query('DELETE FROM public.integration_account WHERE tenant_id = $1::uuid', [
        tenantA,
      ])
      await client.query('DELETE FROM public.tenant WHERE id = $1::uuid', [tenantA])
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK').catch(() => undefined)
      process.stderr.write(`l04 cleanup failed: ${(error as Error).message}\n`)
    }
    const leftovers = await sweepPluginObjects(client, SUITE_KEY, RESERVED_INSTALLATION_IDS)
    process.stdout.write(`l04 cleanup: own leftover roles=${leftovers.length}\n`)
    client.release()
    await adminDb?.destroy().catch(() => undefined)
    expect(leftovers).toEqual([])
  }, 120_000)

  it(
    '0.7.0: the sessions surface can run projector.status as a ui_request by a user, and it says no host is enrolled',
    async () => {
      const invoked = await invocationService.invoke({
        tenantId: tenantA,
        installationId,
        handler: 'projector.status',
        input: {},
        actor: { type: 'user', id: userA },
        invocationType: 'ui_request',
      })
      expect(invoked.outcome.status).toBe('completed')
      if (invoked.outcome.status !== 'completed') return
      expect(invoked.outcome.completion.attemptState).toBe('succeeded')
      expect(invoked.outcome.completion.result).toMatchObject({
        handler: 'projector.status',
        hosts_enrolled: 0,
        sessions: [],
      })
      // A handler not declared for `ui_request` is refused before anything runs.
      await expect(
        invocationService.invoke({
          tenantId: tenantA,
          installationId,
          handler: 'workitems.list',
          input: {},
          actor: { type: 'user', id: userA },
          invocationType: 'ui_request',
        })
      ).rejects.toMatchObject({ code: 'invocation_type_not_declared' })
    },
    RUN_TIMEOUT_MS
  )

  it(
    'an inserted inbound message is checked once and asked as site-report:<id>; a re-sync invokes nothing',
    async () => {
      const sync = new ExternalSyncService()
      // The sync writes with the admin connection here; the hook and the plugin run as sara_app.
      ;(sync as unknown as { db: Kysely<any> }).db = adminDb
      const notify = vi.spyOn(hook, 'notify')
      const handle = vi.spyOn(hook, 'handle')
      const secretSubject = `Betreff ${randomBytes(3).toString('hex')}`
      const sender = { name: 'Kundin', email: 'kundin@kunde.example.org' }
      const upsert = () =>
        (
          sync as unknown as { upsertEmailMessage(input: unknown): Promise<string> }
        ).upsertEmailMessage({
          tenantId: tenantA,
          userId: userA,
          threadId,
          provider: 'imap',
          sourceAccountId: accountId,
          sourceObjectId: 'l04-message-1',
          messageIdHeader: '<l04-1@kunde.example.org>',
          inReplyTo: null,
          references: [],
          fromAddr: sender,
          toAddrs: [{ name: null, email: 'support@example.at' }],
          ccAddrs: [],
          bccAddrs: [],
          replyToAddrs: [],
          subject: secretSubject,
          snippet: null,
          bodyText: null,
          bodyHtml:
            '<p>Der Warenkorb geht nicht: <a href="https://shop.example.at/cart?session=abc">Link</a></p>' +
            '<p>Auch shop.example.at/moved und https://news.example.net/x</p>',
          sentAt: null,
          receivedAt: new Date('2026-09-29T09:58:00.000Z'),
          direction: 'inbound',
          flags: {},
          rawHeaders: null,
          sourceEtag: null,
          sourceLastModifiedAt: null,
          deleted: false,
          raw: null,
          threadRefresh: 'defer',
        })

      const messageId = await upsert()
      expect(notify.mock.calls[0]![0]).toMatchObject({ emailMessageId: messageId, inserted: true })
      await vi.waitFor(() => expect(handle).toHaveBeenCalledTimes(1), { timeout: 5_000 })
      expect(await handle.mock.results[0]!.value).toBe('invoked')
      // Only the listed host was dialed, without the query; the redirect off the list was not.
      expect(dialed).toEqual(['https://shop.example.at/cart', 'https://shop.example.at/moved'])

      const decisionId = `site-report:${messageId}`
      const names = derivePluginInstallationNames(installationId)
      const stored = await admin.query(
        `SELECT tenant_id::text AS tenant_id, status, revision::integer AS revision, record
           FROM ${names.schemaName}.dev_control_decision WHERE decision_id = $1`,
        [decisionId]
      )
      expect(stored.rows).toHaveLength(1)
      const row = stored.rows[0]
      expect([row.tenant_id, row.status, row.revision]).toEqual([tenantA, 'proposed', 1])
      expect(row.record.title).toBe('Website-Meldung: shop.example.at')
      expect(row.record.recipients).toEqual([
        { kind: 'host', id: 'shop.example.at', label: 'shop.example.at' },
      ])
      const lines: string[] = row.record.question.split('\n')
      expect(lines[0]).toBe(`E-Mail-Nachricht ${messageId}, empfangen 2026-09-29T09:58:00.000Z`)
      expect(lines[1]).toMatch(
        /^https:\/\/shop\.example\.at\/cart\?session=abc — HTTP 503, \d+ ms$/u
      )
      expect(lines[2]).toBe(
        'https://news.example.net/x — nicht geprüft: keine konfigurierte Website'
      )
      // The site redirected off the list: Core's allowlist refused the hop, and the line says so.
      expect(lines[3]).toBe(
        'shop.example.at/moved — nicht geprüft: von der Netzwerk-Richtlinie abgelehnt (PLUGIN_SECURITY_VIOLATION)'
      )
      expect(lines).toHaveLength(4)
      const serialized = JSON.stringify(row.record)
      for (const secret of [secretSubject, sender.email, 'Warenkorb', 'body is never kept']) {
        expect(serialized).not.toContain(secret)
      }

      // Listed where Settings -> Entscheidungen reads it.
      const listed = await items.listDecisions({ tenantId: tenantA, userId: userA })
      expect(listed.state).toBe('ok')
      const decisions = (listed as unknown as { result: { decisions: { id: string }[] } }).result
        .decisions
      expect(decisions.map((decision) => decision.id)).toContain(decisionId)

      // The same message synced again is an update: nothing is invoked.
      expect(await upsert()).toBe(messageId)
      expect(notify.mock.calls[1]![0]).toMatchObject({ emailMessageId: messageId, inserted: false })
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 200))
      expect(handle).toHaveBeenCalledTimes(1)

      // A repeated run for the same message finds the decision and writes nothing.
      const again = await hook.handle({ ...notify.mock.calls[0]![0] })
      expect(again).toBe('invoked')
      const after = await admin.query(
        `SELECT count(*)::integer AS n, max(revision)::integer AS revision
           FROM ${names.schemaName}.dev_control_decision`
      )
      expect(after.rows[0]).toEqual({ n: 1, revision: 1 })
      expect(dialed).toHaveLength(2)

      const audit = await admin.query(
        `SELECT actor_type, actor_id, result FROM public.plugin_audit
          WHERE installation_id = $1::uuid AND operation = 'plugin.invocation.run'
            AND metadata_json->>'handler' = 'site.check' ORDER BY created_at`,
        [installationId]
      )
      expect(audit.rows).toEqual([
        { actor_type: 'system', actor_id: 'core.email-site-report', result: 'succeeded' },
        { actor_type: 'system', actor_id: 'core.email-site-report', result: 'succeeded' },
      ])
    },
    RUN_TIMEOUT_MS * 2
  )
})
