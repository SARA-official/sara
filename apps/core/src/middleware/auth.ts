/**
 * Authentication Middleware
 *
 * Provides authentication decorators and hooks for Fastify:
 * - @RequiredAuth - Requires valid JWT token
 * - @OptionalAuth - Optional JWT token
 * - Extracts user from token
 * - Adds tenant_id to request context
 */

import { FastifyRequest, FastifyReply } from 'fastify'
import { GUEST_SESSION_OVER } from '@sara/contracts'
import { performance } from 'node:perf_hooks'
import {
  SupabaseJwtVerificationError,
  verifySupabaseAccessToken,
} from '../security/SupabaseJwtVerifier'
import {
  TenantAccessError,
  tenantAccessService,
  withoutAdministration,
  type TenantContext,
  type TenantMembership,
  type TenantRole,
} from '../services/TenantAccessService'
import {
  enterDatabaseTenantContext,
  getDatabaseTenantContext,
  runWithDatabaseTenantContext,
  type DatabaseTenantContext,
  type ActingGuest,
  type RequestLogin,
} from '../services/DatabaseTenantContext'
import { startConfigurationListener } from '../ai-runtime/RuntimeConfigurationRevision'
import { guestSessionRefusal, OwnStepRefusedError } from '../services/GuestAccessService'
import { SignInCheckUnavailableError, signInSessions, type SignIn } from '../services/SignInSessions'
import { assertOwnStepRoute } from './own-step-routes'
import { finalizeAuthenticatedRequestTraceId } from './request-context'

/**
 * Augmented Fastify Request with auth properties
 */
declare module 'fastify' {
  interface FastifyContextConfig {
    saraPlatformDatabaseAuthority?: boolean
  }

  interface FastifyRequest {
    user?: AuthUser
    tenantId?: string
    tenantRole?: TenantRole
    tenantMemberships?: TenantMembership[]
    isPlatformAdmin?: boolean
    /** Internal opt-in diagnostics; never sourced from headers, query or body. */
    authPhaseTimings?: { jwt_verify_ms?: number; tenant_access_ms?: number }
  }
}

/**
 * Authenticated user object
 */
export interface AuthUser {
  id: string
  email: string
  tenant_id?: string
  role?: string
  tenant_role?: TenantRole
  is_platform_admin?: boolean
  memberships?: TenantMembership[]
  metadata?: Record<string, any>
  session_id?: string
  /** How and when this session signed in, from the verified token (`amr`); unchanged by a refresh. */
  signed_in?: { method: string; at: number }
  /** An account that acts for somebody else. `id` is then the user whose data the request works with. */
  guest?: ActingGuest
}

export type AuthFailureCode =
  | 'missing_bearer_token'
  | 'invalid_token'
  | 'expired_token'
  | 'auth_configuration_error'
  | 'tenant_access_denied'
  | 'guest_session_over'
  | 'session_ended'
  | 'session_check_unavailable'
  | 'authentication_internal_error'

/**
 * Authentication error
 */
export class AuthError extends Error {
  constructor(
    message: string,
    public statusCode: number = 401,
    public code: AuthFailureCode = 'invalid_token'
  ) {
    super(message)
    this.name = 'AuthError'
  }
}

export function setProtectedResponseNoStore(reply: FastifyReply): void {
  reply.header('Cache-Control', 'private, no-store')
}

/** Tells the browser that this sign-in is over for good, so it signs out and does not try again. */
export const SESSION_ENDED_HEADER = 'x-sara-session'

/**
 * Verify the token, check that its sign-in still exists, and extract the user. Every place that
 * accepts a user token goes through here.
 */
