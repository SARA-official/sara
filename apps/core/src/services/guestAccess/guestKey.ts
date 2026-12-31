import { randomBytes } from 'node:crypto'
import type { FastifyRequest } from 'fastify'
import { sql } from 'kysely'

import { getDatabase } from '../../config/database'
import { admitsInternalGatewayRequest } from '../../plugins/internal-service/guard'
import { isWellFormedServiceToken, sha256OfServiceToken } from '../../plugins/internal-service/service-token'

/**
 * The access key of a guest: one per guest, shown once, stored as a hash. It says who asks, on the
 * server and from outside alike; nothing about it assumes the same machine.
 */

/** Where a request comes from. `address` is what the proxy in front saw, for the list of sign-ins. */
export interface RequestOrigin {
  kind: 'server' | 'outside'
  address: string | null
}

export interface GuestKeyHolder {
  guestAccessId: string
  tenantId: string
  /** The account of the guest at the auth server. */
  accountUserId: string
  /** The user he acts for. */
  mainUserId: string
  /** The AI employee behind the key; null for a person. */
  agentId: string | null
  name: string
}

const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/iu

/**
 * `server` only when nothing speaks against it: the connection itself is local, no proxy has left
 * a trace, and the address asked for is a local one. A header can only make a request `outside`.
 */
export function requestOrigin(request: FastifyRequest): RequestOrigin {
  const local = admitsInternalGatewayRequest({
    remoteAddress: request.raw.socket.remoteAddress, headers: request.headers, rawHeaders: request.raw.rawHeaders,
  }) && LOCAL_HOST.test(request.headers.host ?? '')
  if (local) return { kind: 'server', address: null }
  // The proxy appends the address it saw; whatever the caller wrote himself stands before it.
  const forwarded = request.headers['x-forwarded-for']
  const seen = (Array.isArray(forwarded) ? forwarded.join(',') : forwarded)?.split(',').at(-1)?.trim()
  return { kind: 'outside', address: (seen || request.raw.socket.remoteAddress || '').slice(0, 64) || null }
}

export function newGuestKey(): { key: string; sha256: string } {
  const key = randomBytes(32).toString('base64url')
  return { key, sha256: sha256OfServiceToken(key).toString('hex') }
}

/** Tries of a key per minute and address. From outside as few as a password gets; on the server many programs share one. */
export const GUEST_KEY_TRIES = { server: 120, outside: 10 } as const
const TRIES_MS = 60_000
const failures = new Map<string, { count: number; until: number }>()
export const guestKeyCaller = (origin: RequestOrigin) => `guest-key:${origin.kind}:${origin.address ?? ''}`

/** Seconds until this address may try a key again, or 0. The order door counts wrong keys only: work with a right one has no limit. */
export function guestKeyWait(origin: RequestOrigin): number {
  const failed = failures.get(guestKeyCaller(origin))
  const left = failed && failed.count >= GUEST_KEY_TRIES[origin.kind] ? failed.until - Date.now() : 0
  return Math.max(0, Math.ceil(left / 1000))
}

export function countGuestKeyFailure(origin: RequestOrigin): void {
  const now = Date.now()
  for (const [caller, { until }] of failures) if (until <= now) failures.delete(caller)
  const caller = guestKeyCaller(origin)
  const failed = failures.get(caller) ?? { count: 0, until: now + TRIES_MS }
  failed.count += 1
  failures.set(caller, failed)
}

/** The key of `Authorization: Bearer <key>`; null when there is none or it cannot be one. */
export function presentedGuestKey(request: FastifyRequest): string | null {
  return /^Bearer ([A-Za-z0-9_-]+)$/u.exec(request.headers.authorization ?? '')?.[1] ?? null
}

/**
 * Which guest is this key? `null` for every refusal: unknown key, access switched off, or used from
 * outside without being allowed to. The caller answers all three alike.
 */
export async function identifyGuestKey(key: string | null, origin: RequestOrigin): Promise<GuestKeyHolder | null> {
  if (!key || !isWellFormedServiceToken(key)) return null
  const { rows: [row] } = await sql<{
    id: string; tenant_id: string; account_user_id: string; main_user_id: string; agent_id: string | null; name: string; external_login: boolean
  }>`SELECT * FROM public.guest_access_by_key_v1(${sha256OfServiceToken(key).toString('hex')})`.execute(getDatabase())
  if (!row || (origin.kind === 'outside' && !row.external_login)) return null
  return {
    guestAccessId: row.id, tenantId: row.tenant_id, accountUserId: row.account_user_id, mainUserId: row.main_user_id,
    agentId: row.agent_id, name: row.name,
  }
}
