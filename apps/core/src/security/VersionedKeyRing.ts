import { lstatSync, readFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'

export type KeyRingDomain = 'api-key' | 'general'

export interface VersionedKeyRing {
  domain: KeyRingDomain
  activeVersion: string
  legacyVersion: string | null
  source: 'file' | 'legacy-env-bridge'
  activeKey(): string
  legacyKey(): string
  keyForVersion(version: string): string
}

interface KeyRingDocument {
  active: string
  legacy?: string | null
  keys: Record<string, string>
}

interface LoadKeyRingOptions {
  domain: KeyRingDomain
  fileEnvName: 'API_KEY_ENCRYPTION_KEYRING_FILE' | 'GENERAL_ENCRYPTION_KEYRING_FILE'
  legacyEnvName: 'API_KEY_ENCRYPTION_KEY' | 'ENCRYPTION_KEY'
  validateKey: (key: string) => void
}

const VERSION_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const MAX_KEY_RING_BYTES = 64 * 1024
const LEGACY_ENV_BRIDGE_FLAG = 'SARA_ENCRYPTION_KEYRING_LEGACY_ENV_BRIDGE'

function configurationError(domain: KeyRingDomain, detail: string): Error {
  return new Error(`${domain} encryption key ring is invalid: ${detail}`)
}

function assertVersion(
  domain: KeyRingDomain,
  value: unknown,
  field: string
): asserts value is string {
  if (typeof value !== 'string' || !VERSION_PATTERN.test(value)) {
    throw configurationError(domain, `${field} must be a bounded key version identifier`)
  }
}

function materializeRing(
  options: LoadKeyRingOptions,
  document: KeyRingDocument,
  source: VersionedKeyRing['source']
): VersionedKeyRing {
  assertVersion(options.domain, document.active, 'active')
  if (document.legacy !== undefined && document.legacy !== null) {
    assertVersion(options.domain, document.legacy, 'legacy')
  }
  if (!document.keys || typeof document.keys !== 'object' || Array.isArray(document.keys)) {
    throw configurationError(options.domain, 'keys must be an object')
  }
  if (source === 'file' && document.legacy && document.active === document.legacy) {
    throw configurationError(
      options.domain,
      'active and legacy versions must differ in a file-backed migration key ring'
    )
  }

  const keys = new Map<string, string>()
  for (const [version, key] of Object.entries(document.keys)) {
    assertVersion(options.domain, version, 'key version')
    if (typeof key !== 'string') {
      throw configurationError(options.domain, `key ${version} must be a string`)
    }
    options.validateKey(key)
    keys.set(version, key)
  }
  if (!keys.has(document.active)) {
    throw configurationError(options.domain, 'active version is missing from keys')
  }
  if (document.legacy && !keys.has(document.legacy)) {
    throw configurationError(options.domain, 'legacy version is missing from keys')
  }
  const allowedVersions = new Set(
    document.legacy ? [document.active, document.legacy] : [document.active]
  )
  if (
    keys.size !== allowedVersions.size ||
    [...keys.keys()].some((key) => !allowedVersions.has(key))
  ) {
    throw configurationError(
      options.domain,
      'keys may contain only the active and designated legacy versions'
    )
  }

  const keyForVersion = (version: string): string => {
    assertVersion(options.domain, version, 'requested version')
    const key = keys.get(version)
    if (!key) {
      throw new Error(`${options.domain} encryption key version is not configured`)
    }
    return key
  }

  return Object.freeze({
    domain: options.domain,
    activeVersion: document.active,
    legacyVersion: document.legacy ?? null,
    source,
    activeKey: () => keyForVersion(document.active),
    legacyKey: () => {
      if (!document.legacy) {
        throw new Error(`${options.domain} legacy encryption key is not configured`)
      }
      return keyForVersion(document.legacy)
    },
    keyForVersion,
  })
}

export function loadVersionedKeyRing(
  options: LoadKeyRingOptions,
  environment: NodeJS.ProcessEnv = process.env
): VersionedKeyRing {
  const keyRingPath = environment[options.fileEnvName]?.trim()
  if (keyRingPath) {
    if (!isAbsolute(keyRingPath)) {
      throw configurationError(options.domain, `${options.fileEnvName} must be an absolute path`)
    }
    const stat = lstatSync(keyRingPath)
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw configurationError(options.domain, 'key ring path must be a regular non-symlink file')
    }
    if ((stat.mode & 0o077) !== 0) {
      throw configurationError(options.domain, 'key ring file must not be group- or world-readable')
    }
    if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
      throw configurationError(options.domain, 'key ring file must be owned by the runtime user')
    }
    if (stat.size < 2 || stat.size > MAX_KEY_RING_BYTES) {
      throw configurationError(options.domain, 'key ring file size is outside the allowed range')
    }

    let parsed: unknown
    try {
      parsed = JSON.parse(readFileSync(keyRingPath, 'utf8'))
    } catch {
      throw configurationError(options.domain, 'key ring file is not valid JSON')
    }
    return materializeRing(options, parsed as KeyRingDocument, 'file')
  }

  if (environment[LEGACY_ENV_BRIDGE_FLAG]?.trim().toLowerCase() !== 'true') {
    throw configurationError(
      options.domain,
      `${options.fileEnvName} is required unless the explicit legacy migration bridge is enabled`
    )
  }
  const legacyKey = environment[options.legacyEnvName]
  if (!legacyKey) {
    throw configurationError(options.domain, `${options.legacyEnvName} is required by the bridge`)
  }
  options.validateKey(legacyKey)
  const bridgeVersion = 'legacy-env-v1'
  return materializeRing(
    options,
    {
      active: bridgeVersion,
      legacy: bridgeVersion,
      keys: { [bridgeVersion]: legacyKey },
    },
    'legacy-env-bridge'
  )
}

