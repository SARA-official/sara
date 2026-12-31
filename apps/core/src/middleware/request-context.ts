import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { randomUUID } from 'node:crypto'
import type { ActorType, RequestActorContext } from '../services/logging/types'
import { SYSTEM_ACTOR_ID } from '../services/logging/types'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { requestPresentsServiceRoleKey } from '../security/serviceRoleKey'
import { DatabaseConnectionScope } from '../config/database-connection-scope'
import { withLogolyticsApiCapture, type SpanEnd } from '../observability/logolytics'

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

declare module 'fastify' {
  interface FastifyRequest {
    traceId?: string
    requestCorrelationId?: string
    source?: string
    actorTypeHeader?: ActorType
    actorIdHeader?: string
    telemetrySessionId?: string
    userTraceId?: string
  }
}

function isValidUuid(value: string | undefined): boolean {
  if (!value) {
    return false
  }
  return UUID_REGEX.test(value)
}

export function resolveRequestId(value: string | string[] | undefined): string {
  const candidate = Array.isArray(value) ? value[0] : value
  const normalized = candidate?.trim()
  return isValidUuid(normalized) ? normalized! : randomUUID()
}

function parseActorType(value: string | undefined): ActorType | undefined {
  if (!value) {
    return undefined
  }
  if (value === 'user' || value === 'ai_employee' || value === 'system') {
    return value
  }
  return undefined
}

function resolveHeaderValue(header: string | string[] | undefined, fallback: string): string {
  if (!header) {
    return fallback
  }
  const value = Array.isArray(header) ? header[0] : header
  const trimmed = value?.trim()
  return trimmed || fallback
}

/** Aborts when the reader is gone before the answer was: page left, browser closed, request aborted. */
export function readerSignal(request: FastifyRequest, reply: FastifyReply): AbortSignal {
  const reader = new AbortController()
  const leave = () => {
    if (!reply.raw.writableEnded) reader.abort()
  }
  request.raw.once('aborted', leave)
  reply.raw.once('close', leave)
  if (request.raw.aborted || reply.raw.destroyed) leave()
  return reader.signal
}

function trackLogolyticsApiResponse(request: FastifyRequest, reply: FastifyReply, end: SpanEnd): void {
  const complete = () => settle(false)
  const abort = () => settle(!reply.raw.writableFinished)
  const settle = (aborted: boolean) => {
    try {
      reply.raw.removeListener('finish', complete)
      reply.raw.removeListener('close', abort)
      request.raw.removeListener('aborted', abort)
      const route = request.routeOptions?.url
      const status = reply.raw.headersSent ? reply.raw.statusCode : undefined
      end({
        'http.request.method': request.method,
        ...(route ? { 'http.route': route } : {}),
        ...(status !== undefined ? { 'http.response.status_code': status } : {}),
        ...(aborted ? { 'sara.api.aborted': true } : {}),
      }, aborted || (status !== undefined && status >= 500))
    } catch {
      end({}, aborted)
    }
  }
  try {
    reply.raw.once('finish', complete)
    reply.raw.once('close', abort)
    request.raw.once('aborted', abort)
    if (request.raw.aborted || reply.raw.destroyed) abort()
  } catch {
    settle(false)
  }
}

export function registerRequestContextHooks(server: FastifyInstance): void {
  server.addHook('onRequest', (request: FastifyRequest, reply: FastifyReply, done) => {
    const databaseScope = new DatabaseConnectionScope()
    let scopeClosed = false
    const close = () => {
      if (scopeClosed) return
      scopeClosed = true
      void databaseScope.close().catch(error => request.log.error({ err: error }, 'Database request scope cleanup failed'))
    }
    // SSE/hijacked responses can live for minutes. Release at header commit, not
    // at stream end; subsequent stream reads use the normal short checkout path.
    const writeHead = reply.raw.writeHead
    reply.raw.writeHead = function (...args: Parameters<typeof writeHead>) {
      close()
      return writeHead.apply(this, args)
    } as typeof writeHead
    reply.raw.once('finish', close)
    reply.raw.once('close', close)
    request.raw.once('aborted', close)
    databaseScope.run(() => runWithDatabaseTenantContext(
      {
        tenantId: null,
        userId: null,
        tenantRole: null,
        isPlatformAdmin: false,
      },
      () => {
        try {
          attachRequestContext(request, reply)
          withLogolyticsApiCapture(request.id, end => {
            if (end) trackLogolyticsApiResponse(request, reply, end)
            try {
              done()
            } catch (error) {
              end?.({}, true)
              done(error as Error)
            }
          })
        } catch (error) {
          done(error as Error)
        }
      }
    ), {
      trafficClass: request.routeOptions.url?.startsWith('/api/chat/') ? 'chat' : 'background',
      chatTurnId: null,
    })
  })

  // `attachRequestContext` runs in `onRequest`, before any route's auth preHandler. Auth finalizes
  // the trace header as soon as a user token is verified; this hook is a fallback for tests and
  // internal callers that populate `request.user` and resolve the actor context directly.
  server.addHook('onSend', (request: FastifyRequest, reply: FastifyReply, payload, done) => {
    if (request.traceId) {
      reply.header('x-trace-id', request.traceId)
    }
    done(null, payload)
  })
}

