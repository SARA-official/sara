/** PPW-405-T01: real auth, tenant-context PostgreSQL and routes; only stored bytes are local. */
import { createHash, createHmac, randomUUID } from 'node:crypto'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import Fastify, { type FastifyInstance } from 'fastify'
import { SignJWT } from 'jose'
import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const provider = vi.hoisted(() => {
  // Deliberately synthetic fixture credentials; no host/provider secret or session is used.
  process.env.SUPABASE_JWT_SECRET = 'ppw405-isolated-fixture-signing-value-not-a-secret'
  process.env.JWT_SECRET = 'ppw405-isolated-fixture-signing-value-not-a-secret'
  process.env.SUPABASE_JWT_ISSUER = 'https://ppw405.test.invalid/auth/v1'
  process.env.SARA_AUTH_LEGACY_HS256_ENABLED = 'true'
  return {
    bytes: new Map<string, Buffer>(),
    download: vi.fn(async (bucket: string, path: string) => {
      const bytes = provider.bytes.get(`${bucket}/${path}`)
      if (!bytes) throw new Error('Unexpected fixture storage read')
      return { data: { arrayBuffer: async () => Uint8Array.from(bytes).buffer }, error: null }
    }),
  }
})

vi.mock('../lib/auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/auth')>()),
  getSupabaseServiceClient: () => ({
    storage: {
      from: (bucket: string) => ({ download: (path: string) => provider.download(bucket, path) }),
    },
  }),
}))

import { closeDatabase, getDatabase, type Database } from '../config/database'
import { env } from '../config/env'
import { assetService } from '../services/AssetService'
import { assetRoutes } from './assets'
import { artifactRoutes } from './artifacts'
import { generatePublicId } from '../artifacts/public-id'
import { registerDatabaseTenantRouteScope } from '../middleware/database-tenant-route-scope'
import { registerRequestContextHooks } from '../middleware/request-context'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import {
  createTestDb,
  createTenantContextTestDb,
  ensureTenant,
  requireDraftMigrationTestDatabaseUrl,
} from '../tests/heartbeat/test-fixtures'

const tenantId = randomUUID()
const ownerId = randomUUID()
const peerId = randomUUID()
const instanceId = randomUUID()
const revisionId = randomUUID()
const outputId = randomUUID()
const privateAssetId = randomUUID()
const privateVersionId = randomUUID()
const workspaceAssetId = randomUUID()
const workspaceVersionId = randomUUID()
const workspaceCurrentVersionId = randomUUID()
const privateBytes = Buffer.from('<svg><title>PPW405 private fixture</title></svg>')
const workspaceBytes = Buffer.from('PPW405 shared workspace fixture')
const workspaceCurrentBytes = Buffer.from('PPW405 shared workspace current version')
const privatePath = `${tenantId}/generated/${privateAssetId}/private.svg`
const workspacePath = `${tenantId}/generated/${workspaceAssetId}/shared.txt`
const workspaceCurrentPath = `${tenantId}/generated/${workspaceAssetId}/shared-v2.txt`
const privateSourceObjectId = `artifact_render:${tenantId}:${randomUUID()}:svg`
const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex')

interface RuntimeIdentity {
  role: string
  superuser: boolean
  bypass: boolean
  tenant: string | null
  user: string | null
  platform: string | null
}

async function identity(db: Kysely<Database>): Promise<RuntimeIdentity> {
  const result = await sql<RuntimeIdentity>`SELECT current_user AS role,
    r.rolsuper AS superuser, r.rolbypassrls AS bypass,
    nullif(current_setting('app.tenant_id', true), '') AS tenant,
    nullif(current_setting('app.user_id', true), '') AS "user",
    current_setting('app.is_platform_admin', true) AS platform
    FROM pg_catalog.pg_roles r WHERE r.rolname = current_user`.execute(db)
  return result.rows[0]!
}

async function headers(userId: string, expiresAt?: number): Promise<Record<string, string>> {
  const token = await new SignJWT({
    email: `ppw405-${userId}@test.invalid`,
    role: 'authenticated',
    app_metadata: { tenant_id: tenantId },
    user_metadata: { tenant_id: tenantId },
  })
    .setProtectedHeader({ alg: 'HS256' })
    .setSubject(userId)
    .setAudience('authenticated')
    .setIssuer(env.SUPABASE_JWT_ISSUER!)
    .setExpirationTime(expiresAt ?? '5m')
    .sign(new TextEncoder().encode(env.SUPABASE_JWT_SECRET!))
  return { authorization: `Bearer ${token}`, 'x-sara-tenant-id': tenantId }
}