export async function verifyToken(token: string): Promise<AuthUser> {
  try {
    const decoded = await verifySupabaseAccessToken(token)

    // App metadata is provisioned by the trusted backend path and must win over
    // stale user metadata that clients may still carry in older sessions.
    const userMetadata =
      decoded.user_metadata && typeof decoded.user_metadata === 'object'
        ? decoded.user_metadata
        : {}
    const appMetadata =
      decoded.app_metadata && typeof decoded.app_metadata === 'object' ? decoded.app_metadata : {}
    const tenantId: string | undefined =
      readTenantId(appMetadata.tenant_id) ?? readTenantId(userMetadata.tenant_id) ?? undefined
    // This is only a selection hint. The auth hooks resolve membership and role through
    // TenantAccessService before exposing an authenticated request context.

    const sessionId = typeof decoded.session_id === 'string' ? decoded.session_id : undefined
    if (sessionId && !(await signInSessions.isActive({ sessionId, userId: decoded.sub, tenantId }))) {
      throw new AuthError('Session ended', 401, 'session_ended')
    }

    return {
      id: decoded.sub,
      email: decoded.email || '',
      session_id: sessionId,
      signed_in: readSignIn(decoded.amr),
      tenant_id: tenantId,
      metadata: {
        ...userMetadata,
        ...appMetadata,
      },
    }
  } catch (error) {
    // Not a 401: the person stays signed in, only this one request is refused.
    if (error instanceof SignInCheckUnavailableError) {
      throw new AuthError('The sign-in could not be checked, please try again', 503, 'session_check_unavailable')
    }
    if (error instanceof SupabaseJwtVerificationError && error.code === 'TOKEN_EXPIRED') {
      throw new AuthError('Token expired', 401, 'expired_token')
    }
    if (error instanceof SupabaseJwtVerificationError && error.code === 'CONFIG_ERROR') {
      throw new AuthError('JWT verification is not configured', 500, 'auth_configuration_error')
    }
    if (error instanceof SupabaseJwtVerificationError) {
      throw new AuthError('Invalid token', 401, 'invalid_token')
    }
    throw error
  }
}

function logAuthFailure(
  request: FastifyRequest,
  statusCode: number,
  reason: AuthFailureCode
): void {
  const fields = {
    event: 'auth.request_denied',
    reason,
    statusCode,
    method: request.method,
    route: request.routeOptions?.url ?? 'unresolved',
  }

  if (statusCode >= 500) {
    request.log.error(fields, 'Authentication failed')
  } else {
    request.log.warn(fields, 'Authentication denied')
  }
}

/**
 * Extract tenant_id from authenticated user
 */
export function extractTenantId(user: AuthUser): string | undefined {
  return user.tenant_id || user.metadata?.tenant_id
}

function readSignIn(amr: unknown): AuthUser['signed_in'] {
  const entry = Array.isArray(amr) ? amr[0] as { method?: unknown; timestamp?: unknown } | undefined : undefined
  return typeof entry?.method === 'string' && typeof entry.timestamp === 'number'
    ? { method: entry.method, at: entry.timestamp } : undefined
}

