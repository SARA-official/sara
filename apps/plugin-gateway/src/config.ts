import { isAbsolute } from 'node:path'

/**
 * The complete environment contract of the plugin gateway. Every key the process reads is listed
 * here; an unknown `PLUGIN_GATEWAY_*` key refuses startup so that a typo cannot silently fall back
 * to a default. There is deliberately no key for a database, plugin-storage, or cache credential:
 * the gateway holds none (ADR-013), and the process refuses to start when one is present in its
 * environment at all (see `FORBIDDEN_CREDENTIAL_ENV`).
 */
export const GATEWAY_ENV_KEYS = [
  'PLUGIN_GATEWAY_LISTEN_HOST',
  'PLUGIN_GATEWAY_LISTEN_PORT',
  'PLUGIN_GATEWAY_PUBLIC_ORIGIN',
  'PLUGIN_GATEWAY_PRODUCT_ORIGINS',
  'PLUGIN_GATEWAY_CORE_BASE_URL',
  'PLUGIN_GATEWAY_CORE_TOKEN',
  'PLUGIN_GATEWAY_ASSET_ROOT',
  'PLUGIN_GATEWAY_CORE_TIMEOUT_MS',
  'PLUGIN_GATEWAY_MAX_ASSET_BYTES',
  'PLUGIN_GATEWAY_MAX_BODY_BYTES',
  'PLUGIN_GATEWAY_MAX_HEADER_BYTES',
  'PLUGIN_GATEWAY_MAX_HEADER_COUNT',
  'PLUGIN_GATEWAY_RATE_LIMIT_BURST',
  'PLUGIN_GATEWAY_RATE_LIMIT_PER_SECOND',
  'PLUGIN_GATEWAY_DRAIN_TIMEOUT_MS',
] as const

export type GatewayEnvKey = (typeof GATEWAY_ENV_KEYS)[number]

/**
 * The one credential the gateway holds: a bearer token for Core's internal resolution endpoints
 * (`/internal/plugin-gateway/v1/*`). It grants no storage, database, or cache access. At least 43
 * base64url characters, i.e. at least 32 bytes of entropy.
 */
export const CORE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43,512}$/u

/**
 * Environment names that denote a database, cache, or storage credential. Their mere presence in
 * the gateway's environment refuses startup: "proven unused" would have to be re-proven on every
 * change, refusal needs no proof. PM2 must therefore start the gateway with a filtered environment.
 */
export const FORBIDDEN_CREDENTIAL_ENV: readonly RegExp[] = [
  /^DATABASE_/iu,
  /^DATABASE$/iu,
  /^PG[A-Z_]*$/iu,
  /^POSTGRES/iu,
  /^SUPABASE/iu,
  /^REDIS/iu,
  /^S3_/iu,
  /^AWS_/iu,
  /^MINIO_/iu,
  /SERVICE_ROLE/iu,
  /^PLUGIN_STORAGE/iu,
  /^SARA_DB/iu,
  // Any other secret-shaped name: the internet-facing gateway needs none, so none may reach it.
  /(?:^|_)(?:SECRETS?|TOKENS?|PASSWORD|PASSWD|PASSPHRASE|CREDENTIALS?|KEYS?|APIKEY|DSN|COOKIE)(?:_|$)/iu,
]

/** A value that embeds credentials in a URL (`scheme://user:password@host`), whatever its key. */
const CREDENTIAL_URL_VALUE = /^[a-z][a-z0-9+.-]*:\/\/[^/\s@]*:[^/\s@]*@/iu

export interface GatewayLimits {
  readonly maxAssetBytes: number
  readonly maxBodyBytes: number
  readonly maxHeaderBytes: number
  readonly maxHeaderCount: number
  readonly maxTargetLength: number
  readonly rateLimitBurst: number
  readonly rateLimitPerSecond: number
  readonly coreTimeoutMs: number
  readonly drainTimeoutMs: number
  /**
   * Upper bound on asset bytes held for responses that have not finished, across all connections.
   * A client that requests a large asset and never reads it pins that buffer; this budget (with the
   * response deadline) keeps many such clients from exhausting the host's memory.
   */
  readonly maxInflightAssetBytes: number
  /** The same bound per rate-limit client key; never below `maxAssetBytes`. */
  readonly maxInflightAssetBytesPerClient: number
  /** A response not handed to the kernel within this time has its connection destroyed. */
  readonly responseDeadlineMs: number
}

