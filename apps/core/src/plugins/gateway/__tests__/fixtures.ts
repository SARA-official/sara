import { createHash } from 'node:crypto'

import type { UiSession } from '@sara/plugin-contracts'

import { BootstrappedPublicationRegistry } from '../bootstrapped-publications'
import type { ContentTreeLookup, ContentTreePort } from '../content-tree-store'
import {
  derivePublicationId,
  type PublicationAuthorityPort,
  type PublicationPointer,
  type PublicationRead,
} from '../publication-authority'
import {
  PluginGatewayResolutionService,
  type ActorTenantAccessPort,
  type PluginGatewayResolutionDeps,
} from '../resolution-service'
import { UiSessionTokenCodec } from '../ui-session-token'

export const KEY = Buffer.alloc(32, 7)
export const OTHER_KEY = Buffer.alloc(32, 9)
export const GATEWAY_ORIGIN = 'https://plugins-dev.example.test'
export const PRODUCT_ORIGIN = 'https://dev.example.test'

export const TENANT_A = '11111111-1111-4111-8111-111111111111'
export const TENANT_B = '22222222-2222-4222-8222-222222222222'
export const ACTOR = '33333333-3333-4333-8333-333333333333'
export const INSTALLATION = '44444444-4444-4444-8444-444444444444'
export const RELEASE = '55555555-5555-4555-8555-555555555555'
export const OTHER_RELEASE = '66666666-6666-4666-8666-666666666666'
export const HASH = 'a'.repeat(64)
export const OTHER_HASH = 'b'.repeat(64)
export const FILE_HASH = 'c'.repeat(64)
export const GENERATION = 3

/** 2026-09-25T10:00:00Z */
export const NOW = Date.parse('2026-09-25T10:00:00.000Z')

export const buildSession = (overrides: Partial<UiSession> = {}): UiSession => ({
  session_id: '77777777-7777-4777-8777-777777777777',
  issuer: 'sara-core',
  issuer_instance_id: '88888888-8888-4888-8888-888888888888',
  actor_id: ACTOR,
  tenant_id: TENANT_A,
  installation_id: INSTALLATION,
  surface_key: 'main',
  surface_route: '/overview',
  gateway_origin: GATEWAY_ORIGIN,
  product_origin: PRODUCT_ORIGIN,
  asset_url: `${GATEWAY_ORIGIN}/sha256/${HASH}/ui/index.html`,
  bootstrap_nonce_sha256: createHash('sha256').update('nonce', 'utf8').digest('hex'),
  browser_session_id: '99999999-9999-4999-8999-999999999999',
  immutable_release_id: RELEASE,
  release_epoch: GENERATION,
  permission_epoch: 1,
  granted_scopes: [],
  issued_at: '2026-09-25T09:59:00.000Z',
  expires_at: '2026-09-25T10:04:00.000Z',
  max_expires_at: '2026-09-25T10:14:00.000Z',
  ttl_seconds: 300,
  revoked_at: null,
  revocation_reason: null,
  ...overrides,
})

export const PUBLICATION_ID = derivePublicationId(INSTALLATION, GENERATION)

export const issueToken = (
  overrides: Partial<UiSession> = {},
  options: { key?: Buffer; publicationId?: string } = {}
): string =>
  new UiSessionTokenCodec(options.key ?? KEY).issue({
    session: buildSession(overrides),
    publicationId: options.publicationId ?? PUBLICATION_ID,
  })

/** The manifest fields the asset scope reads; the rest of a real manifest is irrelevant to it. */
export const MANIFEST_ASSET_FIELDS = {
  schema_version: '1',
  backend: { entrypoint: 'backend/index.mjs', node_range: '>=22 <23' },
  ui: {
    surfaces: [{ key: 'main', entrypoint: 'ui/index.html', route: '/overview' }],
    translations: { en: 'i18n/en.json' },
  },
  storage: {
    migrations: [
      {
        key: 'init',
        path: 'ui/migrations/001_init.sql',
        sha256: 'd'.repeat(64),
        destructive: false,
      },
    ],
  },
}

export const activePointer = (overrides: Partial<PublicationPointer> = {}): PublicationPointer => ({
  installationId: INSTALLATION,
  tenantId: TENANT_A,
  installationState: 'active',
  activeReleaseId: RELEASE,
  generation: GENERATION,
  publicationContentSha256: HASH,
  releaseStatus: 'eligible',
  releaseContentSha256: HASH,
  versionReleaseStatus: 'released',
  manifestJson: MANIFEST_ASSET_FIELDS,
  catalogStatus: 'active',
  ...overrides,
})

/** Tenant-scoped fake: a pointer is visible only under the tenant that owns it, like RLS. */
export class FakePublications implements PublicationAuthorityPort {
  readonly reads: { tenantId: string; installationId: string }[] = []
  constructor(public result: PublicationRead | ((tenantId: string) => PublicationRead)) {}

  async readPublication(input: {
    readonly context: { readonly tenantId: string }
    readonly installationId: string
  }): Promise<PublicationRead> {
    this.reads.push({ tenantId: input.context.tenantId, installationId: input.installationId })
    const result =
      typeof this.result === 'function' ? this.result(input.context.tenantId) : this.result
    if (result.kind === 'found' && result.pointer.tenantId !== input.context.tenantId) {
      return { kind: 'absent' }
    }
    return result
  }
}

export class FakeContentTrees implements ContentTreePort {
  constructor(public result: ContentTreeLookup) {}
  async lookup(): Promise<ContentTreeLookup> {
    return this.result
  }
}

export class FakeActorAccess implements ActorTenantAccessPort {
  constructor(
    public result:
      | { kind: 'member'; tenantRole: string | null }
      | { kind: 'denied' }
      | { kind: 'unavailable'; code: string } = { kind: 'member', tenantRole: 'member' }
  ) {}
  async resolve() {
    return this.result
  }
}

export const buildService = (overrides: Partial<PluginGatewayResolutionDeps> = {}) => {
  const deps: PluginGatewayResolutionDeps = {
    tokens: new UiSessionTokenCodec(KEY),
    gatewayOrigin: GATEWAY_ORIGIN,
    publications: new FakePublications({ kind: 'found', pointer: activePointer() }),
    contentTrees: new FakeContentTrees({
      kind: 'found',
      entry: {
        path: 'ui/index.html',
        type: 'file',
        byte_length: 120,
        sha256: FILE_HASH,
        executable: false,
      },
    }),
    actorAccess: new FakeActorAccess(),
    bootstrapped: new BootstrappedPublicationRegistry(),
    now: () => NOW,
    ...overrides,
  }
  return { deps, service: new PluginGatewayResolutionService(deps) }
}
