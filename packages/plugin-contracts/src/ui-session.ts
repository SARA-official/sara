import { createHash, timingSafeEqual } from 'node:crypto'
import { z } from 'zod'
import {
  MAX_UI_SESSION_LIFETIME_SECONDS,
  MAX_UI_SESSION_TTL_SECONDS,
  NormalizedUiRouteSchema,
  PermissionKeySchema,
  PluginErrorCodeSchema,
  Sha256Schema,
  TimestampSchema,
  UuidSchema,
} from './common'

const OriginSchema = z
  .string()
  .url()
  .refine((value) => {
    const url = new URL(value)
    return (
      url.protocol === 'https:' &&
      url.origin === value &&
      url.username === '' &&
      url.password === ''
    )
  }, 'PLUGIN_UI_ORIGIN_MISMATCH')

const TokenlessAssetUrlSchema = z
  .string()
  .url()
  .superRefine((value, ctx) => {
    const url = new URL(value)
    if (url.protocol !== 'https:' || url.username !== '' || url.password !== '') {
      ctx.addIssue({ code: 'custom', message: 'PLUGIN_UI_ORIGIN_MISMATCH' })
    }
    // A credential can only ride in the query, the fragment, a `key=value`/`;param` spelling, or a
    // whole path segment named like one. A file name that merely contains such a word (the
    // dev-control entrypoint is `ui/sessions.mjs`) is content-addressed code, not a credential.
    if (
      url.search ||
      url.hash ||
      /[=;]|(?:^|\/)(?:token|session|nonce|auth|jwt)(?:\/|$)/i.test(url.pathname)
    ) {
      ctx.addIssue({ code: 'custom', message: 'PLUGIN_UI_URL_TOKEN_FORBIDDEN' })
    }
    if (!/^\/sha256\/[a-f0-9]{64}\//.test(url.pathname)) {
      ctx.addIssue({ code: 'custom', message: 'PLUGIN_UI_URL_TOKEN_FORBIDDEN' })
    }
  })

export const UiSessionSchema = z
  .object({
    session_id: UuidSchema,
    issuer: z.literal('sara-core'),
    issuer_instance_id: UuidSchema,
    actor_id: UuidSchema,
    tenant_id: UuidSchema,
    installation_id: UuidSchema,
    surface_key: z
      .string()
      .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/)
      .max(80),
    surface_route: NormalizedUiRouteSchema,
    gateway_origin: OriginSchema,
    product_origin: OriginSchema,
    asset_url: TokenlessAssetUrlSchema,
    bootstrap_nonce_sha256: Sha256Schema,
    browser_session_id: UuidSchema,
    immutable_release_id: UuidSchema,
    release_epoch: z.number().int().nonnegative(),
    permission_epoch: z.number().int().nonnegative(),
    granted_scopes: z.array(PermissionKeySchema),
    issued_at: TimestampSchema,
    expires_at: TimestampSchema,
    max_expires_at: TimestampSchema,
    ttl_seconds: z.number().int().min(1).max(MAX_UI_SESSION_TTL_SECONDS),
    revoked_at: TimestampSchema.nullable(),
    revocation_reason: z.string().min(1).max(500).nullable(),
  })
  .strict()
  .superRefine((session, ctx) => {
    const issuedAt = Date.parse(session.issued_at)
    const expiresAt = Date.parse(session.expires_at)
    const maxExpiresAt = Date.parse(session.max_expires_at)
    if (session.gateway_origin === session.product_origin) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_UI_ORIGIN_MISMATCH',
        path: ['gateway_origin'],
      })
    }
    if (new URL(session.asset_url).origin !== session.gateway_origin) {
      ctx.addIssue({ code: 'custom', message: 'PLUGIN_UI_ORIGIN_MISMATCH', path: ['asset_url'] })
    }
    if (
      expiresAt - issuedAt > session.ttl_seconds * 1000 ||
      issuedAt >= expiresAt ||
      expiresAt > maxExpiresAt
    ) {
      ctx.addIssue({ code: 'custom', message: 'PLUGIN_UI_SESSION_INVALID', path: ['expires_at'] })
    }
    if (maxExpiresAt - issuedAt > MAX_UI_SESSION_LIFETIME_SECONDS * 1000) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_UI_SESSION_INVALID',
        path: ['max_expires_at'],
      })
    }
    if ((session.revoked_at === null) !== (session.revocation_reason === null)) {
      ctx.addIssue({ code: 'custom', message: 'PLUGIN_UI_SESSION_INVALID', path: ['revoked_at'] })
    }
  })
export type UiSession = z.infer<typeof UiSessionSchema>

export const UiHandshakeSchema = z
  .object({
    message_type: z.literal('SARA_PLUGIN_UI_READY'),
    session_id: UuidSchema,
    nonce: z.string().min(32).max(300),
  })
  .strict()
export type UiHandshake = z.infer<typeof UiHandshakeSchema>

export const UiIframePolicySchema = z
  .object({
    sandbox_tokens: z.array(z.enum(['allow-scripts', 'allow-forms', 'allow-downloads'])),
    referrer_policy: z.literal('no-referrer'),
  })
  .strict()
  .superRefine((policy, ctx) => {
    if (
      !policy.sandbox_tokens.includes('allow-scripts') ||
      new Set(policy.sandbox_tokens).size !== policy.sandbox_tokens.length
    ) {
      ctx.addIssue({
        code: 'custom',
        message: 'PLUGIN_UI_SANDBOX_INVALID',
        path: ['sandbox_tokens'],
      })
    }
  })

const UiRequestSchema = z
  .object({
    message_type: z.literal('ui_request'),
    session_id: UuidSchema,
    request_id: UuidSchema,
    method: z.string().min(1).max(160),
    params: z.record(z.string(), z.unknown()),
  })
  .strict()
