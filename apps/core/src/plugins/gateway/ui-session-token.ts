import { createHmac, timingSafeEqual } from 'node:crypto'

import { UiSessionSchema, UuidSchema, type UiSession } from '@sara/plugin-contracts'
import { z } from 'zod'

/**
 * Stateless, Core-signed UI session tokens.
 *
 * No UI session store exists (and adding one is a schema change), so the token itself carries the
 * session: the exact `UiSession` fields Core decided at issuance, plus the publication identity it
 * was issued against, authenticated with HMAC-SHA256 under a key only Core holds. The gateway never
 * sees the key and never parses the token; it hands the opaque string back to Core, which verifies
 * it and then re-checks every binding against current server state. Revocation is therefore not a
 * property of the token: a token whose publication, release, epoch, installation state or actor
 * membership no longer holds is refused at resolution time (see `resolution-service.ts`).
 *
 * Format: `sara-ui-session.v1.<base64url(JSON claims)>.<base64url(HMAC)>`, where the MAC covers the
 * version prefix and the encoded claims. The claims are not secret (the holder is the browser the
 * session was issued to), but they are integrity-protected; nothing in them is a credential beyond
 * the token as a whole.
 *
 * The token is a bearer credential. It is never logged, never put in a URL, and never echoed.
 */
export const UI_SESSION_TOKEN_PREFIX = 'sara-ui-session.v1.'
export const MAX_UI_SESSION_TOKEN_LENGTH = 8192

const TOKEN_PATTERN = /^sara-ui-session\.v1\.([A-Za-z0-9_-]{1,8000})\.([A-Za-z0-9_-]{43})$/u

/**
 * The signed claims: every `UiSession` field except the revocation pair (revocation is decided at
 * resolution, never frozen into a token), plus the publication identity and a format version.
 */
const SIGNED_UI_SESSION_FIELDS = {
  session_id: true,
  issuer: true,
  issuer_instance_id: true,
  actor_id: true,
  tenant_id: true,
  installation_id: true,
  surface_key: true,
  surface_route: true,
  gateway_origin: true,
  product_origin: true,
  asset_url: true,
  bootstrap_nonce_sha256: true,
  browser_session_id: true,
  immutable_release_id: true,
  release_epoch: true,
  permission_epoch: true,
  granted_scopes: true,
  issued_at: true,
  expires_at: true,
  max_expires_at: true,
  ttl_seconds: true,
} as const

type SignedUiSessionFields = Omit<UiSession, 'revoked_at' | 'revocation_reason'>

export const UiSessionTokenClaimsSchema = z
  .object({
    v: z.literal(1),
    publication_id: UuidSchema,
    session: z.record(z.string(), z.unknown()),
  })
  .strict()

export interface UiSessionTokenClaims {
  readonly v: 1
  readonly publication_id: string
  readonly session: SignedUiSessionFields
}

export type UiSessionTokenVerification =
  | {
      readonly ok: true
      readonly claims: UiSessionTokenClaims
      readonly session: UiSession
      readonly bundleSha256: string
    }
  | {
      readonly ok: false
      readonly reason: 'malformed' | 'signature' | 'claims' | 'not_yet_valid' | 'expired'
    }

const toUiSession = (fields: Record<string, unknown>): UiSession | null => {
  const keys = Object.keys(fields)
  if (
    keys.length !== Object.keys(SIGNED_UI_SESSION_FIELDS).length ||
    !keys.every((key) => key in SIGNED_UI_SESSION_FIELDS)
  ) {
    return null
  }
  const parsed = UiSessionSchema.safeParse({
    ...fields,
    revoked_at: null,
    revocation_reason: null,
  })
  return parsed.success ? parsed.data : null
}

const withoutRevocation = (session: UiSession): SignedUiSessionFields =>
  Object.fromEntries(
    Object.entries(session).filter(([key]) => key in SIGNED_UI_SESSION_FIELDS)
  ) as SignedUiSessionFields

