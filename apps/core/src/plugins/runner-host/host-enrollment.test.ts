import { generateKeyPairSync, randomBytes, sign, verify } from 'node:crypto'

import {
  decideEnrollment,
  issueEnrollmentToken,
  revokeEnrollmentToken,
  rotateHostSigningKey,
  sha256Token,
  signingKeyInEffect,
  type EnrollmentTokenRecord,
  type HostSigningKey,
} from '@sara/plugin-contracts'
import { describe, expect, it } from 'vitest'

/**
 * DEV-403's exit proofs: TTL, hash-at-rest, use counting, Ed25519 binding, replay, revoke, rotate.
 *
 * The gate lives in `apps/core` for the reason documented in `dev-control-manifest.test.ts`:
 * `scripts/validation/gate-registry.ts` references neither `plugins/` nor any of the plugin
 * packages, so a test placed beside the implementation would never run in CI. `vitest related`
 * selects this file because it changed, and it exercises the module it imports.
 *
 * The Ed25519 keys here are real and generated per run. A test that asserted key binding with two
 * string literals would pass against an implementation that compares nothing.
 */
const HOUR_MS = 3_600_000
const T0 = Date.parse('2026-09-08T00:00:00.000Z')
const newToken = (): string => randomBytes(24).toString('hex')
const newKeyPair = () => {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519')
  return {
    privateKey,
    publicKeyBase64: publicKey
      .export({ format: 'der', type: 'spki' })
      .subarray(12)
      .toString('base64'),
  }
}

describe('enrollment token lifecycle', () => {
  it('keeps only a digest, never the token itself', () => {
    const token = newToken()
    const { record } = issueEnrollmentToken({ token, nowMs: T0, ttlMs: HOUR_MS })
    expect(record.tokenSha256).toBe(sha256Token(token))
    expect(JSON.stringify(record)).not.toContain(token)
    // A digest is not reversible into the secret, so holding the record is not holding the token.
    expect(record.tokenSha256).not.toBe(token)
  })

  it('refuses a token presented after its TTL, and accepts it one millisecond before', () => {
    const token = newToken()
    const { record } = issueEnrollmentToken({ token, nowMs: T0, ttlMs: HOUR_MS })
    const key = newKeyPair().publicKeyBase64
    expect(
      decideEnrollment(record, { token, publicKeyBase64: key, nowMs: T0 + HOUR_MS - 1 }).outcome
    ).toBe('accepted')
    const late = decideEnrollment(record, { token, publicKeyBase64: key, nowMs: T0 + HOUR_MS })
    expect(late).toEqual({ outcome: 'refused', reason: 'EXPIRED' })
  })

  it('counts uses and refuses the one after the last', () => {
    const token = newToken()
    const key = newKeyPair().publicKeyBase64
    let record: EnrollmentTokenRecord = issueEnrollmentToken({
      token,
      nowMs: T0,
      ttlMs: HOUR_MS,
      maxUses: 2,
    }).record

    for (let use = 0; use < 2; use += 1) {
      const decision = decideEnrollment(record, { token, publicKeyBase64: key, nowMs: T0 })
      expect(decision.outcome).toBe('accepted')
      if (decision.outcome !== 'accepted') return
      record = decision.record
    }
    expect(decideEnrollment(record, { token, publicKeyBase64: key, nowMs: T0 })).toEqual({
      outcome: 'refused',
      reason: 'USES_EXHAUSTED',
    })
  })

  it('is single-use by default, so a replay of a consumed token is refused', () => {
    const token = newToken()
    const key = newKeyPair().publicKeyBase64
    const { record } = issueEnrollmentToken({ token, nowMs: T0, ttlMs: HOUR_MS })
    expect(record.maxUses).toBe(1)
    const first = decideEnrollment(record, { token, publicKeyBase64: key, nowMs: T0 })
    expect(first.outcome).toBe('accepted')
    if (first.outcome !== 'accepted') return
    expect(decideEnrollment(first.record, { token, publicKeyBase64: key, nowMs: T0 })).toEqual({
      outcome: 'refused',
      reason: 'USES_EXHAUSTED',
    })
  })

  it('refuses a revoked token before its TTL, and names revocation rather than expiry', () => {
    const token = newToken()
    const key = newKeyPair().publicKeyBase64
    const { record } = issueEnrollmentToken({ token, nowMs: T0, ttlMs: HOUR_MS })
    const revoked = revokeEnrollmentToken(record, T0 + 60_000)
    expect(decideEnrollment(revoked, { token, publicKeyBase64: key, nowMs: T0 + 120_000 })).toEqual(
      { outcome: 'refused', reason: 'REVOKED' }
    )
    // Still REVOKED once it has also expired: the withdrawal is the answer an operator can act on.
    expect(
      decideEnrollment(revoked, { token, publicKeyBase64: key, nowMs: T0 + HOUR_MS + 1 })
    ).toEqual({ outcome: 'refused', reason: 'REVOKED' })
  })

  it('refuses a different token and an unknown record without leaking which', () => {
    const { record } = issueEnrollmentToken({ token: newToken(), nowMs: T0, ttlMs: HOUR_MS })
    const key = newKeyPair().publicKeyBase64
    expect(
      decideEnrollment(record, { token: newToken(), publicKeyBase64: key, nowMs: T0 })
    ).toEqual({ outcome: 'refused', reason: 'UNKNOWN_TOKEN' })
    expect(decideEnrollment(null, { token: newToken(), publicKeyBase64: key, nowMs: T0 })).toEqual({
      outcome: 'refused',
      reason: 'UNKNOWN_TOKEN',
    })
  })

  it('binds a token to one Ed25519 key when it was issued for one', () => {
    const token = newToken()
    const intended = newKeyPair()
    const other = newKeyPair()
    const { record } = issueEnrollmentToken({
      token,
      nowMs: T0,
      ttlMs: HOUR_MS,
      boundPublicKeyBase64: intended.publicKeyBase64,
    })
    expect(
      decideEnrollment(record, {
        token,
        publicKeyBase64: intended.publicKeyBase64,
        nowMs: T0,
      }).outcome
    ).toBe('accepted')
    expect(
      decideEnrollment(record, { token, publicKeyBase64: other.publicKeyBase64, nowMs: T0 })
    ).toEqual({ outcome: 'refused', reason: 'KEY_MISMATCH' })
  })
})

