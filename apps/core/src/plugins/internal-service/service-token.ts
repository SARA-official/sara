import { createHash } from 'node:crypto'

/**
 * Bearer service credentials of Core's loopback-only internal services (the plugin gateway since
 * PLAT-105, the plugin runner since TD-046 S2). Only the SHA-256 of a configured value is kept in
 * memory; comparison hashes the presented value and compares digests in constant time.
 */
const BASE64URL_PATTERN = /^[A-Za-z0-9_-]+$/u

/** At least 32 bytes of entropy; canonical unpadded base64url of 32 bytes is 43 characters. */
export const MIN_SERVICE_TOKEN_BYTES = 32
export const MIN_SERVICE_TOKEN_LENGTH = 43
export const MAX_SERVICE_TOKEN_LENGTH = 512

/**
 * A canonical base64url string of at least 43 characters that decodes to at least 32 bytes. The
 * token is opaque to Core beyond that; what Core keeps is its SHA-256 digest.
 */
export const isWellFormedServiceToken = (value: string): boolean => {
  if (value.length < MIN_SERVICE_TOKEN_LENGTH || value.length > MAX_SERVICE_TOKEN_LENGTH) {
    return false
  }
  if (!BASE64URL_PATTERN.test(value)) return false
  const decoded = Buffer.from(value, 'base64url')
  return decoded.toString('base64url') === value && decoded.length >= MIN_SERVICE_TOKEN_BYTES
}

export const sha256OfServiceToken = (value: string): Buffer =>
  createHash('sha256').update(value, 'utf8').digest()

export const readServiceTokenSha256 = (raw: string | undefined): Buffer | null => {
  const value = raw ?? ''
  // No trimming: a value with surrounding whitespace is a provisioning mistake, and trimming it
  // here would make Core accept a token the gateway (which sends the raw value) never presents.
  return isWellFormedServiceToken(value) ? sha256OfServiceToken(value) : null
}
