import { createHmac, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'

import { OperationError } from '../utils/errors'
import type { BoardQueryValidatedPageState } from './BoardQueryCompiler'

export const BOARD_QUERY_CURSOR_TTL_MS = 5 * 60_000
export const BOARD_QUERY_CURSOR_MAX_TOKEN_LENGTH = 8_192
export const BOARD_QUERY_CURSOR_MAX_BODY_LENGTH = 6_000

const base64UrlPattern = /^[A-Za-z0-9_-]+$/
const positiveInt8Pattern = /^[1-9]\d*$/
/** `executeBoardQueryDigest`: md5 of the walked set's (object_ref_id, sort values) tuples, and its size. */
const dataDigestPattern = /^[0-9a-f]{32}:\d+$/

const cursorScalarSchema = z.discriminatedUnion('t', [
  z.strictObject({ t: z.literal('s'), v: z.string().max(4_096) }),
  z.strictObject({ t: z.literal('n'), v: z.number().finite() }),
  z.strictObject({ t: z.literal('b'), v: z.boolean() }),
  z.strictObject({ t: z.literal('d'), v: z.string().datetime() }),
  z.strictObject({ t: z.literal('z') }),
])

const validatedPageStateSchema = z.strictObject({
  version: z.literal(1),
  query_fingerprint: z.string().regex(/^[0-9a-f]{8}$/),
  sort_values: z.array(cursorScalarSchema).max(8),
  object_ref_id: z.string().uuid(),
})

export const BoardQueryCursorClaimsSchema = z
  .strictObject({
    version: z.literal(1),
    tenant_id: z.string().uuid(),
    principal_id: z.string().uuid(),
    tenant_role: z.enum(['admin', 'user', 'viewer', 'platform_admin']),
    is_platform_admin: z.boolean(),
    board_id: z.string().uuid().nullable(),
    query_fingerprint: z.string().regex(/^[0-9a-f]{8}$/),
    schema_revision: z.string().regex(/^\d+$/),
    view_id: z.string().uuid().nullable(),
    view_revision: z.string().regex(positiveInt8Pattern).nullable(),
    /**
     * Board-scoped cursors fence on `data_digest`, the rows the page sequence actually walks; the
     * tenant-wide epochs then stay null, so writes elsewhere in the tenant never stale them.
     * Boardless cursors keep the tenant epochs and carry no digest.
     */
    access_epoch: z.string().regex(positiveInt8Pattern).nullable(),
    data_epoch: z.string().regex(positiveInt8Pattern).nullable(),
    data_digest: z.string().regex(dataDigestPattern).nullable(),
    window_anchor: z.string().datetime(),
    /** The lane a group page walks, as `JSON.stringify([key])`; `null` for the ungrouped page. */
    grouping_key: z.string().min(1).max(1_024).nullable(),
    issued_at_ms: z.number().int().nonnegative(),
    expires_at_ms: z.number().int().positive(),
    page_state: validatedPageStateSchema,
  })
  .superRefine((claim, context) => {
    if (claim.expires_at_ms <= claim.issued_at_ms) {
      context.addIssue({ code: 'custom', message: 'Cursor expiry must follow issuance.' })
    }
    if (claim.expires_at_ms - claim.issued_at_ms > BOARD_QUERY_CURSOR_TTL_MS) {
      context.addIssue({
        code: 'custom',
        message: 'Cursor lifetime exceeds the configured budget.',
      })
    }
    if (claim.page_state.query_fingerprint !== claim.query_fingerprint) {
      context.addIssue({ code: 'custom', message: 'Cursor page state belongs to another query.' })
    }
    const digestFenced = claim.board_id !== null
    if (
      digestFenced !== (claim.data_digest !== null) ||
      digestFenced !== (claim.access_epoch === null) ||
      digestFenced !== (claim.data_epoch === null)
    ) {
      context.addIssue({
        code: 'custom',
        message: 'A Board cursor fences on its data digest, a boardless one on the tenant epochs.',
      })
    }
    if ((claim.view_id === null) !== (claim.view_revision === null)) {
      context.addIssue({
        code: 'custom',
        message: 'View identity and revision must be both set or both null.',
      })
    }
  })

export type BoardQueryCursorClaims = z.infer<typeof BoardQueryCursorClaimsSchema>

export interface BoardQueryCursorFence {
  readonly tenant_id: string
  readonly principal_id: string
  readonly tenant_role: BoardQueryCursorClaims['tenant_role']
  readonly is_platform_admin: boolean
  readonly board_id: string | null
  readonly query_fingerprint: string
  readonly schema_revision: string
  readonly view_id: string | null
  readonly view_revision: string | null
  readonly access_epoch: string | null
  readonly data_epoch: string | null
  readonly data_digest: string | null
  readonly window_anchor: string
  readonly grouping_key: string | null
}

export type BoardQueryCursorErrorCode = 'CURSOR_INVALID' | 'CURSOR_EXPIRED' | 'QUERY_SNAPSHOT_STALE'

export class BoardQueryCursorError extends OperationError {
  constructor(code: BoardQueryCursorErrorCode, message: string) {
    super(message, code, code === 'QUERY_SNAPSHOT_STALE' ? 409 : 400)
    this.name = 'BoardQueryCursorError'
  }
}

export class BoardQueryCursorConfigurationError extends OperationError {
  constructor(message = 'Board query cursor signing is unavailable.') {
    super(message, 'BOARD_QUERY_UNAVAILABLE', 503)
    this.name = 'BoardQueryCursorConfigurationError'
  }
}

export function assertBoardQueryCursorSecret(secret: Buffer): void {
  if (!Buffer.isBuffer(secret) || secret.length < 32) {
    throw new BoardQueryCursorConfigurationError(
      'BOARDS_CURSOR_SECRET must provide at least 32 bytes of signing material.'
    )
  }
}

function invalidCursor(): BoardQueryCursorError {
  return new BoardQueryCursorError('CURSOR_INVALID', 'The Board query cursor is invalid.')
}

/** Stable JSON with lexicographically ordered object keys at every depth. */
function canonicalise(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalise)
  if (value !== null && typeof value === 'object') {
    const object = value as Record<string, unknown>
    return Object.fromEntries(
      Object.keys(object)
        .sort()
        .map((key) => [key, canonicalise(object[key])])
    )
  }
  return value
}