export interface GatewayConfig {
  readonly listenHost: '127.0.0.1' | '::1'
  readonly listenPort: number
  /** Exact https origin the browser sees, e.g. `https://plugins-dev.hosted-sara.example`. */
  readonly publicOrigin: string
  /** Host header value (`host[:port]`) that requests proxied for the public origin carry. */
  readonly publicHost: string
  /** Product (parent) origins allowed as `frame-ancestors` and as session-endpoint CORS origins. */
  readonly productOrigins: readonly string[]
  /** Core loopback origin, e.g. `http://127.0.0.1:3041`. */
  readonly coreBaseUrl: string
  /** Bearer credential for Core's internal resolution endpoints. Never logged or echoed. */
  readonly coreToken: string
  /** Absolute path of the read-only content-addressed asset store. */
  readonly assetRoot: string
  readonly limits: GatewayLimits
}

export class GatewayConfigError extends Error {
  readonly problems: readonly string[]

  constructor(problems: readonly string[]) {
    // Problems name keys and rules only, never values: a misplaced secret must not be echoed.
    super(`Plugin gateway configuration refused: ${problems.join('; ')}`)
    this.name = 'GatewayConfigError'
    this.problems = problems
  }
}

const LOOPBACK_LISTEN_HOSTS = new Set(['127.0.0.1', '::1'])

const httpsOrigin = (value: string): string | null => {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return null
  if (url.origin !== value) return null
  return url.origin
}

const loopbackCoreOrigin = (value: string): string | null => {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    return null
  }
  // Literal loopback addresses only: `localhost` is resolved through the host's resolver and is
  // therefore not a loopback guarantee.
  if (url.protocol !== 'http:') return null
  if (url.hostname !== '127.0.0.1' && url.hostname !== '[::1]') return null
  if (url.username !== '' || url.password !== '' || url.port === '') return null
  if (url.origin !== value) return null
  return url.origin
}

const integer = (
  env: Readonly<Record<string, string | undefined>>,
  key: GatewayEnvKey,
  fallback: number | undefined,
  min: number,
  max: number,
  problems: string[]
): number => {
  const raw = env[key]
  if (raw === undefined || raw === '') {
    if (fallback === undefined) problems.push(`${key} is required`)
    return fallback ?? 0
  }
  if (!/^\d{1,10}$/u.test(raw)) {
    problems.push(`${key} must be a decimal integer`)
    return fallback ?? 0
  }
  const value = Number(raw)
  if (value < min || value > max) {
    problems.push(`${key} must be between ${min} and ${max}`)
    return fallback ?? 0
  }
  return value
}

/** Names of environment keys that denote a credential the gateway must never hold. */
export const forbiddenCredentialKeys = (
  env: Readonly<Record<string, string | undefined>>
): string[] => {
  const known = new Set<string>(GATEWAY_ENV_KEYS)
  return Object.keys(env)
    .filter((key) => env[key] !== undefined && !known.has(key))
    .filter(
      (key) =>
        FORBIDDEN_CREDENTIAL_ENV.some((pattern) => pattern.test(key)) ||
        CREDENTIAL_URL_VALUE.test(env[key] as string)
    )
    .sort()
}

