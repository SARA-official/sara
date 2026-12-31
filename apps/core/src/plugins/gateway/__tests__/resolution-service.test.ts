import { describe, expect, it } from 'vitest'

import { UuidSchema } from '@sara/plugin-contracts'

import { derivePublicationId } from '../publication-authority'
import {
  ACTOR,
  FakeActorAccess,
  FakeContentTrees,
  FakePublications,
  FILE_HASH,
  GENERATION,
  HASH,
  INSTALLATION,
  MANIFEST_ASSET_FIELDS,
  NOW,
  OTHER_HASH,
  OTHER_KEY,
  OTHER_RELEASE,
  PUBLICATION_ID,
  RELEASE,
  TENANT_A,
  TENANT_B,
  activePointer,
  buildService,
  buildSession,
  issueToken,
} from './fixtures'

const PUBLICATION_KEYS = [
  'bundle_sha256',
  'immutable_release_id',
  'installation_id',
  'publication_id',
  'release_bundle_sha256',
  'release_epoch',
  'state',
]

const sessionRequest = (token = issueToken(), bundleSha256 = HASH) => ({
  session_token: token,
  bundle_sha256: bundleSha256,
})
const assetRequest = (path = 'ui/index.html', bundleSha256 = HASH) => ({
  bundle_sha256: bundleSha256,
  asset_path: path,
})

describe('derivePublicationId', () => {
  it('is a UUID, deterministic, and changes with every generation', () => {
    const first = derivePublicationId(INSTALLATION, 1)
    expect(UuidSchema.safeParse(first).success).toBe(true)
    expect(derivePublicationId(INSTALLATION, 1)).toBe(first)
    expect(derivePublicationId(INSTALLATION, 2)).not.toBe(first)
    expect(derivePublicationId(INSTALLATION.toUpperCase(), 1)).toBe(first)
  })
})

