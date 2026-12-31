import { randomBytes, randomUUID } from 'node:crypto'

import { sql } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import { closeDatabase, getDatabase } from '../../../config/database'
import { runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { BootstrappedPublicationRegistry } from '../bootstrapped-publications'
import { PgPublicationAuthority, derivePublicationId } from '../publication-authority'
import { PluginGatewayResolutionService } from '../resolution-service'
import { UiSessionTokenCodec } from '../ui-session-token'

import {
  FakeActorAccess,
  FakeContentTrees,
  GATEWAY_ORIGIN,
  MANIFEST_ASSET_FIELDS,
  NOW,
  buildSession,
} from './fixtures'

/**
 * Tenant-scoped publication resolution against a real Schema V1 database, as `sara_app`.
 *
 * Seeds (as the disposable admin) one released plugin version installed and published in two
 * tenants with the SAME UI content hash, then proves through the production read path
 * (`PgPublicationAuthority`, the hardened pool, `runWithDatabaseTenantContext`):
 *
 * - a session token for tenant A / installation A resolves;
 * - tenant B's installation is invisible under tenant A's context — to the resolution AND to a
 *   raw query without the explicit tenant filter, so it is RLS and not only the WHERE clause;
 * - a (Core-signed) token that pairs tenant A with tenant B's installation is refused as absent.
 *
 * Run with
 * `SARA_INTEGRATION_RUNTIME_ROLE=sara_app pnpm test-db run --mode schema-v1 -- pnpm test:integration:core`.
 * Without `SARA_INTEGRATION_RUNTIME_ROLE=sara_app` the harness connects as the admin role, which
 * bypasses RLS: the tenant-isolation cases then fail for the wrong reason (a false red), and
 * `runs as sara_app without platform privilege` says so first.
 */
const enabled =
  process.env.SARA_INTEGRATION_TESTS === '1' && Boolean(process.env.SARA_TEST_ADMIN_DATABASE_URL)

const hex = (bytes: number) => randomBytes(bytes).toString('hex')

describe.skipIf(!enabled)('plugin gateway publication authority (sara_app, tenant RLS)', () => {
  const tenantA = randomUUID()
  const tenantB = randomUUID()
  const pluginId = randomUUID()
  const versionId = randomUUID()
  const installationA = randomUUID()
  const installationB = randomUUID()
  const releaseA = randomUUID()
  const releaseB = randomUUID()
  const uiHash = hex(32)
  const bundleHash = hex(32)
  let admin: pg.Pool

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: process.env.SARA_TEST_ADMIN_DATABASE_URL, max: 1 })
    await admin.query(
      'INSERT INTO public.tenant (id, name) VALUES ($1::uuid, $2), ($3::uuid, $4)',
      [
        tenantA,
        `plugin-gateway-a-${tenantA.slice(0, 8)}`,
        tenantB,
        `plugin-gateway-b-${tenantB.slice(0, 8)}`,
      ]
    )
    await admin.query(
      `INSERT INTO public.plugin_catalog (id, slug, name, publisher, trust_level)
       VALUES ($1::uuid, $2, 'Gateway RLS probe', 'SARA', 'internal')`,
      [pluginId, `gateway-rls-${hex(4)}`]
    )
    await admin.query(
      `INSERT INTO public.plugin_version (
         id, plugin_id, version, api_version, manifest_json, bundle_ref, bundle_sha256,
         ui_content_sha256, bundle_size_bytes, signature, signing_key_id, validation_status,
         release_status, released_at)
       VALUES ($1::uuid, $2::uuid, '1.0.0', '1', $3::jsonb, 'probe', $4, $5, 1, '\\x00'::bytea,
               'probe-key', 'validated', 'released', now())`,
      [versionId, pluginId, JSON.stringify(MANIFEST_ASSET_FIELDS), bundleHash, uiHash]
    )
    for (const [tenantId, installationId, releaseId] of [
      [tenantA, installationA, releaseA],
      [tenantB, installationB, releaseB],
    ] as const) {
      await admin.query(
        `INSERT INTO public.plugin_installation (
           id, tenant_id, plugin_id, state, storage_schema, storage_role, created_by_actor_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, 'active', $4, $5, 'integration-test')`,
        [installationId, tenantId, pluginId, `plugin_i_${hex(10)}`, `plugin_r_${hex(10)}`]
      )
      await admin.query(
        `INSERT INTO public.plugin_release (
           id, tenant_id, installation_id, plugin_id, plugin_version_id, bundle_sha256,
           ui_content_sha256, status, created_by_actor_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4::uuid, $5::uuid, $6, $7, 'eligible',
                 'integration-test')`,
        [releaseId, tenantId, installationId, pluginId, versionId, bundleHash, uiHash]
      )
      await admin.query(
        `INSERT INTO public.plugin_publication (
           installation_id, tenant_id, active_release_id, ui_content_sha256, generation,
           activated_by_actor_id)
         VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 1, 'integration-test')`,
        [installationId, tenantId, releaseId, uiHash]
      )
    }
  })

  afterAll(async () => {
    // Best effort on a disposable database; RESTRICT foreign keys dictate the order.
    const cleanup = [
      [
        'DELETE FROM public.plugin_publication WHERE installation_id = ANY($1::uuid[])',
        [installationA, installationB],
      ],
      [
        'DELETE FROM public.plugin_release WHERE installation_id = ANY($1::uuid[])',
        [installationA, installationB],
      ],
      [
        'DELETE FROM public.plugin_installation WHERE id = ANY($1::uuid[])',
        [installationA, installationB],
      ],
      ['DELETE FROM public.plugin_version WHERE id = ANY($1::uuid[])', [versionId]],
      ['DELETE FROM public.plugin_catalog WHERE id = ANY($1::uuid[])', [pluginId]],
      ['DELETE FROM public.tenant WHERE id = ANY($1::uuid[])', [tenantA, tenantB]],
    ] as const
    for (const [text, ids] of cleanup) {
      await admin?.query(text, [ids]).catch(() => undefined)
    }
    await admin?.end()
    await closeDatabase()
  })

  const contextA = {
    tenantId: tenantA,
    userId: randomUUID(),
    tenantRole: 'member',
    isPlatformAdmin: false,
  }

  it('runs as sara_app without platform privilege', async () => {
    const probe = await runWithDatabaseTenantContext(contextA, () =>
      sql<{ role: string; elevated: boolean }>`
        SELECT current_user::text AS role, public.app_is_platform_admin() AS elevated
      `.execute(getDatabase())
    )
    expect(probe.rows[0]).toEqual({ role: 'sara_app', elevated: false })
  })

  it('hides tenant B installation from tenant A at the RLS level, not only by the WHERE clause', async () => {
    const visible = await runWithDatabaseTenantContext(contextA, () =>
      sql<{ id: string }>`
        SELECT id::text AS id FROM public.plugin_installation
        WHERE id = ANY(${[installationA, installationB]}::uuid[])
      `.execute(getDatabase())
    )
    expect(visible.rows.map((row) => row.id)).toEqual([installationA])

    const authority = new PgPublicationAuthority()
    const own = await authority.readPublication({
      context: contextA,
      installationId: installationA,
    })
    expect(own.kind).toBe('found')
    const foreign = await authority.readPublication({
      context: contextA,
      installationId: installationB,
    })
    expect(foreign).toEqual({ kind: 'absent' })
  })

  it('resolves a tenant A session and refuses one that names tenant B installation', async () => {
    const key = randomBytes(32)
    const codec = new UiSessionTokenCodec(key)
    const service = new PluginGatewayResolutionService({
      tokens: codec,
      gatewayOrigin: GATEWAY_ORIGIN,
      publications: new PgPublicationAuthority(),
      contentTrees: new FakeContentTrees({ kind: 'no_such_path' }),
      actorAccess: new FakeActorAccess(),
      bootstrapped: new BootstrappedPublicationRegistry(),
      now: () => NOW,
    })
    const token = (installationId: string, releaseId: string) =>
      codec.issue({
        session: buildSession({
          tenant_id: tenantA,
          installation_id: installationId,
          immutable_release_id: releaseId,
          release_epoch: 1,
          asset_url: `${GATEWAY_ORIGIN}/sha256/${uiHash}/ui/index.html`,
        }),
        publicationId: derivePublicationId(installationId, 1),
      })

    const ownOutcome = await service.resolveSession({
      session_token: token(installationA, releaseA),
      bundle_sha256: uiHash,
    })
    expect(ownOutcome.status).toBe(200)
    if (ownOutcome.status === 200) {
      expect(ownOutcome.body.publication.installation_id).toBe(installationA)
      expect(ownOutcome.body.session.tenant_id).toBe(tenantA)
    }

    const crossOutcome = await service.resolveSession({
      session_token: token(installationB, releaseB),
      bundle_sha256: uiHash,
    })
    expect(crossOutcome.status).toBe(404)
  })
})