const UiResponseSchema = z.discriminatedUnion('ok', [
  z
    .object({
      message_type: z.literal('ui_response'),
      session_id: UuidSchema,
      request_id: UuidSchema,
      ok: z.literal(true),
      result: z.unknown(),
    })
    .strict(),
  z
    .object({
      message_type: z.literal('ui_response'),
      session_id: UuidSchema,
      request_id: UuidSchema,
      ok: z.literal(false),
      error: z.object({ code: PluginErrorCodeSchema, message: z.string().max(1000) }).strict(),
    })
    .strict(),
])
const UiEventSchema = z
  .object({
    message_type: z.literal('ui_event'),
    session_id: UuidSchema,
    event: z.string().min(1).max(200),
    data: z.unknown(),
  })
  .strict()
export const UiSessionMessageSchema = z.union([
  UiHandshakeSchema,
  UiRequestSchema,
  UiResponseSchema,
  UiEventSchema,
])
export type UiSessionMessage = z.infer<typeof UiSessionMessageSchema>

export interface TrustedMessageEventContext {
  readonly origin: string
  readonly source: object | null
  readonly expectedSource: object
}

export interface UiSessionBindingContext {
  readonly actorId: string
  readonly tenantId: string
  readonly installationId: string
  readonly surfaceKey: string
  readonly browserSessionId: string
  readonly immutableReleaseId: string
  readonly releaseEpoch: number
  readonly permissionEpoch: number
}

export interface UiNonceConsumer {
  consume(sessionId: string, nonceSha256: string): 'consumed' | 'invalid' | 'replay'
}

export const sha256UiBootstrapNonce = (nonce: string): string =>
  createHash('sha256').update(nonce, 'utf8').digest('hex')

const sha256HashesEqual = (left: string, right: string): boolean => {
  const leftBytes = Buffer.from(left, 'hex')
  const rightBytes = Buffer.from(right, 'hex')
  return leftBytes.length === rightBytes.length && timingSafeEqual(leftBytes, rightBytes)
}

export class MemoryUiNonceConsumer implements UiNonceConsumer {
  readonly #nonceSha256BySession: Map<string, string>
  readonly #consumed = new Set<string>()

  constructor(nonceSha256BySession: ReadonlyMap<string, string>) {
    this.#nonceSha256BySession = new Map(nonceSha256BySession)
  }

  consume(sessionId: string, nonceSha256: string): 'consumed' | 'invalid' | 'replay' {
    const expected = this.#nonceSha256BySession.get(sessionId)
    if (expected === undefined || !sha256HashesEqual(expected, nonceSha256)) return 'invalid'
    if (this.#consumed.has(sessionId)) return 'replay'
    this.#consumed.add(sessionId)
    return 'consumed'
  }
}

export type UiHandshakeValidationResult =
  | { ok: true; session: UiSession; message: UiHandshake }
  | { ok: false; code: z.infer<typeof PluginErrorCodeSchema> }

export const validateUiHandshake = (
  message: unknown,
  sessionValue: unknown,
  event: TrustedMessageEventContext,
  binding: UiSessionBindingContext,
  nonces: UiNonceConsumer,
  now = Date.now()
): UiHandshakeValidationResult => {
  const parsedMessage = UiHandshakeSchema.safeParse(message)
  const parsedSession = UiSessionSchema.safeParse(sessionValue)
  if (!parsedMessage.success || !parsedSession.success)
    return { ok: false, code: 'PLUGIN_UI_SESSION_INVALID' }
  const session = parsedSession.data
  if (parsedMessage.data.session_id !== session.session_id)
    return { ok: false, code: 'PLUGIN_UI_SESSION_INVALID' }
  if (event.origin !== session.gateway_origin)
    return { ok: false, code: 'PLUGIN_UI_ORIGIN_MISMATCH' }
  if (event.source === null || event.source !== event.expectedSource)
    return { ok: false, code: 'PLUGIN_UI_SOURCE_MISMATCH' }
  if (session.revoked_at !== null) return { ok: false, code: 'PLUGIN_UI_SESSION_REVOKED' }
  if (
    now < Date.parse(session.issued_at) ||
    now >= Date.parse(session.expires_at) ||
    now >= Date.parse(session.max_expires_at)
  ) {
    return { ok: false, code: 'PLUGIN_UI_SESSION_EXPIRED' }
  }
  const bindingMatches =
    binding.actorId === session.actor_id &&
    binding.tenantId === session.tenant_id &&
    binding.installationId === session.installation_id &&
    binding.surfaceKey === session.surface_key &&
    binding.browserSessionId === session.browser_session_id &&
    binding.immutableReleaseId === session.immutable_release_id &&
    binding.releaseEpoch === session.release_epoch &&
    binding.permissionEpoch === session.permission_epoch
  if (!bindingMatches) return { ok: false, code: 'PLUGIN_UI_SESSION_BINDING_MISMATCH' }
  const suppliedNonceSha256 = sha256UiBootstrapNonce(parsedMessage.data.nonce)
  if (!sha256HashesEqual(suppliedNonceSha256, session.bootstrap_nonce_sha256)) {
    return { ok: false, code: 'PLUGIN_UI_NONCE_INVALID' }
  }
  const consumed = nonces.consume(session.session_id, suppliedNonceSha256)
  if (consumed === 'invalid') return { ok: false, code: 'PLUGIN_UI_NONCE_INVALID' }
  if (consumed === 'replay') return { ok: false, code: 'PLUGIN_UI_NONCE_REPLAY' }
  return { ok: true, session, message: parsedMessage.data }
}
