import { createHash, randomBytes } from 'node:crypto'
import { request, type IncomingHttpHeaders } from 'node:http'
import { connect, type AddressInfo } from 'node:net'

import { expect } from 'vitest'

import type { AssetSource } from '../src/assets'
import type {
  AssetResolution,
  AuthorityResult,
  CoreAuthorityClient,
  PublicationIdentity,
  SessionResolution,
} from '../src/authority'
import { loadGatewayConfig, type GatewayConfig, type GatewayLimits } from '../src/config'
import type { GatewayLogger, LogFields, LogLevel } from '../src/log'
import { createPluginGateway, type GatewayDependencies, type PluginGateway } from '../src/server'

export const PUBLIC_ORIGIN = 'https://plugins.sara.test'
export const PUBLIC_HOST = 'plugins.sara.test'
export const PRODUCT_ORIGIN = 'https://app.sara.test'
export const OTHER_ORIGIN = 'https://evil.example.test'

export const sha256 = (value: string | Uint8Array): string =>
  createHash('sha256').update(value).digest('hex')

export const ENTRY_BYTES = Buffer.from(
  '<!doctype html><script type="module" src="app.js"></script>'
)
export const ENTRY_SHA = sha256(ENTRY_BYTES)
export const BUNDLE_SHA = sha256('bundle-manifest-v1')
export const OTHER_SHA = sha256('some-other-bundle')
export const SESSION_TOKEN = 'uis_0123456789abcdef0123456789abcdef'
/** Gateway→Core credential for tests: random per run, in memory only, never a real value. */
export const CORE_TOKEN = randomBytes(32).toString('base64url')

export const IDS = {
  publication: '11111111-1111-4111-8111-111111111111',
  installation: '22222222-2222-4222-8222-222222222222',
  release: '33333333-3333-4333-8333-333333333333',
  session: '44444444-4444-4444-8444-444444444444',
  actor: '55555555-5555-4555-8555-555555555555',
  tenant: '66666666-6666-4666-8666-666666666666',
  issuer: '77777777-7777-4777-8777-777777777777',
  browser: '88888888-8888-4888-8888-888888888888',
} as const

export const NOW = Date.parse('2026-09-25T09:00:00.000Z')

export const baseEnv = (overrides: Record<string, string | undefined> = {}) => ({
  PLUGIN_GATEWAY_LISTEN_HOST: '127.0.0.1',
  PLUGIN_GATEWAY_LISTEN_PORT: '0',
  PLUGIN_GATEWAY_PUBLIC_ORIGIN: PUBLIC_ORIGIN,
  PLUGIN_GATEWAY_PRODUCT_ORIGINS: PRODUCT_ORIGIN,
  PLUGIN_GATEWAY_CORE_BASE_URL: 'http://127.0.0.1:3041',
  PLUGIN_GATEWAY_CORE_TOKEN: CORE_TOKEN,
  PLUGIN_GATEWAY_ASSET_ROOT: '/nonexistent/plugin-gateway-assets',
  ...overrides,
})

export const testConfig = (overrides: Record<string, string | undefined> = {}): GatewayConfig =>
  loadGatewayConfig(baseEnv(overrides))

export const publication = (overrides: Partial<PublicationIdentity> = {}): PublicationIdentity => ({
  publication_id: IDS.publication,
  installation_id: IDS.installation,
  immutable_release_id: IDS.release,
  release_epoch: 4,
  state: 'active',
  bundle_sha256: BUNDLE_SHA,
  release_bundle_sha256: BUNDLE_SHA,
  ...overrides,
})

export const assetResolution = (
  overrides: {
    publication?: Partial<PublicationIdentity>
    asset?: Partial<AssetResolution['asset']>
  } = {}
): AssetResolution => ({
  publication: publication(overrides.publication),
  asset: {
    path: 'index.html',
    sha256: ENTRY_SHA,
    byte_length: ENTRY_BYTES.length,
    ...overrides.asset,
  },
})

export const uiSession = (overrides: Record<string, unknown> = {}) => ({
  session_id: IDS.session,
  issuer: 'sara-core' as const,
  issuer_instance_id: IDS.issuer,
  actor_id: IDS.actor,
  tenant_id: IDS.tenant,
  installation_id: IDS.installation,
  surface_key: 'board',
  surface_route: '/board',
  gateway_origin: PUBLIC_ORIGIN,
  product_origin: PRODUCT_ORIGIN,
  asset_url: `${PUBLIC_ORIGIN}/sha256/${BUNDLE_SHA}/index.html`,
  bootstrap_nonce_sha256: sha256('nonce'),
  browser_session_id: IDS.browser,
  immutable_release_id: IDS.release,
  release_epoch: 4,
  permission_epoch: 1,
  granted_scopes: ['board.read'],
  issued_at: '2026-09-25T08:58:00.000Z',
  expires_at: '2026-09-25T09:03:00.000Z',
  max_expires_at: '2026-09-25T09:20:00.000Z',
  ttl_seconds: 300,
  revoked_at: null,
  revocation_reason: null,
  ...overrides,
})

export const sessionResolution = (
  overrides: { session?: Record<string, unknown>; publication?: Partial<PublicationIdentity> } = {}
): SessionResolution =>
  ({
    session: uiSession(overrides.session),
    publication: publication(overrides.publication),
  }) as SessionResolution

