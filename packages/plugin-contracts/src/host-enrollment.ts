import { createHash, timingSafeEqual } from 'node:crypto'

/**
 * The enrollment-token lifecycle: how a host proves, once, that it is allowed to enroll.
 *
 * `host-protocol.ts` already describes the two messages — a request carrying an `enrollment_token`
 * and the host's Ed25519 public key, a response that must report `enrollment_token_consumed: true`.
 * What was missing is the half that decides whether that response may be sent at all. This module
 * is that decision, and nothing else: it holds no database, opens no connection and reads no clock
 * of its own. Time arrives as a parameter and storage as a port, because a token rule that consults
 * a global clock cannot be tested for expiry without waiting for it.
 *
 * **A token is never stored.** `issueEnrollmentToken` returns the secret to the caller once and
 * keeps only its SHA-256; every later check hashes the presented token and compares digests in
 * constant time. A record that held the token would turn a read of the store into the authority
 * the token represents.
 */
export type EnrollmentRefusal =
  | 'UNKNOWN_TOKEN'
  | 'EXPIRED'
  | 'USES_EXHAUSTED'
  | 'REVOKED'
  | 'KEY_MISMATCH'

export interface EnrollmentTokenRecord {
  readonly tokenSha256: string
  readonly issuedAtMs: number
  readonly expiresAtMs: number
  readonly maxUses: number
  readonly usedCount: number
  readonly revokedAtMs: number | null
  /**
   * The Ed25519 public key this token is bound to, if it was issued for one specific host. A token
   * bound to a key cannot enroll a different key even while it is otherwise valid.
   */
  readonly boundPublicKeyBase64: string | null
}

export interface IssuedEnrollmentToken {
  /** Returned to the caller exactly once. Not recoverable from the record. */
  readonly token: string
  readonly record: EnrollmentTokenRecord
}

export type EnrollmentDecision =
  | { readonly outcome: 'accepted'; readonly record: EnrollmentTokenRecord }
  | { readonly outcome: 'refused'; readonly reason: EnrollmentRefusal }

export const sha256Token = (token: string): string =>
  createHash('sha256').update(token, 'utf8').digest('hex')

const digestsEqual = (left: string, right: string): boolean => {
  const a = Buffer.from(left, 'utf8')
  const b = Buffer.from(right, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

export interface IssueEnrollmentTokenInput {
  readonly token: string
  readonly nowMs: number
  readonly ttlMs: number
  /** Defaults to 1: an enrollment token is single-use unless someone says otherwise. */
  readonly maxUses?: number
  readonly boundPublicKeyBase64?: string | null
}

export const issueEnrollmentToken = (input: IssueEnrollmentTokenInput): IssuedEnrollmentToken => {
  if (input.token.length < 32) {
    throw new Error('Enrollment token must be at least 32 characters.')
  }
  if (input.ttlMs <= 0) throw new Error('Enrollment token TTL must be positive.')
  const maxUses = input.maxUses ?? 1
  if (!Number.isInteger(maxUses) || maxUses < 1) {
    throw new Error('Enrollment token must allow at least one use.')
  }
  return {
    token: input.token,
    record: {
      tokenSha256: sha256Token(input.token),
      issuedAtMs: input.nowMs,
      expiresAtMs: input.nowMs + input.ttlMs,
      maxUses,
      usedCount: 0,
      revokedAtMs: null,
      boundPublicKeyBase64: input.boundPublicKeyBase64 ?? null,
    },
  }
}

/**
 * Decides one enrollment attempt.
 *
 * The order of the checks is deliberate: revocation is answered before expiry, and expiry before
 * the use counter, so a refusal names the reason an operator can act on. Revocation outranks
 * expiry because "we withdrew it" is the answer that matters when both are true.
 */
export const decideEnrollment = (
  record: EnrollmentTokenRecord | null,
  presented: { readonly token: string; readonly publicKeyBase64: string; readonly nowMs: number }
): EnrollmentDecision => {
  if (record === null) return { outcome: 'refused', reason: 'UNKNOWN_TOKEN' }
  if (!digestsEqual(record.tokenSha256, sha256Token(presented.token))) {
    return { outcome: 'refused', reason: 'UNKNOWN_TOKEN' }
  }
  if (record.revokedAtMs !== null) return { outcome: 'refused', reason: 'REVOKED' }
  if (presented.nowMs >= record.expiresAtMs) return { outcome: 'refused', reason: 'EXPIRED' }
  if (record.usedCount >= record.maxUses) {
    return { outcome: 'refused', reason: 'USES_EXHAUSTED' }
  }
  if (
    record.boundPublicKeyBase64 !== null &&
    record.boundPublicKeyBase64 !== presented.publicKeyBase64
  ) {
    return { outcome: 'refused', reason: 'KEY_MISMATCH' }
  }
  return {
    outcome: 'accepted',
    record: { ...record, usedCount: record.usedCount + 1 },
  }
}

export const revokeEnrollmentToken = (
  record: EnrollmentTokenRecord,
  nowMs: number
): EnrollmentTokenRecord =>
  record.revokedAtMs === null ? { ...record, revokedAtMs: nowMs } : record

/**
 * A host's command-signing keys over time.
 *
 * Rotation is not a second enrollment: the host keeps its identity and gains a new key, and the
 * previous key stops being accepted at a named instant rather than "eventually". `retiredAtMs` is
 * that instant, so a signature produced before it can still be judged after it — which is what
 * makes a rotation auditable instead of merely applied.
 */
export interface HostSigningKey {
  readonly keyId: string
  readonly publicKeyBase64: string
  readonly activatedAtMs: number
  readonly retiredAtMs: number | null
}

export const rotateHostSigningKey = (
  keys: readonly HostSigningKey[],
  next: { readonly keyId: string; readonly publicKeyBase64: string; readonly nowMs: number }
): readonly HostSigningKey[] => {
  if (keys.some((key) => key.keyId === next.keyId)) {
    throw new Error(`Signing key "${next.keyId}" is already known to this host.`)
  }
  return [
    ...keys.map((key) => (key.retiredAtMs === null ? { ...key, retiredAtMs: next.nowMs } : key)),
    {
      keyId: next.keyId,
      publicKeyBase64: next.publicKeyBase64,
      activatedAtMs: next.nowMs,
      retiredAtMs: null,
    },
  ]
}

/** The key a signature made at `atMs` must be judged against, or null if none was active. */
export const signingKeyInEffect = (
  keys: readonly HostSigningKey[],
  atMs: number
): HostSigningKey | null =>
  keys.find(
    (key) => key.activatedAtMs <= atMs && (key.retiredAtMs === null || atMs < key.retiredAtMs)
  ) ?? null