export function validateApiKeyEncryptionKey(key: string): void {
  if (!/^[0-9a-f]{64}$/i.test(key) || /^0{64}$/i.test(key)) {
    throw new Error('API key encryption material must be a nonzero 32-byte hexadecimal key')
  }
}

export function validateGeneralEncryptionKey(key: string): void {
  if (key.length < 16 || key.length > 4096 || key === 'change-me-in-production') {
    throw new Error('general encryption material must be a non-default bounded passphrase')
  }
}

let apiKeyRingCache: VersionedKeyRing | null = null
let generalKeyRingCache: VersionedKeyRing | null = null

export function getApiKeyEncryptionKeyRing(): VersionedKeyRing {
  apiKeyRingCache ??= loadVersionedKeyRing({
    domain: 'api-key',
    fileEnvName: 'API_KEY_ENCRYPTION_KEYRING_FILE',
    legacyEnvName: 'API_KEY_ENCRYPTION_KEY',
    validateKey: validateApiKeyEncryptionKey,
  })
  return apiKeyRingCache
}

export function getGeneralEncryptionKeyRing(): VersionedKeyRing {
  generalKeyRingCache ??= loadVersionedKeyRing({
    domain: 'general',
    fileEnvName: 'GENERAL_ENCRYPTION_KEYRING_FILE',
    legacyEnvName: 'ENCRYPTION_KEY',
    validateKey: validateGeneralEncryptionKey,
  })
  return generalKeyRingCache
}

export function clearEncryptionKeyRingCachesForTests(): void {
  if (process.env.SARA_UNIT_TESTS !== '1') {
    throw new Error('encryption key ring caches can only be cleared by unit tests')
  }
  apiKeyRingCache = null
  generalKeyRingCache = null
}

/** Core and worker entry points call this before accepting work. */
export function assertEncryptionKeyRingsConfigured(): void {
  getApiKeyEncryptionKeyRing()
  getGeneralEncryptionKeyRing()
}
