/**
 * RFC 8785 (JCS) canonicalization + SHA-256 digest for artifact source identity
 * (ppw-102 identity §2: "kanonischer JSON (RFC 8785) der typisierten Quelle; SHA-256
 * 64-stellig lowercase").
 *
 * The repository already owns this exact algorithm — `canonicalReadModelJson` in
 * coordination/read-model/ordering.ts sorts object keys by UTF-16 code units, keeps array order,
 * serializes numbers/strings through JSON.stringify, and fails closed on cycles, non-finite
 * numbers and non-plain objects. It is REUSED, not rebuilt (slice contract S1: "vorhandene Util
 * WIEDERVERWENDEN"). The other `canonicalJson` candidates in the tree were rejected:
 * CapabilityGraphContracts sorts with `localeCompare` (locale-dependent, not JCS), the
 * authority-module copies drop undefined instead of rejecting and are module-private.
 * One deliberate tightening over vanilla JCS: a member whose value is `undefined` throws here
 * instead of being elided — fail closed over silently normalizing model input.
 */

import { createHash } from 'node:crypto'
import { canonicalReadModelJson } from '../coordination/read-model/ordering'

/** The RFC 8785 serialization of a JSON value; throws a TypeError for anything JSON-invalid. */
export function canonicalJcs(value: unknown): string {
  return canonicalReadModelJson(value)
}

/** SHA-256 over the JCS form: stable under key insertion order, order-sensitive for arrays. */
export function sha256Digest(value: unknown): string {
  return sha256DigestOfCanonical(canonicalReadModelJson(value))
}

/**
 * SHA-256 of an already-canonical string — the seam for callers that paid for the JCS
 * serialization once (payload measurement) and must not re-traverse a megabyte model payload.
 * Same 64-lowercase-hex contract as sha256Digest.
 */
export function sha256DigestOfCanonical(canonicalJson: string): string {
  return createHash('sha256').update(canonicalJson, 'utf8').digest('hex')
}
