import { createHmac } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { UiSessionSchema } from '@sara/plugin-contracts'

import { UiSessionTokenCodec, UI_SESSION_TOKEN_PREFIX } from '../ui-session-token'
import { HASH, KEY, NOW, OTHER_KEY, PUBLICATION_ID, buildSession, issueToken } from './fixtures'

const codec = new UiSessionTokenCodec(KEY)

const flipCharacter = (value: string, index: number): string => {
  const replacement = value[index] === 'A' ? 'B' : 'A'
  return `${value.slice(0, index)}${replacement}${value.slice(index + 1)}`
}

describe('UiSessionTokenCodec', () => {
  it('round-trips a session and returns a UiSession that the shared contract accepts', () => {
    const token = issueToken()
    expect(token.startsWith(UI_SESSION_TOKEN_PREFIX)).toBe(true)
    const verified = codec.verify(token, NOW)
    expect(verified.ok).toBe(true)
    if (!verified.ok) return
    expect(verified.session).toEqual(buildSession())
    expect(UiSessionSchema.safeParse(verified.session).success).toBe(true)
    expect(verified.claims.publication_id).toBe(PUBLICATION_ID)
    expect(verified.bundleSha256).toBe(HASH)
    expect(verified.session.revoked_at).toBeNull()
  })

  it('refuses a key shorter than 32 bytes', () => {
    expect(() => new UiSessionTokenCodec(Buffer.alloc(31, 1))).toThrow()
  })

  it('refuses to issue a revoked session', () => {
    expect(() =>
      codec.issue({
        session: buildSession({ revoked_at: '2026-09-25T09:59:30.000Z', revocation_reason: 'x' }),
        publicationId: PUBLICATION_ID,
      })
    ).toThrow()
  })

  it('rejects a token signed with a different key', () => {
    expect(codec.verify(issueToken({}, { key: OTHER_KEY }), NOW)).toEqual({
      ok: false,
      reason: 'signature',
    })
  })

  it('rejects any tampering with the claims or the MAC', () => {
    const token = issueToken()
    const claimsStart = UI_SESSION_TOKEN_PREFIX.length
    const macStart = token.lastIndexOf('.') + 1
    for (const index of [
      claimsStart,
      claimsStart + 17,
      macStart - 2,
      macStart,
      token.length - 2,
      token.length - 1,
    ]) {
      const tampered = flipCharacter(token, index)
      const verified = codec.verify(tampered, NOW)
      expect(verified.ok).toBe(false)
    }
  })

  it('rejects re-signed claims that swap the tenant (signature covers the claims)', () => {
    const token = issueToken()
    const [, encoded] = /^sara-ui-session\.v1\.([^.]+)\./u.exec(token) as unknown as [
      string,
      string,
    ]
    const claims = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'))
    claims.session.tenant_id = '22222222-2222-4222-8222-222222222222'
    const forged = `${UI_SESSION_TOKEN_PREFIX}${Buffer.from(JSON.stringify(claims)).toString('base64url')}.${token.slice(token.lastIndexOf('.') + 1)}`
    expect(codec.verify(forged, NOW)).toEqual({ ok: false, reason: 'signature' })
  })

  it('rejects malformed input without throwing', () => {
    for (const value of [
      undefined,
      null,
      42,
      '',
      'Bearer x',
      'sara-ui-session.v2.a.b',
      'x'.repeat(9000),
    ]) {
      expect(codec.verify(value, NOW)).toEqual({ ok: false, reason: 'malformed' })
    }
  })

  it('rejects expired and not-yet-valid tokens at the exact boundaries', () => {
    const token = issueToken()
    expect(codec.verify(token, Date.parse('2026-09-25T10:04:00.000Z')).ok).toBe(false)
    expect(codec.verify(token, Date.parse('2026-09-25T10:03:59.999Z')).ok).toBe(true)
    expect(codec.verify(token, Date.parse('2026-09-25T09:58:59.999Z'))).toEqual({
      ok: false,
      reason: 'not_yet_valid',
    })
    expect(codec.verify(token, Date.parse('2026-09-25T10:04:00.000Z'))).toEqual({
      ok: false,
      reason: 'expired',
    })
  })

  it('rejects correctly signed claims that are not a valid session (extra or missing field)', () => {
    const sign = (claims: unknown) => {
      // Build a correctly MACed token around arbitrary claims to prove the claims are re-validated.
      const encoded = Buffer.from(JSON.stringify(claims)).toString('base64url')
      const mac = createHmac('sha256', KEY)
        .update(UI_SESSION_TOKEN_PREFIX)
        .update(encoded)
        .digest('base64url')
      return `${UI_SESSION_TOKEN_PREFIX}${encoded}.${mac}`
    }
    const omit = (value: Record<string, unknown>, ...keys: string[]) =>
      Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)))
    const signed = omit(buildSession(), 'revoked_at', 'revocation_reason')
    expect(
      codec.verify(sign({ v: 1, publication_id: PUBLICATION_ID, session: signed }), NOW).ok
    ).toBe(true)
    expect(
      codec.verify(
        sign({ v: 1, publication_id: PUBLICATION_ID, session: { ...signed, extra: 1 } }),
        NOW
      )
    ).toEqual({ ok: false, reason: 'claims' })
    const missingTenant = omit(signed, 'tenant_id')
    expect(
      codec.verify(sign({ v: 1, publication_id: PUBLICATION_ID, session: missingTenant }), NOW)
    ).toEqual({ ok: false, reason: 'claims' })
    expect(
      codec.verify(
        sign({ v: 1, publication_id: PUBLICATION_ID, session: { ...signed, revoked_at: null } }),
        NOW
      )
    ).toEqual({ ok: false, reason: 'claims' })
    expect(
      codec.verify(sign({ v: 2, publication_id: PUBLICATION_ID, session: signed }), NOW)
    ).toEqual({
      ok: false,
      reason: 'claims',
    })
  })
})
