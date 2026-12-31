import { createPublicKey, verify } from 'node:crypto'
import {
  buildHostSigningPayload,
  canonicalizeBridgeJson,
  getCommandSignedBody,
  hashesEqual,
  isRecord,
  sha256CanonicalBridgeJson,
  validateAuthenticatedHostMessage,
  validateCommandEnvelope,
} from './protocol-contract-adapter.js'

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex')

export interface HostReplayGuard {
  reserve(input: {
    readonly hostId: string
    readonly keyId: string
    readonly nonce: string
    readonly expiresAt: number
  }): Promise<'accepted' | 'replay'>
}

export interface CommandReservationPort {
  reserveAtomically(input: {
    readonly hostId: string
    readonly keyId: string
    readonly projectKey: string
    readonly sessionKey: string | null
    readonly commandType: string
    readonly commandId: string
    readonly idempotencyKey: string
    readonly payloadSha256: string
    readonly expiresAt: number
  }): Promise<'accepted' | 'duplicate' | 'replay' | 'conflict'>
}

export interface CommandAuthorityPort {
  authorise(input: {
    readonly commandType: string
    readonly payload: unknown
    /** Signed envelope claim; the port must resolve actual authority from trusted local state. */
    readonly signedAuthority: string
    readonly issuedAtMs: number
    readonly expiresAtMs: number
    readonly nowMs: number
  }): { readonly outcome: 'authorised' } | { readonly outcome: 'refused'; readonly reason: string }
}

export interface TrustedSigningKey {
  readonly keyId: string
  readonly publicKeyBase64: string
}

export type VerificationFailure =
  | 'INVALID_ENVELOPE'
  | 'INVALID_SIGNATURE'
  | 'KEY_MISMATCH'
  | 'EXPIRED'
  | 'REPLAY'
  | 'IDEMPOTENCY_CONFLICT'
  | 'SCOPE_MISMATCH'
  | 'AUTHORITY_REFUSED'

const publicKey = (base64: string) =>
  createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(base64, 'base64')]),
    format: 'der',
    type: 'spki',
  })

const signatureValid = (payload: string, signature: string, key: TrustedSigningKey): boolean => {
  try {
    return verify(
      null,
      Buffer.from(payload, 'utf8'),
      publicKey(key.publicKeyBase64),
      Buffer.from(signature, 'base64')
    )
  } catch {
    return false
  }
}

export async function verifyAuthenticatedHostRequest(
  message: unknown,
  context: {
    readonly now: number
    readonly maximumClockSkewMs?: number
    readonly key: TrustedSigningKey
    readonly replay: HostReplayGuard
  }
): Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: VerificationFailure }> {
  try {
    if (!validateAuthenticatedHostMessage(message) || !isRecord(message.auth))
      return { ok: false, reason: 'INVALID_ENVELOPE' }
    const auth = message.auth
    if (auth.key_id !== context.key.keyId) return { ok: false, reason: 'KEY_MISMATCH' }
    const skew = context.maximumClockSkewMs ?? 300_000
    if (Math.abs(context.now - Number(auth.timestamp_unix_ms)) > skew)
      return { ok: false, reason: 'EXPIRED' }
    const body = { ...message }
    delete body.auth
    if (!hashesEqual(sha256CanonicalBridgeJson(body), String(auth.body_sha256)))
      return { ok: false, reason: 'INVALID_ENVELOPE' }
    const unsignedAuth = { ...auth }
    delete unsignedAuth.signature
    if (!signatureValid(buildHostSigningPayload(unsignedAuth), String(auth.signature), context.key))
      return { ok: false, reason: 'INVALID_SIGNATURE' }
    const reserved = await context.replay.reserve({
      hostId: String(auth.host_id),
      keyId: context.key.keyId,
      nonce: String(auth.nonce),
      expiresAt: Number(auth.timestamp_unix_ms) + skew,
    })
    return reserved === 'accepted' ? { ok: true } : { ok: false, reason: 'REPLAY' }
  } catch {
    return { ok: false, reason: 'INVALID_ENVELOPE' }
  }
}

export async function verifyCommandEnvelope(
  message: unknown,
  context: {
    readonly now: number
    readonly hostId: string
    readonly projectKey: string
    readonly sessionKey?: string | null
    readonly key: TrustedSigningKey
    readonly commandAuthority: CommandAuthorityPort
    readonly reservations: CommandReservationPort
  }
): Promise<
  | { readonly ok: true; readonly disposition: 'execute' | 'duplicate' }
  | { readonly ok: false; readonly reason: VerificationFailure }
> {
  try {
    if (!validateCommandEnvelope(message)) return { ok: false, reason: 'INVALID_ENVELOPE' }
    if (message.key_id !== context.key.keyId) return { ok: false, reason: 'KEY_MISMATCH' }
    const issuedAt = Date.parse(String(message.issued_at)),
      expiresAt = Date.parse(String(message.expires_at))
    if (context.now < issuedAt || context.now >= expiresAt) return { ok: false, reason: 'EXPIRED' }
    if (
      message.host_id !== context.hostId ||
      message.project_key !== context.projectKey ||
      message.session_key !== (context.sessionKey ?? null)
    )
      return { ok: false, reason: 'SCOPE_MISMATCH' }
    const signedBody = getCommandSignedBody(message)
    const canonical = canonicalizeBridgeJson(signedBody)
    if (
      !hashesEqual(sha256CanonicalBridgeJson(message.payload), String(message.payload_sha256)) ||
      !hashesEqual(sha256CanonicalBridgeJson(signedBody), String(message.signed_body_sha256))
    )
      return { ok: false, reason: 'INVALID_ENVELOPE' }
    if (!signatureValid(canonical, String(message.signature), context.key))
      return { ok: false, reason: 'INVALID_SIGNATURE' }
    const authority = context.commandAuthority.authorise({
      commandType: String(message.command_type),
      payload: message.payload,
      signedAuthority: String(message.authority),
      issuedAtMs: issuedAt,
      expiresAtMs: expiresAt,
      nowMs: context.now,
    })
    if (authority.outcome !== 'authorised') return { ok: false, reason: 'AUTHORITY_REFUSED' }
    const result = await context.reservations.reserveAtomically({
      hostId: context.hostId,
      keyId: context.key.keyId,
      projectKey: context.projectKey,
      sessionKey: context.sessionKey ?? null,
      commandType: String(message.command_type),
      commandId: String(message.command_id),
      idempotencyKey: String(message.idempotency_key),
      payloadSha256: String(message.payload_sha256),
      expiresAt,
    })
    if (result === 'replay') return { ok: false, reason: 'REPLAY' }
    if (result === 'conflict') return { ok: false, reason: 'IDEMPOTENCY_CONFLICT' }
    return { ok: true, disposition: result === 'duplicate' ? 'duplicate' : 'execute' }
  } catch {
    return { ok: false, reason: 'INVALID_ENVELOPE' }
  }
}