describe('resolveSession', () => {
  it('resolves a valid token to exactly {session, publication} with the contract keys', async () => {
    const { service, deps } = buildService()
    const outcome = await service.resolveSession(sessionRequest())
    expect(outcome.status).toBe(200)
    if (outcome.status !== 200) return
    expect(Object.keys(outcome.body).sort()).toEqual(['publication', 'session'])
    expect(Object.keys(outcome.body.publication).sort()).toEqual(PUBLICATION_KEYS)
    expect(outcome.body.publication).toEqual({
      publication_id: PUBLICATION_ID,
      installation_id: INSTALLATION,
      immutable_release_id: RELEASE,
      release_epoch: GENERATION,
      state: 'active',
      bundle_sha256: HASH,
      release_bundle_sha256: HASH,
    })
    expect(outcome.body.session).toEqual(buildSession())
    // Read under the session's tenant, never another.
    expect((deps.publications as FakePublications).reads).toEqual([
      { tenantId: TENANT_A, installationId: INSTALLATION },
    ])
  })

  it('reads the publication with the actor, the resolved role and no platform privilege', async () => {
    const contexts: unknown[] = []
    const { service } = buildService({
      publications: {
        async readPublication(input) {
          contexts.push(input.context)
          return { kind: 'found', pointer: activePointer() }
        },
      },
      actorAccess: new FakeActorAccess({ kind: 'member', tenantRole: 'admin' }),
    })
    expect((await service.resolveSession(sessionRequest())).status).toBe(200)
    expect(contexts).toEqual([
      { tenantId: TENANT_A, userId: ACTOR, tenantRole: 'admin', isPlatformAdmin: false },
    ])
  })

  it.each([
    ['a forged signature', () => issueToken({}, { key: OTHER_KEY })],
    ['garbage', () => 'not-a-token'],
    [
      'an expired session',
      () =>
        issueToken({
          issued_at: '2026-09-25T09:50:00.000Z',
          expires_at: '2026-09-25T09:55:00.000Z',
        }),
    ],
    [
      'a session issued in the future',
      () =>
        issueToken({
          issued_at: '2026-09-25T10:01:00.000Z',
          expires_at: '2026-09-25T10:05:00.000Z',
        }),
    ],
    [
      'a token bound to another gateway origin',
      () =>
        issueToken({
          gateway_origin: 'https://evil.example.test',
          asset_url: `https://evil.example.test/sha256/${HASH}/ui/index.html`,
        }),
    ],
  ])('denies %s with 401', async (_label, token) => {
    const { service } = buildService()
    const outcome = await service.resolveSession(sessionRequest(token()))
    expect(outcome.status).toBe(401)
  })

  it('denies a bundle hash the session was not issued for with 403', async () => {
    const { service } = buildService()
    expect((await service.resolveSession(sessionRequest(issueToken(), OTHER_HASH))).status).toBe(
      403
    )
  })

  it('denies with 403 when the actor no longer has access to the tenant', async () => {
    const { service, deps } = buildService({ actorAccess: new FakeActorAccess({ kind: 'denied' }) })
    expect((await service.resolveSession(sessionRequest())).status).toBe(403)
    expect((deps.publications as FakePublications).reads).toEqual([])
  })

  it('denies with 404 when the installation is not visible in the session tenant (RLS)', async () => {
    // The pointer exists, but in tenant B: under tenant A's context it is absent.
    const { service } = buildService({
      publications: new FakePublications({
        kind: 'found',
        pointer: activePointer({ tenantId: TENANT_B }),
      }),
    })
    expect((await service.resolveSession(sessionRequest())).status).toBe(404)
  })

  it.each([
    ['the release moved (activation/rollback)', { activeReleaseId: OTHER_RELEASE }],
    ['the epoch moved', { generation: GENERATION + 1 }],
    [
      'the published hash moved',
      { publicationContentSha256: OTHER_HASH, releaseContentSha256: OTHER_HASH },
    ],
    ['the installation is disabled', { installationState: 'disabled' }],
    ['the release is revoked', { releaseStatus: 'revoked' }],
    ['the version is revoked (hidden by RLS)', { versionReleaseStatus: null }],
  ])('denies with 410 when %s', async (_label, pointer) => {
    const { service } = buildService({
      publications: new FakePublications({ kind: 'found', pointer: activePointer(pointer) }),
    })
    expect((await service.resolveSession(sessionRequest())).status).toBe(410)
  })

  it('denies with 410 when the token names a publication id of an older generation', async () => {
    const { service } = buildService()
    const stale = issueToken(
      {},
      { publicationId: derivePublicationId(INSTALLATION, GENERATION - 1) }
    )
    expect((await service.resolveSession(sessionRequest(stale))).status).toBe(410)
  })

  it.each([
    ['no signing key', { tokens: null }],
    ['no gateway origin', { gatewayOrigin: null }],
    [
      'plugin tables absent',
      {
        publications: new FakePublications({
          kind: 'unavailable',
          code: 'PLUGIN_CONTROL_PLANE_ABSENT',
        }),
      },
    ],
    [
      'database failing',
      { publications: new FakePublications({ kind: 'unavailable', code: '42P01' }) },
    ],
    [
      'tenant access failing',
      { actorAccess: new FakeActorAccess({ kind: 'unavailable', code: 'x' }) },
    ],
    [
      'a corrupt pointer (publication hash differs from release hash)',
      {
        publications: new FakePublications({
          kind: 'found',
          pointer: activePointer({ releaseContentSha256: OTHER_HASH }),
        }),
      },
    ],
  ] as const)('is unavailable (503) with %s', async (_label, overrides) => {
    const { service } = buildService(overrides as never)
    expect((await service.resolveSession(sessionRequest())).status).toBe(503)
  })

  it.each([
    [{}],
    [{ session_token: 'x' }],
    [{ session_token: 'x', bundle_sha256: 'A'.repeat(64) }],
    [{ session_token: 'x', bundle_sha256: HASH, extra: true }],
    ['string'],
    [null],
  ])('rejects a malformed request body with 400 (%j)', async (body) => {
    const { service } = buildService()
    expect((await service.resolveSession(body)).status).toBe(400)
  })

  it('never passes the token to the decision log', async () => {
    const events: unknown[] = []
    const token = issueToken({}, { key: OTHER_KEY })
    const { service } = buildService({ onDecision: (event) => events.push(event) })
    await service.resolveSession(sessionRequest(token))
    await service.resolveSession(sessionRequest())
    const serialized = JSON.stringify(events)
    expect(serialized).not.toContain(token.slice(20, 60))
    expect(serialized).not.toContain('sara-ui-session')
    expect(events).toHaveLength(2)
  })
})

