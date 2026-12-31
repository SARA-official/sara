import { request } from 'node:http'

import { Sha256Schema, UiSessionSchema, UuidSchema, type UiSession } from '@sara/plugin-contracts'

import { CORE_TOKEN_PATTERN } from './config'

/**
 * The publication record Core holds as the sole authority for an installation's visible release
 * (ADR-016). `bundle_sha256` is the hash the publication pointer selects; `release_bundle_sha256`
 * is the hash registered for the immutable release. The gateway requires them to be equal.
 */
export interface PublicationIdentity {
  readonly publication_id: string
  readonly installation_id: string
  readonly immutable_release_id: string
  readonly release_epoch: number
  readonly state: 'active'
  readonly bundle_sha256: string
  readonly release_bundle_sha256: string
}

/** One file of the published bundle, as bound by the signed bundle manifest. */
export interface AssetDescriptor {
  readonly path: string
  readonly sha256: string
  readonly byte_length: number
}

export type AuthorityResult<T> =
  | { readonly outcome: 'allow'; readonly value: T }
  | { readonly outcome: 'deny' }
  | { readonly outcome: 'unavailable' }

export interface AssetResolution {
  readonly publication: PublicationIdentity
  readonly asset: AssetDescriptor
}

export interface SessionResolution {
  readonly session: UiSession
  readonly publication: PublicationIdentity
}

/**
 * The only authority the gateway consults. It is a port so that the gateway never holds the data
 * it would need to decide on its own: no database, no publication table, no session store.
 */
export interface CoreAuthorityClient {
  resolveAsset(input: {
    readonly bundleSha256: string
    readonly assetPath: string
  }): Promise<AuthorityResult<AssetResolution>>
  resolveSession(input: {
    readonly sessionToken: string
    readonly bundleSha256: string
  }): Promise<AuthorityResult<SessionResolution>>
}

export const CORE_ASSET_RESOLUTION_PATH = '/internal/plugin-gateway/v1/asset-resolutions'
export const CORE_SESSION_RESOLUTION_PATH = '/internal/plugin-gateway/v1/ui-session-resolutions'

const MAX_CORE_RESPONSE_BYTES = 64 * 1024

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const hasExactKeys = (value: Record<string, unknown>, keys: readonly string[]): boolean => {
  const actual = Object.keys(value).sort()
  const expected = [...keys].sort()
  return actual.length === expected.length && actual.every((key, index) => key === expected[index])
}

const isSha256 = (value: unknown): value is string => Sha256Schema.safeParse(value).success
const isUuid = (value: unknown): value is string => UuidSchema.safeParse(value).success

export const parsePublicationIdentity = (value: unknown): PublicationIdentity | null => {
  if (!isRecord(value)) return null
  if (
    !hasExactKeys(value, [
      'publication_id',
      'installation_id',
      'immutable_release_id',
      'release_epoch',
      'state',
      'bundle_sha256',
      'release_bundle_sha256',
    ])
  ) {
    return null
  }
  if (!isUuid(value.publication_id) || !isUuid(value.installation_id)) return null
  if (!isUuid(value.immutable_release_id)) return null
  if (!Number.isSafeInteger(value.release_epoch) || (value.release_epoch as number) < 0) return null
  if (value.state !== 'active') return null
  if (!isSha256(value.bundle_sha256) || !isSha256(value.release_bundle_sha256)) return null
  return value as unknown as PublicationIdentity
}

export const parseAssetResolution = (value: unknown): AssetResolution | null => {
  if (!isRecord(value) || !hasExactKeys(value, ['publication', 'asset'])) return null
  const publication = parsePublicationIdentity(value.publication)
  const asset = value.asset
  if (publication === null || !isRecord(asset)) return null
  if (!hasExactKeys(asset, ['path', 'sha256', 'byte_length'])) return null
  if (typeof asset.path !== 'string' || !isSha256(asset.sha256)) return null
  if (!Number.isSafeInteger(asset.byte_length) || (asset.byte_length as number) < 0) return null
  return { publication, asset: asset as unknown as AssetDescriptor }
}

export const parseSessionResolution = (value: unknown): SessionResolution | null => {
  if (!isRecord(value) || !hasExactKeys(value, ['session', 'publication'])) return null
  const publication = parsePublicationIdentity(value.publication)
  const session = UiSessionSchema.safeParse(value.session)
  if (publication === null || !session.success) return null
  return { session: session.data, publication }
}