describe('host signing key rotation', () => {
  it('retires the previous key at the instant the new one activates', () => {
    const first = newKeyPair()
    const second = newKeyPair()
    const initial: readonly HostSigningKey[] = [
      {
        keyId: 'key-1',
        publicKeyBase64: first.publicKeyBase64,
        activatedAtMs: T0,
        retiredAtMs: null,
      },
    ]
    const rotated = rotateHostSigningKey(initial, {
      keyId: 'key-2',
      publicKeyBase64: second.publicKeyBase64,
      nowMs: T0 + HOUR_MS,
    })
    expect(rotated.map((key) => key.keyId)).toEqual(['key-1', 'key-2'])
    expect(rotated[0].retiredAtMs).toBe(T0 + HOUR_MS)
    expect(rotated[1].retiredAtMs).toBeNull()
    expect(signingKeyInEffect(rotated, T0 + 1)?.keyId).toBe('key-1')
    expect(signingKeyInEffect(rotated, T0 + HOUR_MS)?.keyId).toBe('key-2')
    expect(signingKeyInEffect(rotated, T0 - 1)).toBeNull()
  })

  it('verifies a real signature against the key in effect and rejects it against the other', () => {
    const first = newKeyPair()
    const second = newKeyPair()
    const keys = rotateHostSigningKey(
      [
        {
          keyId: 'key-1',
          publicKeyBase64: first.publicKeyBase64,
          activatedAtMs: T0,
          retiredAtMs: null,
        },
      ],
      { keyId: 'key-2', publicKeyBase64: second.publicKeyBase64, nowMs: T0 + HOUR_MS }
    )
    const payload = Buffer.from('host command envelope', 'utf8')
    const signedByFirst = sign(null, payload, first.privateKey)

    const spki = (base64: string) =>
      Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), Buffer.from(base64, 'base64')])
    const publicKeyOf = (base64: string) =>
      ({ key: spki(base64), format: 'der', type: 'spki' }) as const

    // Judged at a moment inside key-1's window it verifies; against key-2 it does not.
    const atRotation = signingKeyInEffect(keys, T0 + 1)
    expect(atRotation).not.toBeNull()
    expect(verify(null, payload, publicKeyOf(atRotation!.publicKeyBase64), signedByFirst)).toBe(
      true
    )
    const afterRotation = signingKeyInEffect(keys, T0 + HOUR_MS)
    expect(verify(null, payload, publicKeyOf(afterRotation!.publicKeyBase64), signedByFirst)).toBe(
      false
    )
  })

  it('refuses to rotate to a key id the host already knows', () => {
    const existing = newKeyPair()
    expect(() =>
      rotateHostSigningKey(
        [
          {
            keyId: 'key-1',
            publicKeyBase64: existing.publicKeyBase64,
            activatedAtMs: T0,
            retiredAtMs: null,
          },
        ],
        { keyId: 'key-1', publicKeyBase64: newKeyPair().publicKeyBase64, nowMs: T0 + 1 }
      )
    ).toThrow(/already known/u)
  })
})
