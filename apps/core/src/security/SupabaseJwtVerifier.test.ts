import { SignJWT, UnsecuredJWT, createLocalJWKSet, exportJWK, generateKeyPair } from 'jose'
import { beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('../config/env', () => ({
  env: {
    SARA_AUTH_LEGACY_HS256_ENABLED: true,
  },
}))

import { type SupabaseJwtVerifierConfig, verifySupabaseAccessToken } from './SupabaseJwtVerifier'

const issuer = 'https://auth.example.invalid/auth/v1'
const subject = '11111111-1111-4111-8111-111111111111'
const legacySecret = 'legacy-transition-secret-that-is-long-enough-for-hs256'

let es256Config: SupabaseJwtVerifierConfig
let es256PrivateKey: CryptoKey

beforeAll(async () => {
  const pair = await generateKeyPair('ES256')
  const publicJwk = await exportJWK(pair.publicKey)
  publicJwk.alg = 'ES256'
  publicJwk.kid = 'current-signing-key'
  publicJwk.use = 'sig'
  es256PrivateKey = pair.privateKey
  es256Config = {
    issuer,
    legacyHs256Enabled: true,
    legacyHs256Secret: legacySecret,
    es256Jwks: createLocalJWKSet({ keys: [publicJwk] }),
  }
})

function claims(token: SignJWT): SignJWT {
  return token
    .setIssuer(issuer)
    .setAudience('authenticated')
    .setSubject(subject)
    .setExpirationTime('5m')
}

describe('SupabaseJwtVerifier', () => {
  it('accepts an ES256 access token from the configured JWKS', async () => {
    const token = await claims(
      new SignJWT({ email: 'operator@example.invalid' }).setProtectedHeader({
        alg: 'ES256',
        kid: 'current-signing-key',
      })
    ).sign(es256PrivateKey)

    await expect(verifySupabaseAccessToken(token, es256Config)).resolves.toMatchObject({
      sub: subject,
      email: 'operator@example.invalid',
    })
  })

  it('accepts HS256 only while the legacy bridge is explicitly enabled', async () => {
    const token = await claims(
      new SignJWT({ email: 'operator@example.invalid' }).setProtectedHeader({ alg: 'HS256' })
    ).sign(new TextEncoder().encode(legacySecret))

    await expect(verifySupabaseAccessToken(token, es256Config)).resolves.toMatchObject({
      sub: subject,
    })
    await expect(
      verifySupabaseAccessToken(token, { ...es256Config, legacyHs256Enabled: false })
    ).rejects.toMatchObject({ code: 'INVALID_TOKEN' })
  })

  it('rejects an unknown ES256 key identifier', async () => {
    const token = await claims(
      new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: 'unknown-signing-key' })
    ).sign(es256PrivateKey)

    await expect(verifySupabaseAccessToken(token, es256Config)).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
    })
  })

  it.each([
    ['wrong issuer', 'https://other.example.invalid/auth/v1', 'authenticated'],
    ['wrong audience', issuer, 'service_role'],
  ])('rejects %s', async (_label, tokenIssuer, audience) => {
    const token = await new SignJWT({})
      .setProtectedHeader({ alg: 'ES256', kid: 'current-signing-key' })
      .setIssuer(tokenIssuer)
      .setAudience(audience)
      .setSubject(subject)
      .setExpirationTime('5m')
      .sign(es256PrivateKey)

    await expect(verifySupabaseAccessToken(token, es256Config)).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
    })
  })

  it('classifies expiration and rejects unsecured tokens', async () => {
    const expired = await new SignJWT({})
      .setProtectedHeader({ alg: 'ES256', kid: 'current-signing-key' })
      .setIssuer(issuer)
      .setAudience('authenticated')
      .setSubject(subject)
      .setExpirationTime(0)
      .sign(es256PrivateKey)
    const unsecured = new UnsecuredJWT({ sub: subject, aud: 'authenticated', iss: issuer }).encode()

    await expect(verifySupabaseAccessToken(expired, es256Config)).rejects.toMatchObject({
      code: 'TOKEN_EXPIRED',
    })
    await expect(verifySupabaseAccessToken(unsecured, es256Config)).rejects.toMatchObject({
      code: 'INVALID_TOKEN',
    })
  })
})
