import { timingSafeEqual } from 'node:crypto'
import type { IncomingHttpHeaders } from 'node:http'

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'

import { isWellFormedServiceToken, sha256OfServiceToken } from './service-token'

/**
 * The loopback boundary of Core's internal service routes: `/internal/plugin-gateway/*` (PLAT-105)
 * and `/internal/plugin-runner/*` (TD-046 S2). Extracted from `plugins/gateway/internal-guard.ts`
 * unchanged, so both services are admitted by exactly one implementation.
 *
 * Core serves public traffic through a loopback reverse proxy, so "the peer is loopback" alone says
 * nothing about who sent a request. What distinguishes the gateway is that it talks to Core
 * directly: a request is admitted only when the raw TCP peer is a loopback address AND no
 * forwarding header of any proxy is present. Caddy always sets `X-Forwarded-For` (and friends) on
 * what it forwards, so a public request that somehow reaches this prefix is refused even if a proxy
 * route is misconfigured.
 *
 * The raw socket address is read on purpose. `request.ip` is whatever Fastify's `trustProxy`
 * derives, and a future `trustProxy` setting would silently turn it into a client-supplied value.
 */
const LOOPBACK_PEERS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

export const isLoopbackPeer = (remoteAddress: string | undefined | null): boolean =>
  typeof remoteAddress === 'string' && LOOPBACK_PEERS.has(remoteAddress)

const FORWARDING_HEADER_EXACT = new Set(['forwarded', 'via', 'x-real-ip'])

export const isForwardingHeaderName = (name: string): boolean => {
  const lower = name.toLowerCase()
  return FORWARDING_HEADER_EXACT.has(lower) || lower.startsWith('x-forwarded-')
}

export const hasForwardingHeader = (
  headers: IncomingHttpHeaders,
  rawHeaders: readonly string[] = []
): boolean => {
  if (Object.keys(headers).some(isForwardingHeaderName)) return true
  // rawHeaders alternates name, value. Checked as well so that a header Node's parser folded or
  // dropped from the parsed map (for example a duplicate) still counts.
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index]
    if (name !== undefined && isForwardingHeaderName(name)) return true
  }
  return false
}

export const admitsInternalGatewayRequest = (input: {
  readonly remoteAddress: string | undefined | null
  readonly headers: IncomingHttpHeaders
  readonly rawHeaders?: readonly string[]
}): boolean =>
  isLoopbackPeer(input.remoteAddress) && !hasForwardingHeader(input.headers, input.rawHeaders)

/**
 * The gateway->Core bearer service credential, checked after the loopback guard.
 *
 * The loopback + no-forwarding-header rule alone trusts every local process that can open a TCP
 * connection to Core — including any in-host HTTP client that forwards attacker-shaped paths (a
 * confused deputy). The service credential removes that reliance: only the process provisioned
 * with the token (the plugin gateway) can call these routes.
 *
 * Exactly one `Authorization` header, `Bearer <token>`, where `<token>` is well-formed. The
 * presented value is hashed with SHA-256 and the digests are compared with `timingSafeEqual`, so
 * neither the configured value nor its length leaks through timing. The presented value is never
 * logged or returned.
 */
export type ServiceCredentialDecision = 'admit' | 'unconfigured' | 'refuse'

const BEARER_PATTERN = /^Bearer ([A-Za-z0-9_-]+)$/u

const presentedBearer = (
  headers: IncomingHttpHeaders,
  rawHeaders: readonly string[]
): string | null => {
  let count = 0
  for (let index = 0; index < rawHeaders.length; index += 2) {
    if (rawHeaders[index]?.toLowerCase() === 'authorization') count += 1
  }
  // Node keeps only the first of duplicate Authorization headers; refuse the ambiguity instead.
  if (count > 1) return null
  const value = headers.authorization
  if (typeof value !== 'string') return null
  const match = BEARER_PATTERN.exec(value)
  const token = match?.[1]
  return token !== undefined && isWellFormedServiceToken(token) ? token : null
}

export const checkServiceCredential = (input: {
  readonly configuredSha256: Buffer | null
  readonly headers: IncomingHttpHeaders
  readonly rawHeaders?: readonly string[]
}): ServiceCredentialDecision => {
  const configured = input.configuredSha256
  if (configured === null || configured.length !== 32) return 'unconfigured'
  const token = presentedBearer(input.headers, input.rawHeaders ?? [])
  // Hash even when nothing usable was presented, so the refusal paths cost the same.
  const presented = sha256OfServiceToken(token ?? '')
  const equal = timingSafeEqual(presented, configured)
  return token !== null && equal ? 'admit' : 'refuse'
}

export interface InternalServiceGuardOptions {
  /** SHA-256 of the configured bearer credential; `null` = unconfigured (every admitted request 503). */
  readonly configuredTokenSha256: Buffer | null
  /** Called once per admitted request while the credential is unconfigured. Must not log values. */
  readonly onUnconfigured: (request: FastifyRequest) => void
}

/**
 * Registers the internal-service guard as an `onRequest` hook of the calling (encapsulated) Fastify
 * plugin, so it applies to that plugin's routes only. In order:
 *
 * 1. the raw TCP peer must be loopback and no forwarding header may be present;
 * 2. the service credential must be configured, otherwise `503 {"error":"unavailable"}`;
 * 3. exactly one `Authorization: Bearer <token>` must match it (SHA-256 + `timingSafeEqual`).
 *
 * A failure of (1) or (3) is answered exactly like an unknown route (`404` through Fastify's
 * not-found handler): the prefix is never advertised and the two are indistinguishable.
 */
export const registerInternalServiceGuard = (
  fastify: FastifyInstance,
  options: InternalServiceGuardOptions
): void => {
  const { configuredTokenSha256, onUnconfigured } = options
  fastify.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    if (
      !admitsInternalGatewayRequest({
        remoteAddress: request.raw.socket.remoteAddress,
        headers: request.headers,
        rawHeaders: request.raw.rawHeaders,
      })
    ) {
      return reply.callNotFound()
    }
    const credential = checkServiceCredential({
      configuredSha256: configuredTokenSha256,
      headers: request.headers,
      rawHeaders: request.raw.rawHeaders,
    })
    if (credential === 'unconfigured') {
      onUnconfigured(request)
      return reply.status(503).header('cache-control', 'no-store').send({ error: 'unavailable' })
    }
    if (credential !== 'admit') return reply.callNotFound()
  })
}
