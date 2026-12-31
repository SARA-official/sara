import { createHash, timingSafeEqual } from 'node:crypto'
import type { FastifyReply, FastifyRequest } from 'fastify'

import { env } from '../config/env'

/**
 * Deployment-internal service-role authentication.
 *
 * `apps/core/src/routes/assets.ts` and `apps/core/src/routes/outbound-send.ts` carried
 * byte-identical copies of this guard, both comparing the presented key with `!==`. That
 * comparison returns at the first differing byte, so its duration reveals how long a prefix
 * matched and a caller can walk the key out one byte at a time.
 *
 * Interim hardening ahead of the control-plane split (M0 Scope B): the shared deployment-wide
 * credential is retired entirely when per-host agent principals and tenant-scoped service
 * identities replace it (C-001). Until then it should at least not leak itself.
 */

function digest(value: string): Buffer {
  return createHash('sha256').update(value, 'utf8').digest()
}

/**
 * Compares over fixed-width digests, so neither the comparison nor the length of the presented
 * value tells the caller how close it got.
 */
export function serviceRoleKeyMatches(
  candidate: string | null | undefined,
  expected: string | null | undefined
): boolean {
  if (!candidate || !expected) {
    return false
  }
  return timingSafeEqual(digest(candidate), digest(expected))
}

function headerValue(value: string | string[] | undefined): string | null {
  if (!value) return null
  if (Array.isArray(value)) return value[0] || null
  return value
}

export function readPresentedServiceRoleKeys(request: FastifyRequest): {
  internalHeader: string | null
  bearer: string | null
} {
  const internalHeader = headerValue(
    request.headers['x-service-role-key'] as string | string[] | undefined
  )
  const authHeader = headerValue(request.headers.authorization as string | string[] | undefined)
  return {
    internalHeader,
    bearer: authHeader?.startsWith('Bearer ') ? authHeader.slice(7) : null,
  }
}

export async function requireServiceRoleKey(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY

  if (!serviceKey) {
    return reply.status(503).send({
      error: 'SUPABASE_SERVICE_ROLE_KEY is not configured',
    })
  }

  const { internalHeader, bearer } = readPresentedServiceRoleKeys(request)

  // Both candidates are always evaluated. Short-circuiting once the header matches would make
  // "the header was the one that matched" observable through timing.
  const headerMatches = serviceRoleKeyMatches(internalHeader, serviceKey)
  const bearerMatches = serviceRoleKeyMatches(bearer, serviceKey)

  if (!headerMatches && !bearerMatches) {
    return reply.status(401).send({
      error: 'Unauthorized - service role required',
    })
  }
}

/**
 * Whether the request itself carries the deployment service-role key, by either transport.
 *
 * A predicate, not a gate: it never replies and never rejects. Request-scoped attribution uses it
 * to decide whether a caller may speak for another actor; routes that must be service-only keep
 * `requireServiceRoleKey` as their preHandler.
 */
export function requestPresentsServiceRoleKey(request: FastifyRequest): boolean {
  const serviceKey = env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!serviceKey) {
    return false
  }
  const { internalHeader, bearer } = readPresentedServiceRoleKeys(request)
  const headerMatches = serviceRoleKeyMatches(internalHeader, serviceKey)
  const bearerMatches = serviceRoleKeyMatches(bearer, serviceKey)
  return headerMatches || bearerMatches
}
