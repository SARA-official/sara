import { createHash, createHmac, timingSafeEqual } from 'node:crypto'
import type { FastifyRequest } from 'fastify'

export class ContactMergeError extends Error {
  constructor(
    readonly code:
      | 'unauthorized'
      | 'forbidden'
      | 'invalid_request'
      | 'not_found'
      | 'conflict'
      | 'stale_preview'
      | 'unresolved_conflict'
      | 'request_conflict'
      | 'unavailable'
      | 'in_trash'
  ) {
    super(code)
  }
}

export function mergeActor(request: FastifyRequest, write = false) {
  return mergePrincipalActor({
    tenantId: request.tenantId,
    principalId: request.user?.id,
    tenantRole: request.tenantRole ?? request.user?.tenant_role,
  }, write)
}

/** Server-resolved identity; the same read/write role policy for HTTP and chat callers. */
export function mergePrincipalActor(principal: {
  tenantId?: string | null
  principalId?: string | null
  tenantRole?: string | null
}, write = false) {
  const tenantId = principal.tenantId
  const userId = principal.principalId
  if (!tenantId || !userId) throw new ContactMergeError('unauthorized')
  const role = principal.tenantRole
  if (
    write
      ? role !== 'admin' && role !== 'user'
      : role !== 'admin' && role !== 'user' && role !== 'viewer'
  ) {
    throw new ContactMergeError('forbidden')
  }
  return { tenantId, userId }
}

export function digest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function secret(): Buffer {
  const material = process.env.CONTACTS_MERGE_SECRET ?? process.env.JWT_SECRET ?? process.env.SUPABASE_JWT_SECRET
  if (!material || material.length < 32) throw new ContactMergeError('unavailable')
  return Buffer.from(material)
}

export interface PreviewClaim {
  v: 1
  tenantId: string
  userId: string
  targetId: string
  sourceIds: string[]
  versions: Record<string, number>
  digest: string
  expiresAt: number
}

export function signPreview(claim: PreviewClaim): string {
  const body = Buffer.from(JSON.stringify(claim)).toString('base64url')
  return `${body}.${createHmac('sha256', secret()).update(body).digest('base64url')}`
}

export function verifyPreview(token: string, tenantId: string, userId: string): PreviewClaim {
  const [body, signature, extra] = token.split('.')
  if (!body || !signature || extra || token.length > 4096)
    throw new ContactMergeError('stale_preview')
  const expected = createHmac('sha256', secret()).update(body).digest()
  const supplied = Buffer.from(signature, 'base64url')
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    throw new ContactMergeError('stale_preview')
  }
  let claim: PreviewClaim
  try {
    claim = JSON.parse(Buffer.from(body, 'base64url').toString('utf8')) as PreviewClaim
  } catch {
    throw new ContactMergeError('stale_preview')
  }
  if (
    claim.v !== 1 ||
    claim.tenantId !== tenantId ||
    claim.userId !== userId ||
    !Number.isFinite(claim.expiresAt) ||
    claim.expiresAt <= Date.now() ||
    !Array.isArray(claim.sourceIds) ||
    claim.sourceIds.length < 1 ||
    claim.sourceIds.length > 19
  ) {
    throw new ContactMergeError('stale_preview')
  }
  return claim
}

export function orderedGroup(targetId: string, sourceIds: readonly string[]): string[] {
  const ids = [...new Set([targetId, ...sourceIds])].sort()
  if (
    ids.length < 2 ||
    ids.length > 20 ||
    sourceIds.includes(targetId) ||
    ids.length !== sourceIds.length + 1
  ) {
    throw new ContactMergeError('invalid_request')
  }
  return ids
}