export const loadGatewayConfig = (
  env: Readonly<Record<string, string | undefined>>
): GatewayConfig => {
  const problems: string[] = []

  const credentials = forbiddenCredentialKeys(env)
  if (credentials.length > 0) {
    problems.push(
      `credential-bearing environment keys are present and refused: ${credentials.join(', ')}`
    )
  }

  const known = new Set<string>(GATEWAY_ENV_KEYS)
  const unknown = Object.keys(env)
    .filter((key) => key.startsWith('PLUGIN_GATEWAY_') && !known.has(key))
    .sort()
  if (unknown.length > 0) problems.push(`unknown gateway keys: ${unknown.join(', ')}`)

  const listenHost = env.PLUGIN_GATEWAY_LISTEN_HOST ?? ''
  if (!LOOPBACK_LISTEN_HOSTS.has(listenHost)) {
    problems.push(
      'PLUGIN_GATEWAY_LISTEN_HOST must be the literal loopback address 127.0.0.1 or ::1'
    )
  }
  const listenPort = integer(env, 'PLUGIN_GATEWAY_LISTEN_PORT', undefined, 0, 65_535, problems)

  const publicOrigin = httpsOrigin(env.PLUGIN_GATEWAY_PUBLIC_ORIGIN ?? '')
  if (publicOrigin === null) {
    problems.push('PLUGIN_GATEWAY_PUBLIC_ORIGIN must be an exact https origin without path')
  }

  const productOrigins: string[] = []
  const rawProducts = (env.PLUGIN_GATEWAY_PRODUCT_ORIGINS ?? '')
    .split(',')
    .map((value) => value.trim())
    .filter((value) => value !== '')
  if (rawProducts.length === 0 || rawProducts.length > 8) {
    problems.push('PLUGIN_GATEWAY_PRODUCT_ORIGINS must list 1 to 8 comma-separated https origins')
  }
  for (const value of rawProducts) {
    const origin = httpsOrigin(value)
    if (origin === null) {
      problems.push('PLUGIN_GATEWAY_PRODUCT_ORIGINS contains a value that is not an https origin')
    } else if (origin === publicOrigin) {
      problems.push('PLUGIN_GATEWAY_PRODUCT_ORIGINS must not contain the gateway public origin')
    } else if (!productOrigins.includes(origin)) {
      productOrigins.push(origin)
    }
  }

  const coreBaseUrl = loopbackCoreOrigin(env.PLUGIN_GATEWAY_CORE_BASE_URL ?? '')
  if (coreBaseUrl === null) {
    problems.push(
      'PLUGIN_GATEWAY_CORE_BASE_URL must be an http origin on 127.0.0.1 or [::1] with an explicit port'
    )
  }

  const coreToken = env.PLUGIN_GATEWAY_CORE_TOKEN ?? ''
  if (!CORE_TOKEN_PATTERN.test(coreToken)) {
    problems.push(
      'PLUGIN_GATEWAY_CORE_TOKEN is required and must be at least 43 base64url characters (32 bytes)'
    )
  }

  const assetRoot = env.PLUGIN_GATEWAY_ASSET_ROOT ?? ''
  if (assetRoot === '' || !isAbsolute(assetRoot) || assetRoot.includes('\0')) {
    problems.push('PLUGIN_GATEWAY_ASSET_ROOT must be an absolute path')
  }

  const maxAssetBytes = integer(
    env,
    'PLUGIN_GATEWAY_MAX_ASSET_BYTES',
    8 * 1024 * 1024,
    1,
    64 * 1024 * 1024,
    problems
  )
  const limits: GatewayLimits = {
    coreTimeoutMs: integer(env, 'PLUGIN_GATEWAY_CORE_TIMEOUT_MS', 2_000, 100, 10_000, problems),
    maxAssetBytes,
    maxBodyBytes: integer(env, 'PLUGIN_GATEWAY_MAX_BODY_BYTES', 1_024, 128, 16_384, problems),
    maxHeaderBytes: integer(env, 'PLUGIN_GATEWAY_MAX_HEADER_BYTES', 8_192, 1_024, 16_384, problems),
    maxHeaderCount: integer(env, 'PLUGIN_GATEWAY_MAX_HEADER_COUNT', 48, 8, 100, problems),
    maxTargetLength: 1_024,
    rateLimitBurst: integer(env, 'PLUGIN_GATEWAY_RATE_LIMIT_BURST', 120, 1, 10_000, problems),
    rateLimitPerSecond: integer(
      env,
      'PLUGIN_GATEWAY_RATE_LIMIT_PER_SECOND',
      30,
      1,
      10_000,
      problems
    ),
    drainTimeoutMs: integer(env, 'PLUGIN_GATEWAY_DRAIN_TIMEOUT_MS', 10_000, 100, 10_000, problems),
    maxInflightAssetBytes: 256 * 1024 * 1024,
    maxInflightAssetBytesPerClient: Math.max(maxAssetBytes, 32 * 1024 * 1024),
    responseDeadlineMs: 120_000,
  }

  if (problems.length > 0) throw new GatewayConfigError(problems)

  return {
    listenHost: listenHost as '127.0.0.1' | '::1',
    listenPort,
    publicOrigin: publicOrigin as string,
    publicHost: new URL(publicOrigin as string).host,
    productOrigins,
    coreBaseUrl: coreBaseUrl as string,
    coreToken,
    assetRoot,
    limits,
  }
}