describe('PPW-405 direct Asset output boundary (isolated Schema V1)', () => {
  let admin: Kysely<Database>
  let runtime: Kysely<Database>
  let app: FastifyInstance
  const principals: Array<{ user: string; tenant: string; identity: RuntimeIdentity }> = []

  beforeAll(async () => {
    requireDraftMigrationTestDatabaseUrl()
    admin = createTestDb()
    runtime = createTenantContextTestDb()
    for (const db of [runtime, getDatabase()]) {
      const current = await identity(db)
      expect(current).toMatchObject({ role: 'sara_app', superuser: false, bypass: false })
    }
    await ensureTenant(admin, tenantId)
    for (const userId of [ownerId, peerId]) {
      await sql`INSERT INTO auth.users
        (id, aud, role, email, raw_app_meta_data, raw_user_meta_data, created_at, updated_at)
        VALUES (${userId}, 'authenticated', 'authenticated', ${`ppw405-${userId}@test.invalid`},
        '{}'::jsonb, '{}'::jsonb, now(), now())`.execute(admin)
      await sql`INSERT INTO public.user_profiles (id, user_id, email, tenant_id, role)
        VALUES (${userId}, ${userId}, ${`ppw405-${userId}@test.invalid`}, ${tenantId}, 'user')`.execute(
        admin
      )
      await sql`INSERT INTO public.user_roles (user_id, tenant_id, role)
        VALUES (${userId}, ${tenantId}, 'user')`.execute(admin)
    }

    for (const fixture of [
      {
        id: privateAssetId,
        version: privateVersionId,
        path: privatePath,
        bytes: privateBytes,
        filename: 'private.svg',
        mime: 'image/svg+xml',
        source: 'artifact_render_worker',
      },
      {
        id: workspaceAssetId,
        version: workspaceVersionId,
        path: workspacePath,
        bytes: workspaceBytes,
        filename: 'shared.txt',
        mime: 'text/plain',
        source: 'generated_asset',
      },
    ]) {
      provider.bytes.set(`assets/${fixture.path}`, fixture.bytes)
      await sql`INSERT INTO public.assets
        (id, tenant_id, owner_id, title, original_filename, mime, size_bytes,
         read_only, no_ai_usage, current_version, status)
        VALUES (${fixture.id}, ${tenantId}, ${ownerId}, ${fixture.filename}, ${fixture.filename},
          ${fixture.mime}, ${fixture.bytes.length}, true, false, 1, 'ready')`.execute(admin)
      await sql`INSERT INTO public.asset_versions
        (id, asset_id, version_number, storage_bucket, storage_path, filename, mime, size_bytes,
         checksum, metadata, status, created_by)
        VALUES (${fixture.version}, ${fixture.id}, 1, 'assets', ${fixture.path}, ${fixture.filename},
          ${fixture.mime}, ${fixture.bytes.length}, ${sha256(fixture.bytes)},
          ${JSON.stringify({ source: fixture.source })}::jsonb, 'ready', ${ownerId})`.execute(admin)
    }
    provider.bytes.set(`assets/${workspaceCurrentPath}`, workspaceCurrentBytes)
    await sql`INSERT INTO public.asset_versions
      (id, asset_id, version_number, storage_bucket, storage_path, filename, mime, size_bytes,
       checksum, metadata, status, created_by)
      VALUES (${workspaceCurrentVersionId}, ${workspaceAssetId}, 2, 'assets', ${workspaceCurrentPath},
        'shared-v2.txt', 'text/plain', ${workspaceCurrentBytes.length},
        ${sha256(workspaceCurrentBytes)}, ${JSON.stringify({ source: 'audio_transcription_derived' })}::jsonb,
        'ready', ${ownerId})`.execute(admin)
    await sql`UPDATE public.assets SET current_version = 2, original_filename = 'shared-v2.txt',
      mime = 'text/plain', size_bytes = ${workspaceCurrentBytes.length} WHERE id = ${workspaceAssetId}`
      .execute(admin)
    await sql`INSERT INTO public.asset_sources
      (id, asset_id, source_provider, source_object_id)
      VALUES (${randomUUID()}, ${privateAssetId}, 'sara',
        ${privateSourceObjectId})`.execute(admin)
    await sql`INSERT INTO public.artifact_instance
      (id, tenant_id, public_id, owner_user_id, artifact_type, title)
      VALUES (${instanceId}, ${tenantId}, ${generatePublicId('art')}, ${ownerId}, 'chart',
        'PPW405 owner-private fixture')`.execute(admin)
    const source = { mark: 'bar', values: [{ category: 'A', value: 12 }] }
    const digest = sha256(Buffer.from(JSON.stringify(source)))
    await sql`INSERT INTO public.artifact_revision
      (id, tenant_id, artifact_id, revision_number, source_schema_version, source_kind,
       source_manifest, source_sha256)
      VALUES (${revisionId}, ${tenantId}, ${instanceId}, 1, 1, 'agent_created',
        ${JSON.stringify({ ...source, $digest: digest })}::jsonb, ${digest})`.execute(admin)
    await sql`UPDATE public.artifact_instance SET current_revision_id = ${revisionId}
      WHERE id = ${instanceId}`.execute(admin)
    await sql`INSERT INTO public.artifact_output
      (id, tenant_id, revision_id, format, role, state, asset_version_id, byte_sha256, mime, size_bytes)
      VALUES (${outputId}, ${tenantId}, ${revisionId}, 'svg', 'primary', 'ready',
        ${privateVersionId}, ${sha256(privateBytes)}, 'image/svg+xml', ${privateBytes.length})`.execute(
      admin
    )

    app = Fastify({ logger: false })
    registerRequestContextHooks(app)
    registerDatabaseTenantRouteScope(app)
    app.addHook('onSend', async (request, _reply, payload) => {
      if (request.user && request.tenantId) {
        const observed = await runWithDatabaseTenantContext(
          {
            tenantId: request.tenantId,
            userId: request.user.id,
            tenantRole: request.tenantRole,
            isPlatformAdmin: request.isPlatformAdmin,
          },
          () => identity(getDatabase())
        )
        principals.push({ user: request.user.id, tenant: request.tenantId, identity: observed })
      }
      return payload
    })
    await app.register(assetRoutes)
    await app.register(artifactRoutes)
    await app.ready()
  })

  afterAll(async () => {
    await app?.close()
    await runtime?.destroy()
    await closeDatabase()
    if (admin) {
      await sql`DELETE FROM public.asset_audit_log WHERE tenant_id = ${tenantId}`.execute(admin)
      await sql`DELETE FROM public.artifact_output WHERE tenant_id = ${tenantId}`.execute(admin)
      await sql`UPDATE public.artifact_instance SET current_revision_id = NULL
        WHERE tenant_id = ${tenantId}`.execute(admin)
      await sql`DELETE FROM public.artifact_revision WHERE tenant_id = ${tenantId}`.execute(admin)
      await sql`DELETE FROM public.artifact_instance WHERE tenant_id = ${tenantId}`.execute(admin)
      await sql`DELETE FROM public.asset_sources WHERE asset_id IN
        (${privateAssetId}, ${workspaceAssetId})`.execute(admin)
      await sql`DELETE FROM public.assets WHERE id IN
        (${privateAssetId}, ${workspaceAssetId})`.execute(admin)
      await sql`DELETE FROM public.user_roles WHERE tenant_id = ${tenantId}`.execute(admin)
      await sql`DELETE FROM public.user_profiles WHERE tenant_id = ${tenantId}`.execute(admin)
      await sql`DELETE FROM public.tenant WHERE id = ${tenantId}`.execute(admin)
      await sql`DELETE FROM auth.users WHERE id IN (${ownerId}, ${peerId})`.execute(admin)
      await admin.destroy()
    }
    provider.bytes.clear()
  })

  it('PPW-405-T01 rejects same-tenant artifact backing downloads while workspace assets remain shared', async () => {
    const owner = await headers(ownerId)
    const peer = await headers(peerId)
    const ownerContent = await app.inject({
      method: 'GET',
      url: `/api/artifact-outputs/${outputId}/content`,
      headers: owner,
    })
    expect(ownerContent.statusCode).toBe(200)
    expect(ownerContent.rawPayload.equals(privateBytes)).toBe(true)
    expect(ownerContent.headers['cache-control']).toBe('private, no-store')
    const internalRecovery = await runWithDatabaseTenantContext(
      { tenantId, userId: ownerId, tenantRole: 'user', isPlatformAdmin: false },
      async () => ({
        source: await assetService.findGeneratedAssetBySource({
          tenant_id: tenantId,
          source: { source_provider: 'sara', source_object_id: privateSourceObjectId },
        }),
        checksum: await assetService.findGeneratedAssetByChecksum({
          tenant_id: tenantId,
          filename: 'private.svg',
          mime: 'image/svg+xml',
          checksum: sha256(privateBytes),
        }),
      })
    )
    expect(internalRecovery.source?.asset_version_id).toBe(privateVersionId)
    expect(internalRecovery.checksum?.asset_version_id).toBe(privateVersionId)

    provider.download.mockClear()
    const expiredOwnerContent = await app.inject({
      method: 'GET',
      url: `/api/artifact-outputs/${outputId}/content`,
      headers: await headers(ownerId, Math.floor(Date.now() / 1000) - 60),
    })
    expect(expiredOwnerContent.statusCode).toBe(401)
    expect(expiredOwnerContent.rawPayload.equals(privateBytes)).toBe(false)
    expect(provider.download).not.toHaveBeenCalled()
    const peerContent = await app.inject({
      method: 'GET',
      url: `/api/artifact-outputs/${outputId}/content`,
      headers: peer,
    })
    const peerRevision = await app.inject({
      method: 'GET',
      url: `/api/artifacts/${revisionId}`,
      headers: peer,
    })
    expect(peerContent.statusCode).toBe(404)
    expect(peerRevision.statusCode).toBe(404)
    expect(peerRevision.json()).not.toHaveProperty('source_json')
    expect(provider.download).not.toHaveBeenCalled()

    const shared = await app.inject({
      method: 'GET',
      url: `/api/assets/${workspaceAssetId}/download`,
      headers: peer,
    })
    expect(shared.statusCode).toBe(200)
    // Only use the production-returned token locally; neither URL nor token is printed/persisted.
    const sharedUrl = new URL(shared.json().url)
    const sharedFile = await app.inject({
      method: 'GET',
      url: `${sharedUrl.pathname}${sharedUrl.search}`,
    })
    expect(sharedFile.statusCode).toBe(200)
    expect(sharedFile.rawPayload.equals(workspaceCurrentBytes)).toBe(true)

    const priorVersion = await app.inject({
      method: 'GET',
      url: `/api/assets/${workspaceAssetId}/download?version=1`,
      headers: peer,
    })
    expect(priorVersion.statusCode).toBe(200)
    const priorVersionUrl = new URL(priorVersion.json().url)
    const priorVersionFile = await app.inject({
      method: 'GET',
      url: `${priorVersionUrl.pathname}${priorVersionUrl.search}`,
    })
    expect(priorVersionFile.statusCode).toBe(200)
    expect(priorVersionFile.rawPayload.equals(workspaceBytes)).toBe(true)

    provider.download.mockClear()
    const privateDownload = await app.inject({
      method: 'GET',
      url: `/api/assets/${privateAssetId}/download`,
      headers: peer,
    })
    const ownerGenericDownload = await app.inject({
      method: 'GET',
      url: `/api/assets/${privateAssetId}/download`,
      headers: owner,
    })
    // A capability signed before this fix must also fail: denying URL creation alone leaves
    // issued links usable. Use only the fixture's synthetic signing secret, never a host token.
    const legacyBody = Buffer.from(
      JSON.stringify({
        tenant_id: tenantId,
        asset_id: privateAssetId,
        asset_version_id: privateVersionId,
        version_number: 1,
        filename: 'private.svg',
        exp: Math.floor(Date.now() / 1000) + 60,
      })
    ).toString('base64url')
    const legacySignature = createHmac('sha256', env.JWT_SECRET!)
      .update(legacyBody)
      .digest('base64url')
    const legacyFile = await app.inject({
      method: 'GET',
      url: `/api/assets/${privateAssetId}/file?token=${encodeURIComponent(`${legacyBody}.${legacySignature}`)}`,
    })
    // The central public lookup fence also hides backing metadata, without hiding shared DAM.
    const peerPrivateDetail = await app.inject({
      method: 'GET',
      url: `/api/assets/${privateAssetId}`,
      headers: peer,
    })
    const peerSharedDetail = await app.inject({
      method: 'GET',
      url: `/api/assets/${workspaceAssetId}`,
      headers: peer,
    })
    const peerList = await app.inject({ method: 'GET', url: '/api/assets', headers: peer })
    expect(peerPrivateDetail.statusCode).toBe(404)
    expect(peerPrivateDetail.rawPayload.includes(Buffer.from('private.svg'))).toBe(false)
    expect(peerPrivateDetail.rawPayload.includes(Buffer.from('PPW405 owner-private fixture'))).toBe(
      false
    )
    expect(peerSharedDetail.statusCode).toBe(200)
    expect(peerSharedDetail.rawPayload.includes(Buffer.from('shared.txt'))).toBe(true)
    expect(peerList.statusCode).toBe(200)
    const listedWorkspaceAsset = peerList.json().items.find(
      (asset: { id: string }) => asset.id === workspaceAssetId
    )
    expect(listedWorkspaceAsset?.current_version_info.checksum).toBe(sha256(workspaceCurrentBytes))
    expect(listedWorkspaceAsset?.is_audio_derived).toBe(true)
    expect(
      Boolean(listedWorkspaceAsset)
    ).toBe(true)
    expect(peerList.json().items.some((asset: { id: string }) => asset.id === privateAssetId)).toBe(
      false
    )
    expect(peerList.rawPayload.includes(Buffer.from('private.svg'))).toBe(false)
    let fileStatus: number | null = null
    let privateBytesMatched = false
    let fileSha256: string | null = null
    if (privateDownload.statusCode === 200) {
      const privateUrl = new URL(privateDownload.json().url)
      const file = await app.inject({
        method: 'GET',
        url: `${privateUrl.pathname}${privateUrl.search}`,
      })
      fileStatus = file.statusCode
      privateBytesMatched = file.rawPayload.equals(privateBytes)
      fileSha256 = sha256(file.rawPayload)
    }
    expect(principals.some((p) => p.user === ownerId)).toBe(true)
    expect(principals.some((p) => p.user === peerId)).toBe(true)
    for (const observed of principals) {
      expect(observed.tenant).toBe(tenantId)
      expect(observed.identity).toMatchObject({
        role: 'sara_app',
        superuser: false,
        bypass: false,
        tenant: tenantId,
        user: observed.user,
        platform: 'false',
      })
    }
    const observation = {
      case: 'PPW-405-T01 direct Asset output boundary',
      auth: 'Production signed fixture JWT verifier, requireAuth and real database-backed membership; no authorization mock.',
      database: {
        role: 'sara_app',
        superuser: false,
        bypassRls: false,
        sameTenantDistinctUsers: true,
      },
      controls: {
        ownerCanonicalStatus: ownerContent.statusCode,
        ownerExactBytes: true,
        internalSourceRecoveryMatches: true,
        internalChecksumRecoveryMatches: true,
        expiredOwnerCanonicalStatus: expiredOwnerContent.statusCode,
        peerCanonicalStatus: peerContent.statusCode,
        peerRevisionStatus: peerRevision.statusCode,
        peerWorkspaceDownloadStatus: shared.statusCode,
        workspaceFileStatus: sharedFile.statusCode,
        workspaceExactBytes: true,
        peerGenericPrivateDetailStatus: peerPrivateDetail.statusCode,
        peerGenericPrivateDetailExposesFilename: peerPrivateDetail.rawPayload.includes(
          Buffer.from('private.svg')
        ),
        peerSharedDetailStatus: peerSharedDetail.statusCode,
        peerSharedListStatus: peerList.statusCode,
        peerSharedListContainsWorkspace: true,
        peerSharedListContainsPrivateBacking: false,
      },
      privateGeneric: {
        downloadStatus: privateDownload.statusCode,
        ownerDownloadStatus: ownerGenericDownload.statusCode,
        previouslyIssuedFileStatus: legacyFile.statusCode,
        fileStatus,
        exactPrivateBytes: privateBytesMatched,
        fileSha256,
        expectedSha256: sha256(privateBytes),
        storageReads: provider.download.mock.calls.length,
      },
      sourceBase: '577a1820a1b47daecb55bf61e012d62866a905ef',
      limits:
        'Isolated Schema V1 real DB/routes/auth, admin seed, controlled stored byte provider; no actual Supabase storage or renderer/export/live exploit.',
    }
    // Preserve characterisation before the denial assertion, including a genuine RED.
    console.info(JSON.stringify(observation))
    if (process.env.PPW405_REPRO_EVIDENCE_DIR) {
      await writeFile(
        join(process.env.PPW405_REPRO_EVIDENCE_DIR, 'observation.json'),
        JSON.stringify(observation, null, 2) + '\n'
      )
    }
    expect(
      privateDownload.statusCode,
      'Private artifact backing must not issue a generic download capability to its same-tenant non-owner'
    ).toBe(404)
    expect(ownerGenericDownload.statusCode).toBe(404)
    expect(legacyFile.statusCode).toBe(404)
    expect(legacyFile.json()).toEqual({ error: 'Asset file not found' })
    expect(provider.download).not.toHaveBeenCalled()
    expect(privateBytesMatched).toBe(false)
  })
})