/** The bundle (UI content tree) hash a session's tokenless asset URL is bound to. */
export const bundleSha256OfAssetUrl = (assetUrl: string): string | null => {
  const match = /^\/sha256\/([a-f0-9]{64})\//u.exec(new URL(assetUrl).pathname)
  return match?.[1] ?? null
}

export class UiSessionTokenCodec {
  readonly #key: Buffer

  constructor(key: Buffer) {
    if (key.length < 32) throw new Error('UI session signing key must be at least 32 bytes.')
    this.#key = Buffer.from(key)
  }

  #mac(encodedClaims: string): Buffer {
    return createHmac('sha256', this.#key)
      .update(UI_SESSION_TOKEN_PREFIX, 'utf8')
      .update(encodedClaims, 'utf8')
      .digest()
  }

  /**
   * Signs a session. Throws when the session is not a valid, unrevoked `UiSession`: a token Core
   * would itself refuse must never be issued.
   */
  issue(input: { readonly session: UiSession; readonly publicationId: string }): string {
    const session = UiSessionSchema.parse(input.session)
    if (session.revoked_at !== null || session.revocation_reason !== null) {
      throw new Error('A revoked UI session cannot be issued.')
    }
    if (!UuidSchema.safeParse(input.publicationId).success) {
      throw new Error('UI session publication id must be a UUID.')
    }
    const claims: UiSessionTokenClaims = {
      v: 1,
      publication_id: input.publicationId,
      session: withoutRevocation(session),
    }
    const encoded = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url')
    const token = `${UI_SESSION_TOKEN_PREFIX}${encoded}.${this.#mac(encoded).toString('base64url')}`
    if (token.length > MAX_UI_SESSION_TOKEN_LENGTH) {
      throw new Error('UI session token exceeds the maximum length.')
    }
    return token
  }

  verify(token: unknown, nowMs: number): UiSessionTokenVerification {
    if (typeof token !== 'string' || token.length > MAX_UI_SESSION_TOKEN_LENGTH) {
      return { ok: false, reason: 'malformed' }
    }
    const match = TOKEN_PATTERN.exec(token)
    if (match === null) return { ok: false, reason: 'malformed' }
    const [, encodedClaims, encodedMac] = match as unknown as [string, string, string]
    const supplied = Buffer.from(encodedMac, 'base64url')
    const expected = this.#mac(encodedClaims)
    // Canonical encoding only: the last base64url character carries two padding bits, and a
    // lenient decode would accept four spellings of one MAC.
    if (
      supplied.toString('base64url') !== encodedMac ||
      supplied.length !== expected.length ||
      !timingSafeEqual(supplied, expected)
    ) {
      return { ok: false, reason: 'signature' }
    }

    let decoded: unknown
    try {
      decoded = JSON.parse(Buffer.from(encodedClaims, 'base64url').toString('utf8'))
    } catch {
      return { ok: false, reason: 'claims' }
    }
    const claims = UiSessionTokenClaimsSchema.safeParse(decoded)
    if (!claims.success) return { ok: false, reason: 'claims' }
    const session = toUiSession(claims.data.session)
    if (session === null) return { ok: false, reason: 'claims' }
    const bundleSha256 = bundleSha256OfAssetUrl(session.asset_url)
    if (bundleSha256 === null) return { ok: false, reason: 'claims' }

    if (nowMs < Date.parse(session.issued_at)) return { ok: false, reason: 'not_yet_valid' }
    if (nowMs >= Date.parse(session.expires_at) || nowMs >= Date.parse(session.max_expires_at)) {
      return { ok: false, reason: 'expired' }
    }

    return {
      ok: true,
      claims: {
        v: 1,
        publication_id: claims.data.publication_id,
        session: withoutRevocation(session),
      },
      session,
      bundleSha256,
    }
  }
}