/** Scriptable authority double; records every call so tests can assert it was (not) consulted. */
export class FakeAuthority implements CoreAuthorityClient {
  assetResult: AuthorityResult<AssetResolution> = { outcome: 'allow', value: assetResolution() }
  sessionResult: AuthorityResult<SessionResolution> = {
    outcome: 'allow',
    value: sessionResolution(),
  }
  readonly assetCalls: Array<{ bundleSha256: string; assetPath: string }> = []
  readonly sessionCalls: Array<{ sessionToken: string; bundleSha256: string }> = []
  gate: Promise<void> | null = null

  async resolveAsset(input: { bundleSha256: string; assetPath: string }) {
    this.assetCalls.push({ ...input })
    if (this.gate !== null) await this.gate
    return this.assetResult
  }

  async resolveSession(input: { sessionToken: string; bundleSha256: string }) {
    this.sessionCalls.push({ ...input })
    return this.sessionResult
  }
}

export class MemoryAssets implements AssetSource {
  readonly blobs = new Map<string, Uint8Array>([[ENTRY_SHA, ENTRY_BYTES]])
  isReady = true

  async read(contentSha256: string, maxBytes: number): Promise<Uint8Array | null> {
    const blob = this.blobs.get(contentSha256)
    return blob === undefined || blob.length > maxBytes ? null : blob
  }

  async ready(): Promise<boolean> {
    return this.isReady
  }
}

export class MemoryLogger implements GatewayLogger {
  readonly lines: string[] = []
  log(level: LogLevel, event: string, fields: LogFields = {}): void {
    this.lines.push(JSON.stringify({ level, event, ...fields }))
  }
}

export interface Harness {
  readonly gateway: PluginGateway
  readonly port: number
  readonly authority: FakeAuthority
  readonly assets: MemoryAssets
  readonly logger: MemoryLogger
  close(): Promise<void>
}

export const startGateway = async (
  options: {
    env?: Record<string, string | undefined>
    peerAddress?: GatewayDependencies['peerAddress']
    now?: () => number
    /** Limits that have no environment key (in-flight budget, response deadline). */
    limits?: Partial<GatewayLimits>
    assets?: MemoryAssets
  } = {}
): Promise<Harness> => {
  const authority = new FakeAuthority()
  const assets = options.assets ?? new MemoryAssets()
  const logger = new MemoryLogger()
  const config = testConfig(options.env)
  const gateway = createPluginGateway(
    { ...config, limits: { ...config.limits, ...options.limits } },
    {
      authority,
      assets,
      logger,
      now: options.now ?? (() => NOW),
      peerAddress: options.peerAddress,
    }
  )
  const address: AddressInfo = await gateway.listen()
  return {
    gateway,
    port: address.port,
    authority,
    assets,
    logger,
    close: async () => {
      gateway.server.closeAllConnections()
      await new Promise<void>((resolve) => gateway.server.close(() => resolve()))
    },
  }
}

export interface SimpleResponse {
  readonly status: number
  readonly headers: IncomingHttpHeaders
  readonly body: Buffer
}

export const send = (
  port: number,
  options: {
    method?: string
    path: string
    headers?: Record<string, string>
    body?: string | Buffer
  }
): Promise<SimpleResponse> =>
  new Promise((resolve, reject) => {
    const req = request(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path,
        agent: false,
        headers: { host: PUBLIC_HOST, ...options.headers },
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks),
          })
        )
        res.on('error', reject)
      }
    )
    req.on('error', reject)
    req.end(options.body)
  })

/** Write raw bytes and parse the status line and headers of the first response. */
export const sendRaw = (port: number, raw: string | Buffer): Promise<SimpleResponse> =>
  new Promise((resolve, reject) => {
    const socket = connect({ host: '127.0.0.1', port })
    const chunks: Buffer[] = []
    socket.on('data', (chunk: Buffer) => chunks.push(chunk))
    socket.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ECONNRESET' && chunks.length > 0) return
      reject(error)
    })
    socket.on('close', () => {
      const text = Buffer.concat(chunks).toString('latin1')
      const [head = '', ...rest] = text.split('\r\n\r\n')
      const [statusLine = '', ...headerLines] = head.split('\r\n')
      const headers: IncomingHttpHeaders = {}
      for (const line of headerLines) {
        const index = line.indexOf(':')
        if (index > 0) headers[line.slice(0, index).toLowerCase()] = line.slice(index + 1).trim()
      }
      resolve({
        status: Number(statusLine.split(' ')[1] ?? 0),
        headers,
        body: Buffer.from(rest.join('\r\n\r\n'), 'latin1'),
      })
    })
    socket.write(raw)
    setTimeout(() => socket.end(), 200)
  })

export const assetPath = (hash = BUNDLE_SHA, path = 'index.html'): string =>
  `/sha256/${hash}/${path}`

/** Security headers every response must carry, whatever its status. */
export const expectSecurityHeaders = (response: SimpleResponse): void => {
  const csp = String(response.headers['content-security-policy'] ?? '')
  expect(csp).toContain("default-src 'none'")
  expect(csp).toContain('frame-ancestors')
  expect(response.headers['x-content-type-options']).toBe('nosniff')
  expect(response.headers['referrer-policy']).toBe('no-referrer')
  expect(typeof response.headers['cross-origin-resource-policy']).toBe('string')
  expect(response.headers['set-cookie']).toBeUndefined()
  expect(response.headers['access-control-allow-credentials']).toBeUndefined()
  expect(response.status < 300 || response.status >= 400).toBe(true)
}