function readTenantId(value: unknown): string | null {
  if (typeof value !== 'string') {
    return null
  }

  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

function extractRequestedTenantId(request: FastifyRequest): string | null {
  const query = request.query as Record<string, unknown> | undefined
  const body = request.body as Record<string, unknown> | undefined

  return readTenantId(query?.tenant_id) || readTenantId(body?.tenant_id) || null
}

function extractRequestedActiveTenantId(request: FastifyRequest): string | null {
  const header = request.headers['x-sara-tenant-id']
  if (Array.isArray(header)) {
    return readTenantId(header[0])
  }
  return readTenantId(header)
}

function enterAuthBootstrapDatabaseContext(user: AuthUser): void {
  enterDatabaseTenantContext({
    tenantId: extractTenantId(user) ?? null,
    userId: user.id,
    tenantRole: 'user',
    isPlatformAdmin: false,
  })
}

export function hasPlatformDatabaseAuthority(request: FastifyRequest): boolean {
  return Boolean(request.isPlatformAdmin) &&
    (request.routeOptions.config?.saraPlatformDatabaseAuthority === true || !request.tenantId)
}

type HookDone = (error?: Error) => void

/** The sign-in of a user as `verifyToken` returns him, before a guest becomes his main user. */
const signInOf = (user: AuthUser): SignIn => ({ sessionId: user.session_id, userId: user.id, tenantId: extractTenantId(user) })

/** Who signed in, for as long as this request runs; see GuestAccessService. */
function requestLogin(reply: FastifyReply, user: AuthUser): RequestLogin {
  const login: RequestLogin = { userId: user.id, guest: user.guest ?? null }
  const end = () => { login.ended = true }
  reply.raw?.once?.('finish', end)
  reply.raw?.once?.('close', end)
  return login
}

/**
 * The one place where "who acts" and "whose data" part. From here on `user.id` is the user whose
 * data the request works with, so every read, right and row rule behaves as for him, and
 * `user.guest` is who acts. Asks the database nothing: the facts came with the memberships.
 */
function admitGuest(user: AuthUser, access: TenantContext): TenantContext {
  const facts = access.guest
  if (!facts) return access
  startConfigurationListener()
  const refusal = guestSessionRefusal(facts, user.signed_in, Date.now())
  if (refusal) throw new AuthError(refusal, 401, 'guest_session_over')
  user.guest = { accessId: facts.accessId, accountId: facts.accountId, agentId: facts.agentId, name: facts.name }
  if (facts.sees === 'main_user') {
    user.id = facts.mainUserId
    user.email = facts.mainUserEmail
    // Name and preferences in the token are the guest's; nothing may write them to the main user.
    user.metadata = { tenant_id: access.tenantId }
  }
  return withoutAdministration(access)
}

/**
 * The authenticated request's database context, with the access facts the entrance just read.
 *
 * The memberships are copied because the same array also hangs on `request.user`; a handler that
 * edits its own request object must not change what a later resolution of this request is told.
 */
function authenticatedDatabaseContext(
  request: FastifyRequest,
  reply: FastifyReply,
  user: AuthUser,
  tenantContext: TenantContext
): DatabaseTenantContext {
  return {
    tenantId: tenantContext.tenantId ?? null,
    userId: user.id,
    tenantRole: tenantContext.tenantRole ?? null,
    isPlatformAdmin: hasPlatformDatabaseAuthority(request),
    login: requestLogin(reply, user),
    accessFacts: {
      isPlatformAdmin: tenantContext.isPlatformAdmin,
      memberships: tenantContext.memberships.map((membership) => ({ ...membership })),
    },
  }
}

/** The context an earlier hook of this same request laid, if it belongs to this request's subject. */
function inheritedRequestContext(request: FastifyRequest): DatabaseTenantContext | null {
  const context = getDatabaseTenantContext()
  if (!context?.accessFacts) return null
  return request.user?.id && context.userId === request.user.id ? context : null
}

/**
 * Replies a hook of this module already answered.
 *
 * `reply.sent` is `raw.writableEnded`, so it stays false while a preSerialization hook still holds
 * the payload. Gating on `reply.sent` alone therefore let a later hook and the route handler run
 * after the entrance had answered: on a route with a preSerialization hook the handler's own
 * answer overwrote the denial status (`/api/tasks` answered 400 instead of 401/403 on
 * Demo 11.12.2026). The marker is set where this module answers, never per route.
 */
const answeredHookReplies = new WeakSet<FastifyReply>()

function answerHook(reply: FastifyReply, statusCode: number, body: unknown): null {
  answeredHookReplies.add(reply)
  void reply.status(statusCode).send(body)
  return null
}

function hookAnswered(reply: FastifyReply): boolean {
  return reply.sent || answeredHookReplies.has(reply)
}

/**
 * Continue a hook. With Fastify's `done`, the rest of the request (later hooks, then the handler)
 * runs inside the context frame; that is the only way a context laid after `await` reaches it.
 * A direct `await requireAuth(request, reply)` caller keeps the best-effort `enterWith` path.
 *
 * When a resolver already answered, the hook ends without `done()`: the response is on its way,
 * the handler must not run, and calling `done()` here would let Fastify finish a request twice
 * (`ERR_HTTP_HEADERS_SENT`, an internal task on Demo 11.12.2026) or let the handler replace the denial
 * status.
 *
 * The `done` path returns `undefined` on purpose: Fastify's hook runner advances on a returned
 * thenable as well, so returning this promise next to `done()` would advance every later hook and
 * the handler a second time.
 */
function continueHook(
  work: Promise<DatabaseTenantContext | null>,
  reply: FastifyReply,
  done?: HookDone
): void | Promise<void> {
  if (!done) {
    return work.then((context) => {
      if (context) enterDatabaseTenantContext(context)
    })
  }
  void work.then(
    (context) => {
      if (hookAnswered(reply)) return
      if (context) runWithDatabaseTenantContext(context, () => done())
      else done()
    },
    (error: Error) => done(error)
  )
}

export function normalizeTenantScope(request: FastifyRequest): void {
  const authTenantId = readTenantId(request.tenantId || request.user?.tenant_id)
  const requestedTenantId = extractRequestedTenantId(request)

  if (!authTenantId) {
    return
  }

  if (!requestedTenantId || requestedTenantId === authTenantId) return

  // Preserve strict route contracts: coerce only an explicitly supplied
  // tenant_id and never inject a new property into a query or body.
  const query = request.query as Record<string, unknown> | undefined
  if (query && Object.prototype.hasOwnProperty.call(query, 'tenant_id')) {
    query.tenant_id = authTenantId
  }

  const body = request.body as Record<string, unknown> | undefined
  if (body && Object.prototype.hasOwnProperty.call(body, 'tenant_id')) {
    body.tenant_id = authTenantId
  }

  request.log.warn(
    {
      requestedTenantId,
      authTenantId,
      path: request.url,
    },
    'Ignoring mismatched tenant_id from client request'
  )
}

/**
 * Resolve required authentication and return the request's database context.
 *
 * SECURITY: Authentication is ALWAYS required, even in development mode.
 *
 * @throws nothing outward: an AuthError or TenantAccessError is answered on `reply`, `null` returned
 */
async function resolveRequiredAuthContext(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<DatabaseTenantContext | null> {
  setProtectedResponseNoStore(reply)
  try {
    const authHeader = request.headers.authorization

    if (!authHeader?.startsWith('Bearer ')) {
      throw new AuthError('Unauthorized - No token provided', 401, 'missing_bearer_token')
    }

    const token = authHeader.substring(7)
    const authTimings = request.authPhaseTimings
    const jwtStartedAt = authTimings ? performance.now() : 0
    const user = await verifyToken(token)
    if (authTimings) authTimings.jwt_verify_ms = performance.now() - jwtStartedAt
    finalizeAuthenticatedRequestTraceId(request, reply)
    enterAuthBootstrapDatabaseContext(user)
    signInSessions.watch(signInOf(user), reply.raw)

    const tenantStartedAt = authTimings ? performance.now() : 0
    const tenantContext = admitGuest(user, await tenantAccessService.resolveTenantContext({
      userId: user.id,
      requestedTenantId: extractRequestedActiveTenantId(request),
      fallbackTenantId: extractTenantId(user),
    }))
    if (authTimings) authTimings.tenant_access_ms = performance.now() - tenantStartedAt

    user.tenant_id = tenantContext.tenantId
    user.role = tenantContext.tenantRole
    user.tenant_role = tenantContext.tenantRole
    user.is_platform_admin = tenantContext.isPlatformAdmin
    user.memberships = tenantContext.memberships

    // Add user to request
    request.user = user
    request.tenantId = tenantContext.tenantId
    request.tenantRole = tenantContext.tenantRole
    request.tenantMemberships = tenantContext.memberships
    request.isPlatformAdmin = tenantContext.isPlatformAdmin
    const context = authenticatedDatabaseContext(request, reply, user, tenantContext)
    enterDatabaseTenantContext(context)
    normalizeTenantScope(request)
    await assertOwnStepRoute(request.method, request.routeOptions?.url, user)
    return context
  } catch (error: any) {
    if (error instanceof OwnStepRefusedError) {
      request.log.warn({ event: 'auth.own_step_refused', code: error.code, method: request.method,
        route: request.routeOptions?.url, tenant_id: request.tenantId, user_id: request.user?.id }, error.code)
      return answerHook(reply, error.statusCode, { error: { code: error.code, message: error.message, params: error.params } })
    }

    if (error instanceof AuthError) {
      logAuthFailure(request, error.statusCode, error.code)
      if (error.code === 'session_ended') reply.header(SESSION_ENDED_HEADER, 'ended')
      if (error.code === 'session_check_unavailable') reply.header('Retry-After', '1')
      return answerHook(reply, error.statusCode, error.code === 'guest_session_over'
        ? { error: { code: GUEST_SESSION_OVER, message: error.message } } : { error: error.message })
    }

    if (error instanceof TenantAccessError) {
      logAuthFailure(request, error.statusCode, 'tenant_access_denied')
      return answerHook(reply, error.statusCode, { error: error.message })
    }

    logAuthFailure(request, 500, 'authentication_internal_error')
    return answerHook(reply, 500, { error: 'Authentication failed' })
  }
}

/**
 * Required authentication hook (promise form, for direct `await` callers).
 */
export async function requireAuthHook(request: FastifyRequest, reply: FastifyReply): Promise<void> {
  await resolveRequiredAuthContext(request, reply)
}

/**
 * Required authentication hook. Fastify calls it with `done`, so the facts the entrance resolved
 * stay in the request's context for every later hook and the handler.
 */
export function requireAuth(
  request: FastifyRequest,
  reply: FastifyReply,
  done?: HookDone
): void | Promise<void> {
  return continueHook(resolveRequiredAuthContext(request, reply), reply, done)
}

/**
 * Optional authentication: resolve the context when a bearer token is present, else `null`.
 * Tries to validate the JWT but never fails the request.
 */
async function resolveOptionalAuthContext(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<DatabaseTenantContext | null> {
  try {
    const authHeader = request.headers.authorization

    if (!authHeader?.startsWith('Bearer ')) return null

    const token = authHeader.substring(7)
    const user = await verifyToken(token)
    finalizeAuthenticatedRequestTraceId(request, reply)
    enterAuthBootstrapDatabaseContext(user)
    signInSessions.watch(signInOf(user), reply.raw)

    const tenantContext = admitGuest(user, await tenantAccessService.resolveTenantContext({
      userId: user.id,
      requestedTenantId: extractRequestedActiveTenantId(request),
      fallbackTenantId: extractTenantId(user),
    }))

    user.tenant_id = tenantContext.tenantId
    user.role = tenantContext.tenantRole
    user.tenant_role = tenantContext.tenantRole
    user.is_platform_admin = tenantContext.isPlatformAdmin
    user.memberships = tenantContext.memberships

    request.user = user
    request.tenantId = tenantContext.tenantId
    request.tenantRole = tenantContext.tenantRole
    request.tenantMemberships = tenantContext.memberships
    request.isPlatformAdmin = tenantContext.isPlatformAdmin
    const context = authenticatedDatabaseContext(request, reply, user, tenantContext)
    enterDatabaseTenantContext(context)
    normalizeTenantScope(request)

    request.log.debug({
      msg: 'Optional auth succeeded',
      userId: user.id,
      tenantId: request.tenantId,
    })
    return context
  } catch {
    // Continue without auth on optional routes
    request.log.debug({
      msg: 'Optional auth failed, continuing without auth',
    })
    return null
  }
}

/**
 * Optional authentication hook (promise form, for direct `await` callers).
 */
export async function optionalAuthHook(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  await resolveOptionalAuthContext(request, reply)
}

/**
 * Optional authentication hook. Fastify calls it with `done`, so a resolved context (when a
 * bearer token is present) stays in the request for every later hook and the handler.
 */
export function optionalAuth(
  request: FastifyRequest,
  reply: FastifyReply,
  done?: HookDone
): void | Promise<void> {
  return continueHook(resolveOptionalAuthContext(request, reply), reply, done)
}

export function isPlatformAdmin(user: AuthUser | undefined): boolean {
  return Boolean(user?.is_platform_admin)
}

export function isTenantAdmin(user: AuthUser | undefined): boolean {
  return isPlatformAdmin(user) || user?.tenant_role === 'admin' || user?.role === 'admin'
}

async function resolveRoleGateContext(
  request: FastifyRequest,
  reply: FastifyReply,
  allowed: (user: AuthUser | undefined) => boolean,
  denial: { error: string }
): Promise<DatabaseTenantContext | null> {
  setProtectedResponseNoStore(reply)
  if (!request.user) {
    const context = await resolveRequiredAuthContext(request, reply)
    if (!request.user) return null
    if (!allowed(request.user)) {
      return answerHook(reply, 403, denial)
    }
    return context
  }

  const inherited = inheritedRequestContext(request)
  if (!allowed(request.user)) {
    return answerHook(reply, 403, denial)
  }
  return inherited
}

export function requirePlatformAdminHook(
  request: FastifyRequest,
  reply: FastifyReply,
  done?: HookDone
): void | Promise<void> {
  return continueHook(
    resolveRoleGateContext(request, reply, isPlatformAdmin, {
      error: 'Forbidden - Platform admin role required',
    }),
    reply,
    done
  )
}

export function requireTenantAdminHook(
  request: FastifyRequest,
  reply: FastifyReply,
  done?: HookDone
): void | Promise<void> {
  return continueHook(
    resolveRoleGateContext(request, reply, isTenantAdmin, {
      error: 'Forbidden - Tenant admin role required',
    }),
    reply,
    done
  )
}

export const requirePlatformAdmin = requirePlatformAdminHook
export const requireTenantAdmin = requireTenantAdminHook

/**
 * Denial bodies for the in-handler platform gate.
 *
 * Six route files each hand-rolled the same privilege check with a slightly different response
 * body. The bodies are kept verbatim here so consolidating the checks changes no response
 * contract; only the place the privilege decision is made moves.
 */
export const PLATFORM_GATE_UNAUTHENTICATED = { error: 'Unauthorized' } as const
export const PLATFORM_GATE_ADMIN_DENIAL = { error: 'Forbidden - platform admin required' } as const
export const PLATFORM_GATE_OPERATOR_DENIAL = {
  error: 'Forbidden - platform operator required',
} as const
export const PLATFORM_GATE_CODED_DENIAL = {
  error: { code: 'FORBIDDEN', message: 'Platform administrator permission is required.' },
} as const

export interface PlatformGateOptions {
  /** 403 body. Per call site, so the six consolidated copies keep their existing contracts. */
  denial?: unknown
  /**
   * 401 body when no authenticated user is present. Omit to answer `denial` with 403 instead —
   * the Review Center gates never had a 401 branch and must not gain one here.
   */
  unauthenticated?: unknown
}

/**
 * The single in-handler platform-privilege decision.
 *
 * Routes that gate inside the handler (rather than with the `requirePlatformAdmin` preHandler)
 * call this instead of re-deriving the check. Phase 6 of the control-plane extraction deletes
 * platform privilege from Core; having one implementation here and one preHandler above is what
 * makes that a bounded deletion rather than a hunt.
 *
 * Unlike the six copies it replaces, this applies `setProtectedResponseNoStore` on every path:
 * these are cross-tenant operator responses and none of them should be cacheable. That is the
 * one deliberate behaviour change, and it only ever adds a response header.
 */
/**
 * The same decision as `assertPlatformAdmin`, shaped as a preHandler.
 *
 * A gate that lives in the handler body is invisible to `route-auth-guard.spec`, which can only
 * see a route's `preHandler` array. A new route that simply forgets the in-body call is therefore
 * unguarded *and* undetected. Registering the gate as a preHandler makes it statically visible.
 *
 * Keeps the operator wording the recovery routes answered with, so relocating the gate changes
 * no response contract.
 */
export async function requirePlatformOperatorHook(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<FastifyReply | void> {
  const allowed = assertPlatformAdmin(request, reply, {
    denial: PLATFORM_GATE_OPERATOR_DENIAL,
    unauthenticated: PLATFORM_GATE_UNAUTHENTICATED,
  })
  if (!allowed) {
    return reply
  }
}

export const requirePlatformOperator = requirePlatformOperatorHook

export function assertPlatformAdmin(
  request: FastifyRequest,
  reply: FastifyReply,
  options: PlatformGateOptions = {}
): boolean {
  setProtectedResponseNoStore(reply)

  if (!request.user && options.unauthenticated !== undefined) {
    void reply.status(401).send(options.unauthenticated)
    return false
  }

  if (!isPlatformAdmin(request.user)) {
    void reply.status(403).send(options.denial ?? PLATFORM_GATE_ADMIN_DENIAL)
    return false
  }

  return true
}

/**
 * Check if user has specific role
 */
export function hasRole(user: AuthUser | undefined, role: string): boolean {
  if (!user) return false
  return user.role === role || user.tenant_role === role
}

/**
 * Check if user is admin
 */
export function isAdmin(user: AuthUser | undefined): boolean {
  return hasRole(user, 'admin')
}

/**
 * Require admin role
 * Throws AuthError if user is not admin
 */
export function requireAdmin(user: AuthUser | undefined): void {
  if (!isAdmin(user)) {
    throw new AuthError('Forbidden - Admin role required', 403)
  }
}

/**
 * Require admin hook
 */
export async function requireAdminHook(
  request: FastifyRequest,
  reply: FastifyReply
): Promise<void> {
  setProtectedResponseNoStore(reply)
  if (!request.user) await requireAuthHook(request, reply)
  if (hookAnswered(reply)) return

  try {
    requireAdmin(request.user)
  } catch (error: any) {
    if (error instanceof AuthError) {
      return reply.status(error.statusCode).send({
        error: error.message,
      })
    }
    throw error
  }
}