describe('resolveAsset', () => {
  const bootstrapped = async () => {
    const built = buildService()
    expect((await built.service.resolveSession(sessionRequest())).status).toBe(200)
    return built
  }

  it('denies a hash no verified session has bootstrapped (404), without touching the database', async () => {
    const { service, deps } = buildService()
    expect((await service.resolveAsset(assetRequest())).status).toBe(404)
    expect((deps.publications as FakePublications).reads).toEqual([])
  })

  it('resolves a bootstrapped hash to exactly {publication, asset}, re-reading under that tenant', async () => {
    const { service, deps } = await bootstrapped()
    const outcome = await service.resolveAsset(assetRequest())
    expect(outcome.status).toBe(200)
    if (outcome.status !== 200) return
    expect(Object.keys(outcome.body).sort()).toEqual(['asset', 'publication'])
    expect(Object.keys(outcome.body.publication).sort()).toEqual(PUBLICATION_KEYS)
    expect(outcome.body.asset).toEqual({
      path: 'ui/index.html',
      sha256: FILE_HASH,
      byte_length: 120,
    })
    expect(outcome.body.publication.bundle_sha256).toBe(HASH)
    expect((deps.publications as FakePublications).reads.at(-1)).toEqual({
      tenantId: TENANT_A,
      installationId: INSTALLATION,
    })
  })

  it('denies (410) and forgets the hash once the publication moved away from it', async () => {
    const { service, deps } = await bootstrapped()
    ;(deps.publications as FakePublications).result = {
      kind: 'found',
      pointer: activePointer({
        publicationContentSha256: OTHER_HASH,
        releaseContentSha256: OTHER_HASH,
        generation: 4,
      }),
    }
    expect((await service.resolveAsset(assetRequest())).status).toBe(410)
    // Forgotten: the next request does not even consult the database.
    const readsBefore = (deps.publications as FakePublications).reads.length
    expect((await service.resolveAsset(assetRequest())).status).toBe(404)
    expect((deps.publications as FakePublications).reads.length).toBe(readsBefore)
  })

  it('denies (410) once the installation is disabled', async () => {
    const { service, deps } = await bootstrapped()
    ;(deps.publications as FakePublications).result = {
      kind: 'found',
      pointer: activePointer({ installationState: 'disabled' }),
    }
    expect((await service.resolveAsset(assetRequest())).status).toBe(410)
  })

  it('denies a path outside the content tree (404)', async () => {
    const { service, deps } = await bootstrapped()
    ;(deps.contentTrees as FakeContentTrees).result = { kind: 'no_such_path' }
    expect((await service.resolveAsset(assetRequest('ui/other.js'))).status).toBe(404)
  })

  it.each([
    ['the backend entrypoint', 'backend/index.mjs'],
    ['a file under the backend directory', 'backend/lib/secret-logic.js'],
    ['the manifest', 'manifest.json'],
    ['a migration, even inside the UI root', 'ui/migrations/001_init.sql'],
    ['an undeclared root-level file', 'package.json'],
    ['a sibling directory of the UI root', 'uix/index.js'],
  ])('refuses to describe %s (404) without reading the content tree', async (_label, path) => {
    const { service, deps } = await bootstrapped()
    let lookups = 0
    ;(deps.contentTrees as FakeContentTrees).lookup = async () => {
      lookups += 1
      return {
        kind: 'found',
        entry: { path, type: 'file', byte_length: 1, sha256: FILE_HASH, executable: false },
      }
    }
    expect((await service.resolveAsset(assetRequest(path))).status).toBe(404)
    expect(lookups).toBe(0)
  })

  it.each([
    ['a surface entrypoint', 'ui/index.html'],
    ['a file under the UI root', 'ui/assets/app.js'],
    ['a declared translation outside the UI root', 'i18n/en.json'],
  ])('describes %s', async (_label, path) => {
    const { service, deps } = await bootstrapped()
    ;(deps.contentTrees as FakeContentTrees).result = {
      kind: 'found',
      entry: { path, type: 'file', byte_length: 1, sha256: FILE_HASH, executable: false },
    }
    const outcome = await service.resolveAsset(assetRequest(path))
    expect(outcome.status).toBe(200)
  })

  it('is unavailable (503), never permissive, when the manifest cannot be read', async () => {
    const { service, deps } = await bootstrapped()
    ;(deps.publications as FakePublications).result = {
      kind: 'found',
      pointer: activePointer({ manifestJson: { ui: 'nonsense' } }),
    }
    expect((await service.resolveAsset(assetRequest())).status).toBe(503)
  })

  it('never widens a root-level surface entrypoint to the whole bundle', async () => {
    const { service, deps } = await bootstrapped()
    ;(deps.publications as FakePublications).result = {
      kind: 'found',
      pointer: activePointer({
        manifestJson: {
          ...MANIFEST_ASSET_FIELDS,
          ui: { surfaces: [{ entrypoint: 'index.html' }], translations: {} },
        },
      }),
    }
    expect((await service.resolveAsset(assetRequest('index.html'))).status).toBe(200)
    expect((await service.resolveAsset(assetRequest('server.mjs'))).status).toBe(404)
  })

  it.each([
    ['blocked in the catalog', { catalogStatus: 'blocked' }],
    ['hidden from the tenant in the catalog', { catalogStatus: null }],
  ])('denies (410) a plugin %s', async (_label, pointer) => {
    const { service, deps } = await bootstrapped()
    ;(deps.publications as FakePublications).result = {
      kind: 'found',
      pointer: activePointer(pointer),
    }
    expect((await service.resolveAsset(assetRequest())).status).toBe(410)
    expect((await service.resolveSession(sessionRequest())).status).toBe(410)
  })

  it('is unavailable (503) when the content tree cannot be read or the database fails', async () => {
    const first = await bootstrapped()
    ;(first.deps.contentTrees as FakeContentTrees).result = { kind: 'unavailable', code: 'x' }
    expect((await first.service.resolveAsset(assetRequest())).status).toBe(503)

    const second = await bootstrapped()
    ;(second.deps.publications as FakePublications).result = { kind: 'unavailable', code: '42P01' }
    expect((await second.service.resolveAsset(assetRequest())).status).toBe(503)
  })

  it('stops vouching for a hash when the bootstrapping session expires', async () => {
    let now = NOW
    const { service } = buildService({ now: () => now })
    expect((await service.resolveSession(sessionRequest())).status).toBe(200)
    now = Date.parse(buildSession().max_expires_at)
    expect((await service.resolveAsset(assetRequest())).status).toBe(404)
  })

  it.each([
    [{ bundle_sha256: HASH }],
    [{ bundle_sha256: HASH, asset_path: '../etc/passwd' }],
    [{ bundle_sha256: HASH, asset_path: '/abs' }],
    [{ bundle_sha256: 'zz', asset_path: 'ui/index.html' }],
    [{ bundle_sha256: HASH, asset_path: 'ui/index.html', session_token: 'x' }],
  ])('rejects a malformed request body with 400 (%j)', async (body) => {
    const { service } = await bootstrapped()
    expect((await service.resolveAsset(body)).status).toBe(400)
  })

  it('does not let a session of one tenant vouch for another tenant installation', async () => {
    // Session in tenant A bootstraps HASH; the only active publication of HASH is in tenant B.
    const publications = new FakePublications((tenantId) =>
      tenantId === TENANT_A ? { kind: 'found', pointer: activePointer() } : { kind: 'absent' }
    )
    const { service } = buildService({ publications })
    expect((await service.resolveSession(sessionRequest())).status).toBe(200)
    expect(publications.reads.every((read) => read.tenantId === TENANT_A)).toBe(true)
    expect((await service.resolveAsset(assetRequest())).status).toBe(200)
    expect(publications.reads.every((read) => read.tenantId === TENANT_A)).toBe(true)
  })
})