function attachRequestContext(request: FastifyRequest, reply: FastifyReply): void {
  const requestId = isValidUuid(request.id)
    ? request.id
    : resolveRequestId(request.headers['x-request-id'])
  request.id = requestId
  const traceHeader = resolveHeaderValue(request.headers['x-trace-id'], requestId)
  const traceId = isValidUuid(traceHeader) ? traceHeader : requestId

  request.traceId = traceId
  request.requestCorrelationId = requestId
  request.source = resolveHeaderValue(request.headers['x-source'], 'api')

  const actorTypeHeader = parseActorType(resolveHeaderValue(request.headers['x-actor-type'], ''))
  const actorIdHeader = resolveHeaderValue(request.headers['x-actor-id'], '')
  request.actorTypeHeader = actorTypeHeader
  request.actorIdHeader = isValidUuid(actorIdHeader) ? actorIdHeader : undefined

  reply.header('x-trace-id', traceId)
  reply.header('x-request-id', requestId)
}

/**
 * Who the audit trail records for this request.
 *
 * `x-actor-type` / `x-actor-id` are client-supplied, so they are an override only a deployment
 * service caller (one presenting the service-role key) may use to act on behalf of another actor.
 * A user-authenticated request is always that user: mismatching headers are ignored, never an
 * error, because audit authorship decides downstream access (e.g. whose mail an AI employee may
 * read) and must not be choosable by the member it describes.
 */
function resolveRequestActor(request: FastifyRequest): { actorType: ActorType; actorId: string } {
  const userId = request.user?.id
  if (userId) {
    const typeMismatch = request.actorTypeHeader !== undefined && request.actorTypeHeader !== 'user'
    const idMismatch = request.actorIdHeader !== undefined && request.actorIdHeader !== userId
    if (typeMismatch || idMismatch) {
      request.log?.debug(
        { trace_id: request.traceId, actor_type_header: request.actorTypeHeader },
        'Ignoring client actor override headers on a user-authenticated request'
      )
    }
    return { actorType: 'user', actorId: userId }
  }

  if (
    (request.actorTypeHeader !== undefined || request.actorIdHeader !== undefined) &&
    requestPresentsServiceRoleKey(request)
  ) {
    return {
      actorType: request.actorTypeHeader ?? 'system',
      actorId: request.actorIdHeader ?? SYSTEM_ACTOR_ID,
    }
  }

  return { actorType: 'system', actorId: SYSTEM_ACTOR_ID }
}

/**
 * Which trace id the audit trail records and propagates for this request.
 *
 * `x-trace-id` is client-supplied. `attachRequestContext` provisionally trusts it (in `onRequest`,
 * before auth has run) so unauthenticated and service-role-key traffic keep today's behaviour. But
 * audit trust checks correlate `audit_activity` rows with CoreEngine journal rows by trace_id, so a
 * client-chosen value would let a tenant member make a direct-path row look journal-backed by
 * reusing a trace id it observed elsewhere. Once a request is known to be user-authenticated, the
 * trace id is always generated here, server-side, ignoring the header; the result is cached on the
 * request (and mirrored onto `request.traceId`) so every audit write in the same request — and the
 * response header — agree on one value. A caller presenting the deployment service-role key keeps
 * the header override, matching `resolveRequestActor`'s resolver for the actor identity.
 */
export function finalizeAuthenticatedRequestTraceId(
  request: FastifyRequest,
  reply?: FastifyReply
): string {
  if (request.userTraceId) {
    if (reply) {
      reply.header('x-trace-id', request.userTraceId)
      if (reply.raw && !reply.raw.headersSent) {
        reply.raw.setHeader('x-trace-id', request.userTraceId)
      }
    }
    return request.userTraceId
  }

  const clientTraceId = resolveHeaderValue(request.headers['x-trace-id'], '')
  if (clientTraceId) {
    request.log?.debug(
      { client_trace_id: clientTraceId },
      'Ignoring client-supplied x-trace-id on a user-authenticated request; generating one server-side'
    )
  }

  const generated = randomUUID()
  request.userTraceId = generated
  request.traceId = generated
  if (reply) {
    reply.header('x-trace-id', generated)
    if (reply.raw && !reply.raw.headersSent) {
      reply.raw.setHeader('x-trace-id', generated)
    }
  }
  return generated
}

function resolveRequestTraceId(request: FastifyRequest): string {
  const userId = request.user?.id
  if (!userId) {
    return request.traceId ?? randomUUID()
  }
  return finalizeAuthenticatedRequestTraceId(request)
}

export function getRequestActorContext(
  request: FastifyRequest,
  sourceOverride?: string
): RequestActorContext {
  const traceId = resolveRequestTraceId(request)
  const { actorType, actorId } = resolveRequestActor(request)

  return {
    traceId,
    actorType,
    actorId,
    source: sourceOverride ?? request.source ?? 'api',
    tenantId: request.tenantId ?? null,
    ip: request.ip ?? null,
    userAgent: request.headers['user-agent'] ?? null,
  }
}