function canonicalJson(value: unknown): string {
  return JSON.stringify(canonicalise(value))
}

export function boardQueryCursorSecretFromEnvironment(): Buffer {
  return Buffer.from(process.env.BOARDS_CURSOR_SECRET ?? '', 'utf8')
}

export function encodeBoardQueryCursor(claims: BoardQueryCursorClaims, secret: Buffer): string {
  assertBoardQueryCursorSecret(secret)
  const parsed = BoardQueryCursorClaimsSchema.safeParse(claims)
  if (!parsed.success) throw invalidCursor()
  const body = Buffer.from(canonicalJson(parsed.data), 'utf8').toString('base64url')
  if (body.length > BOARD_QUERY_CURSOR_MAX_BODY_LENGTH) throw invalidCursor()
  const signature = createHmac('sha256', secret).update(body).digest('base64url')
  const token = `${body}.${signature}`
  if (token.length > BOARD_QUERY_CURSOR_MAX_TOKEN_LENGTH) throw invalidCursor()
  return token
}

export function decodeBoardQueryCursor(
  token: string,
  secret: Buffer,
  nowMs = Date.now()
): BoardQueryCursorClaims {
  assertBoardQueryCursorSecret(secret)
  if (typeof token !== 'string' || token.length > BOARD_QUERY_CURSOR_MAX_TOKEN_LENGTH) {
    throw invalidCursor()
  }
  const parts = token.split('.')
  if (
    parts.length !== 2 ||
    parts.some((part) => !base64UrlPattern.test(part)) ||
    parts[0]!.length > BOARD_QUERY_CURSOR_MAX_BODY_LENGTH
  ) {
    throw invalidCursor()
  }
  const [body, signature] = parts as [string, string]
  if (
    Buffer.from(body, 'base64url').toString('base64url') !== body ||
    Buffer.from(signature, 'base64url').toString('base64url') !== signature
  ) {
    throw invalidCursor()
  }
  const expected = createHmac('sha256', secret).update(body).digest()
  const supplied = Buffer.from(signature, 'base64url')
  if (supplied.length !== expected.length || !timingSafeEqual(supplied, expected)) {
    throw invalidCursor()
  }

  let decoded: unknown
  try {
    decoded = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
  } catch {
    throw invalidCursor()
  }
  const parsed = BoardQueryCursorClaimsSchema.safeParse(decoded)
  if (!parsed.success) throw invalidCursor()
  const canonicalBody = Buffer.from(canonicalJson(parsed.data), 'utf8').toString('base64url')
  if (canonicalBody !== body) throw invalidCursor()
  if (parsed.data.issued_at_ms > nowMs + 60_000) throw invalidCursor()
  if (parsed.data.expires_at_ms <= nowMs) {
    throw new BoardQueryCursorError(
      'CURSOR_EXPIRED',
      'The Board query cursor expired; restart the query explicitly.'
    )
  }
  return parsed.data
}

const fenceKeys = [
  'tenant_id',
  'principal_id',
  'tenant_role',
  'is_platform_admin',
  'board_id',
  'query_fingerprint',
  'schema_revision',
  'view_id',
  'view_revision',
  'access_epoch',
  'data_epoch',
  'data_digest',
  'window_anchor',
  'grouping_key',
] as const satisfies readonly (keyof BoardQueryCursorFence)[]

export function assertBoardQueryCursorFence(
  claims: BoardQueryCursorClaims,
  current: BoardQueryCursorFence
): BoardQueryValidatedPageState {
  for (const key of fenceKeys) {
    if (claims[key] !== current[key]) {
      throw new BoardQueryCursorError(
        'QUERY_SNAPSHOT_STALE',
        'The Board query snapshot changed; restart the query explicitly.'
      )
    }
  }
  return claims.page_state as BoardQueryValidatedPageState
}
