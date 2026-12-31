import { isAbsolute } from 'node:path'

import { readServiceTokenSha256 } from '../internal-service/service-token'

/**
 * Core-side configuration of the plugin gateway authority.
 *
 * Every value is optional at startup and every absent or malformed value fails closed at request
 * time: the endpoint that needs it answers `503`, which the gateway treats as "unavailable" and
 * refuses the request. Nothing here is ever logged by value; `describeMissing` names keys only.
 */
export interface PluginGatewayCoreConfig {
  /** HMAC-SHA256 key for Core-issued UI session tokens. At least 32 bytes. */
  readonly sessionSigningKey: Buffer | null
  /** The exact `https://` origin of the plugin gateway a session token must be bound to. */
  readonly gatewayOrigin: string | null
  /** Absolute path of the read-only content-addressed store the gateway serves from. */
  readonly contentRoot: string | null
  /**
   * SHA-256 of the gateway->Core bearer service credential. Only the digest is kept in memory:
   * comparison hashes the presented value and compares digests in constant time, so neither the
   * configured value nor its length is ever an input to a data-dependent comparison.
   */
  readonly serviceTokenSha256: Buffer | null
}

export const PLUGIN_UI_SESSION_SIGNING_KEY_ENV = 'SARA_PLUGIN_UI_SESSION_SIGNING_KEY'
export const PLUGIN_GATEWAY_ORIGIN_ENV = 'SARA_PLUGIN_GATEWAY_ORIGIN'
export const PLUGIN_UI_CONTENT_ROOT_ENV = 'SARA_PLUGIN_UI_CONTENT_ROOT'
/**
 * The gateway->Core service credential. Core's plugin-gateway keys carry the `SARA_` prefix; the
 * gateway reads the same value from `PLUGIN_GATEWAY_CORE_TOKEN` (its own key namespace).
 */
export const PLUGIN_GATEWAY_CORE_TOKEN_ENV = 'SARA_PLUGIN_GATEWAY_CORE_TOKEN'

export const MIN_SESSION_SIGNING_KEY_BYTES = 32
// The service-credential helpers moved to `../internal-service/service-token` (TD-046 S2) so the
// plugin runner's internal routes use the identical check; re-exported so existing imports hold.
export {
  MAX_SERVICE_TOKEN_LENGTH,
  MIN_SERVICE_TOKEN_BYTES,
  MIN_SERVICE_TOKEN_LENGTH,
  isWellFormedServiceToken,
  sha256OfServiceToken,
} from '../internal-service/service-token'

const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/u

const readSigningKey = (raw: string | undefined): Buffer | null => {
  const value = raw?.trim() ?? ''
  if (!BASE64URL_PATTERN.test(value)) return null
  const key = Buffer.from(value, 'base64url')
  // Reject anything that does not round-trip: a key that decodes differently than it reads is a
  // configuration mistake, not a key.
  if (key.toString('base64url') !== value) return null
  return key.length >= MIN_SESSION_SIGNING_KEY_BYTES ? key : null
}

export const parseExactHttpsOrigin = (raw: string | undefined): string | null => {
  const value = raw?.trim() ?? ''
  if (value === '') return null
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') return null
    return url.origin === value ? value : null
  } catch {
    return null
  }
}

const readContentRoot = (raw: string | undefined): string | null => {
  const value = raw?.trim() ?? ''
  return value !== '' && isAbsolute(value) && !value.includes('\0') ? value : null
}

export const readPluginGatewayCoreConfig = (
  env: NodeJS.ProcessEnv = process.env
): PluginGatewayCoreConfig => ({
  sessionSigningKey: readSigningKey(env[PLUGIN_UI_SESSION_SIGNING_KEY_ENV]),
  gatewayOrigin: parseExactHttpsOrigin(env[PLUGIN_GATEWAY_ORIGIN_ENV]),
  contentRoot: readContentRoot(env[PLUGIN_UI_CONTENT_ROOT_ENV]),
  serviceTokenSha256: readServiceTokenSha256(env[PLUGIN_GATEWAY_CORE_TOKEN_ENV]),
})

/** Names of the keys that are absent or invalid. Never values. */
export const describeMissing = (config: PluginGatewayCoreConfig): string[] => {
  const missing: string[] = []
  if (config.sessionSigningKey === null) missing.push(PLUGIN_UI_SESSION_SIGNING_KEY_ENV)
  if (config.gatewayOrigin === null) missing.push(PLUGIN_GATEWAY_ORIGIN_ENV)
  if (config.contentRoot === null) missing.push(PLUGIN_UI_CONTENT_ROOT_ENV)
  if (config.serviceTokenSha256 === null) missing.push(PLUGIN_GATEWAY_CORE_TOKEN_ENV)
  return missing
}