interface CoreJsonResponse {
  readonly status: number
  readonly body: unknown
}

const DENIAL_STATUSES = new Set([401, 403, 404, 410])

/**
 * Loopback HTTP client for the Core endpoints the gateway needs. Every failure mode — timeout,
 * connection error, non-JSON, oversize, redirect, 5xx, unexpected status, or a 2xx body that does
 * not match the strict shape — maps to `deny` or `unavailable`. Nothing maps to `allow` except a
 * 200 whose body parses exactly.
 */
export class HttpCoreAuthorityClient implements CoreAuthorityClient {
  readonly #baseUrl: URL
  readonly #timeoutMs: number
  readonly #authorization: string

  constructor(baseUrl: string, timeoutMs: number, coreToken: string) {
    const url = new URL(baseUrl)
    if (url.protocol !== 'http:' || (url.hostname !== '127.0.0.1' && url.hostname !== '[::1]')) {
      throw new Error('Core authority must be reached over literal loopback.')
    }
    // The message names the rule, never the value.
    if (!CORE_TOKEN_PATTERN.test(coreToken)) throw new Error('Core token is malformed.')
    this.#baseUrl = url
    this.#timeoutMs = timeoutMs
    this.#authorization = `Bearer ${coreToken}`
  }

  async resolveAsset(input: {
    readonly bundleSha256: string
    readonly assetPath: string
  }): Promise<AuthorityResult<AssetResolution>> {
    return this.#resolve(
      CORE_ASSET_RESOLUTION_PATH,
      { bundle_sha256: input.bundleSha256, asset_path: input.assetPath },
      parseAssetResolution
    )
  }

  async resolveSession(input: {
    readonly sessionToken: string
    readonly bundleSha256: string
  }): Promise<AuthorityResult<SessionResolution>> {
    return this.#resolve(
      CORE_SESSION_RESOLUTION_PATH,
      { session_token: input.sessionToken, bundle_sha256: input.bundleSha256 },
      parseSessionResolution
    )
  }

  async #resolve<T>(
    path: string,
    payload: Record<string, string>,
    parse: (value: unknown) => T | null
  ): Promise<AuthorityResult<T>> {
    let response: CoreJsonResponse | null
    try {
      response = await this.#post(path, payload)
    } catch {
      return { outcome: 'unavailable' }
    }
    if (response === null) return { outcome: 'unavailable' }
    if (DENIAL_STATUSES.has(response.status)) return { outcome: 'deny' }
    if (response.status !== 200) return { outcome: 'unavailable' }
    const value = parse(response.body)
    return value === null ? { outcome: 'unavailable' } : { outcome: 'allow', value }
  }

  #post(path: string, payload: Record<string, string>): Promise<CoreJsonResponse | null> {
    const body = Buffer.from(JSON.stringify(payload), 'utf8')
    const target = new URL(path, this.#baseUrl)
    return new Promise((resolve, reject) => {
      const req = request(
        {
          protocol: 'http:',
          hostname: target.hostname.replace(/^\[|\]$/gu, ''),
          port: target.port,
          path: target.pathname,
          method: 'POST',
          agent: false,
          timeout: this.#timeoutMs,
          headers: {
            accept: 'application/json',
            authorization: this.#authorization,
            'content-type': 'application/json',
            'content-length': String(body.length),
          },
        },
        (res) => {
          const status = res.statusCode ?? 0
          const contentType = String(res.headers['content-type'] ?? '')
          const chunks: Buffer[] = []
          let size = 0
          res.on('data', (chunk: Buffer) => {
            size += chunk.length
            if (size > MAX_CORE_RESPONSE_BYTES) {
              res.destroy()
              resolve(null)
              return
            }
            chunks.push(chunk)
          })
          res.on('error', reject)
          res.on('end', () => {
            if (!/^application\/json(?:;\s*charset=utf-8)?$/iu.test(contentType)) {
              resolve(DENIAL_STATUSES.has(status) ? { status, body: null } : null)
              return
            }
            try {
              resolve({ status, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
            } catch {
              resolve(DENIAL_STATUSES.has(status) ? { status, body: null } : null)
            }
          })
        }
      )
      const deadline = setTimeout(() => req.destroy(new Error('core timeout')), this.#timeoutMs)
      req.on('timeout', () => req.destroy(new Error('core timeout')))
      req.on('error', (error) => {
        clearTimeout(deadline)
        reject(error)
      })
      req.on('close', () => clearTimeout(deadline))
      req.end(body)
    })
  }
}
