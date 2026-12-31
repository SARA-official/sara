import type { FastifyInstance, FastifyRequest } from 'fastify'
import { DatabaseError } from 'pg'
import { z } from 'zod'
import { currentKnowledgeRead, knowledgeClockMs, logKnowledgeDelivery, withKnowledgeRead } from '../observability/logolytics'
import { knowledgeDeliveryHeaders } from '../services/atomic-units/KnowledgeDelivery'
import { getDatabase } from '../config/database'
import { AuthError, verifyToken, type AuthUser } from '../middleware/auth'
import { guestSessionRefusal } from '../services/GuestAccessService'
import { TenantAccessError, tenantAccessService } from '../services/TenantAccessService'
import { admitsInternalGatewayRequest, checkServiceCredential } from '../plugins/internal-service/guard'
import { readServiceTokenSha256 } from '../plugins/internal-service/service-token'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { KnowledgeDoorError, KnowledgeDoorService } from '../services/atomic-units/KnowledgeDoorService'
import { externalTurn, plannerQuestionTurn, reclassifyExternalTurnSenders } from '../services/chat/ExternalTurnEntryService'
import { externalPassRequest, externalPassCommit, externalPassPending } from '../services/chat/ExternalJudgmentService'
import { externalBlock } from '../services/chat/ExternalBlockService'

const ownerSearchCategory = z.object({ category: z.literal('owner') })
const plannerQuestionMode = z.object({ mode: z.literal('planner_question') })
const reclassifySenderMode = z.object({ mode: z.literal('reclassify_sender') })
const ownerSearchInput = ownerSearchCategory.extend({
  schema: z.literal('sara.knowledge-door.search.v1'),
  question: z.string().trim().min(1),
  cursor: z.string().min(1).optional(),
  access_token: z.string().min(1).optional(),
}).strict()

async function searchOwnerKnowledge(db: ReturnType<typeof getDatabase>, tenantId: string, input: unknown) {
  const parsed = ownerSearchInput.safeParse(input)
  if (!parsed.success) throw new KnowledgeDoorError('SCHEMA_INVALID')
  const { access_token: accessToken, question, cursor } = parsed.data
  if (!accessToken) throw new KnowledgeDoorError('OWNER_DELEGATE_REQUIRED', 401)

  const owner = z.string().uuid().toLowerCase().safeParse(process.env.SARA_TURN_ENTRY_OWNER_USER_ID)
  if (!owner.success) throw new KnowledgeDoorError('KNOWLEDGE_DOOR_OWNER_UNAVAILABLE', 503)

  const user = await verifyToken(accessToken).catch((error: unknown) => {
    if (!(error instanceof AuthError)) throw error
    throw new KnowledgeDoorError(error.code.toUpperCase(), error.statusCode)
  })
  const session = z.string().uuid().safeParse(user.session_id)
  if (!session.success) throw new KnowledgeDoorError('INVALID_SESSION', 401)
  // A guest who works with the owner's data asks for him, under his own account.
  const asGuest = user.id.toLowerCase() !== owner.data && await isGuestOf(user, tenantId, owner.data)
  if (!asGuest && user.id.toLowerCase() !== owner.data) throw new KnowledgeDoorError('OWNER_DELEGATE_USER_MISMATCH', 403)

  const scope = { tenantId, userId: owner.data }
  const membership = await runWithDatabaseTenantContext(scope, () => db.selectFrom('user_roles')
    .select('role').where('tenant_id', '=', tenantId).where('user_id', '=', owner.data)
    .where('role', 'in', ['admin', 'user']).orderBy('role').executeTakeFirst())
  if (!membership) throw new KnowledgeDoorError('OWNER_DELEGATE_MEMBERSHIP_UNAVAILABLE', 403)

  return runWithDatabaseTenantContext({ ...scope, tenantRole: membership.role }, async () => {
    const registration = asGuest || await db.selectFrom('chat_delegate_session').select('session_id')
      .where('session_id', '=', session.data).where('tenant_id', '=', tenantId)
      .where('user_id', '=', owner.data).executeTakeFirst()
    if (!registration) throw new KnowledgeDoorError('OWNER_DELEGATE_SESSION_UNREGISTERED', 403)
    return new KnowledgeDoorService(db).searchOwner({ question, cursor })
  })
}

async function isGuestOf(user: AuthUser, tenantId: string, ownerId: string): Promise<boolean> {
  const { guest } = await runWithDatabaseTenantContext({ tenantId, userId: user.id },
    () => tenantAccessService.resolveTenantContext({ userId: user.id, requestedTenantId: tenantId }))
    .catch((error: unknown) => { if (error instanceof TenantAccessError) return { guest: undefined }; throw error })
  return guest !== undefined && guest.sees === 'main_user' && guest.mainUserId.toLowerCase() === ownerId
    && guestSessionRefusal(guest, user.signed_in, Date.now()) === null
}

function operationFailure(error: unknown) {
  if (error instanceof DatabaseError) {
    return {
      errorClass: 'DatabaseError',
      code: error.code,
      constraint: error.constraint,
      message: 'Database operation failed',
    }
  }
  if (error instanceof KnowledgeDoorError) {
    return { errorClass: 'KnowledgeDoorError', code: error.code, message: error.code.slice(0, 200) }
  }
  // Arbitrary error messages can embed request values, so do not log them.
  const className = error instanceof Error ? Object.getPrototypeOf(error)?.constructor?.name : undefined
  const errorClass = typeof className === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,99}$/.test(className)
    ? className : error instanceof Error ? 'Error' : 'NonError'
  // Frames only (paths and lines): the message line of a stack can embed request values.
  const frames = error instanceof Error
    ? (error.stack ?? '').split('\n').filter(line => /^\s+at /.test(line)).slice(0, 8).join('\n') : undefined
  return { errorClass, message: 'Knowledge door operation failed', ...(frames ? { frames } : {}) }
}

/** Service-only entrance: guard first, then derive the tenant from the configured actor. */
export async function knowledgeDoorInternalRoutes(fastify: FastifyInstance): Promise<void> {
  let batchDoor: KnowledgeDoorService | undefined
  const responseStarts = new WeakMap<FastifyRequest, number>()
  // A PM2 stop can precede both socket close and Fastify onClose. Keep only
  // the timing and identity, including distinct attempts with absent headers.
  const pending = new Map<Parameters<typeof logKnowledgeDelivery>[0], number>()
  const interrupted = () => {
    for (const [identity, started] of pending) {
      logKnowledgeDelivery(identity, 'end', 'failed', 'process_exit', started)
    }
    pending.clear()
  }
  const onSignal = (signal: NodeJS.Signals) => {
    // Defer to an existing shutdown handler if one owns this signal.
    // Our once-listener is already detached, so re-raising preserves the
    // default termination signal when there is no other handler.
    if (process.listenerCount(signal)) return
    interrupted()
    process.kill(process.pid, signal)
  }
  fastify.addHook('onListen', async () => {
    process.once('exit', interrupted)
    process.prependOnceListener('SIGINT', onSignal)
    process.prependOnceListener('SIGTERM', onSignal)
  })
  fastify.addHook('onClose', async () => {
    process.off('exit', interrupted)
    process.off('SIGINT', onSignal)
    process.off('SIGTERM', onSignal)
  })
  fastify.addHook('onSend', (request, _reply, payload, done) => {
    responseStarts.set(request, knowledgeClockMs())
    done(null, payload)
  })
  fastify.addHook('onRequest', (request, reply, done) => {
    reply.header('cache-control', 'no-store')
    const headers = request.headers
    const id = headers[knowledgeDeliveryHeaders.readId]
    const recipient = headers[knowledgeDeliveryHeaders.recipientId]
    const ordinal = (value: unknown) => typeof value === 'string' && /^\d+$/.test(value) &&
      Number.isSafeInteger(Number(value)) ? Number(value) : null
    const identity = {
      readId: typeof id === 'string' && z.string().uuid().safeParse(id).success ? id : null,
      attempt: ordinal(headers[knowledgeDeliveryHeaders.attempt]),
      page: ordinal(headers[knowledgeDeliveryHeaders.page]),
      recipientId: typeof recipient === 'string' && (/^[a-f0-9]{64}$/.test(recipient) ||
        z.string().uuid().safeParse(recipient).success) ? recipient : null,
    }
    const started = knowledgeClockMs()
    logKnowledgeDelivery(identity, 'start', 'pending', 'ingress', undefined,
      { propagated: Number(Object.values(identity).every(value => value !== null)) })
    pending.set(identity, started)
    const finish = (aborted: boolean) => {
      if (!pending.delete(identity)) return
      const status = reply.raw.statusCode
      const responseStarted = responseStarts.get(request)
      if (responseStarted !== undefined) logKnowledgeDelivery(identity, 'response', 'pending',
        aborted ? 'aborted' : 'flushed', responseStarted)
      logKnowledgeDelivery(identity, 'end', aborted || status >= 400 ? 'failed' : 'sent',
        aborted ? 'aborted' : 'http_' + status, started, aborted ? {} : { status })
    }
    request.raw.once('aborted', () => finish(true))
    reply.raw.once('close', () => finish(!reply.raw.writableFinished))
    reply.raw.once('error', () => finish(true))
    reply.raw.once('finish', () => finish(false))
    withKnowledgeRead(identity, done)
  })
  const token = process.env.SARA_KNOWLEDGE_DOOR_TOKEN
  const configuredTokenSha256 = token?.length === 43 ? readServiceTokenSha256(token) : null
  const plannerTokenSha256 = readServiceTokenSha256(process.env.SARA_PLANNER_QUESTION_TOKEN)
  const plannerRequests = new WeakSet<FastifyRequest>()

  for (const name of ['propose', 'supersede', 'retract', 'object', 'search', 'turn',
    'pass-request', 'pass-commit', 'pass-pending', 'block'] as const) {
    fastify.post(`/internal/knowledge/v1/${name}`, {
      bodyLimit: name === 'turn' ? 1_048_576 : 65_536,
      schema: { hide: true },
      errorHandler: name === 'search' || name === 'turn' || name === 'retract' || name === 'block' ? (error, request, reply) => {
        if (name === 'turn' && !plannerRequests.has(request)) return reply.send(error)
        // Parser errors can include the rejected JSON. Never log or echo their message.
        const status = error.statusCode ?? 500
        const code = error.code ?? (status < 500 ? 'SCHEMA_INVALID' : 'KNOWLEDGE_DOOR_FAILED')
        request.log.error({ route: name, ...operationFailure(error), code }, 'Knowledge door operation failed')
        reply.status(status).send({ error: code })
      } : undefined,
      onRequest: async (request, reply) => {
        const peer = { remoteAddress: request.raw.socket.remoteAddress, headers: request.headers,
          rawHeaders: request.raw.rawHeaders }
        if (!admitsInternalGatewayRequest(peer)) return reply.callNotFound()
        const service = checkServiceCredential({ ...peer, configuredSha256: configuredTokenSha256 })
        if (service === 'admit') return
        if (name === 'turn' && checkServiceCredential({ ...peer, configuredSha256: plannerTokenSha256 }) === 'admit') {
          plannerRequests.add(request)
          return
        }
        if (service === 'unconfigured') return reply.status(503).send({ error: 'unavailable' })
        return reply.callNotFound()
      },
    }, async (request, reply) => {
      if (name === 'turn') {
        const plannerMode = plannerQuestionMode.safeParse(request.body).success
        const planner = plannerRequests.has(request)
        if (planner !== plannerMode) return reply.callNotFound()
        if (planner) {
          try {
            return reply.send(await plannerQuestionTurn(getDatabase(), request.body))
          } catch (error) {
            request.log.error({ route: name, ...operationFailure(error) }, 'Planner question ingress failed')
            if (error instanceof KnowledgeDoorError) return reply.status(error.statusCode).send({ error: error.code })
            return reply.status(500).send({ error: 'KNOWLEDGE_DOOR_FAILED' })
          }
        }
      }
      const read = currentKnowledgeRead()
      const authorizationStarted = knowledgeClockMs()
      const actor = z.string().uuid().safeParse(process.env.SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID)
      if (!actor.success) return reply.status(503).send({ error: 'KNOWLEDGE_DOOR_ACTOR_UNAVAILABLE' })
      const db = getDatabase()
      let memberships: Array<{ tenant_id: string; role: string }>
      try {
        memberships = await runWithDatabaseTenantContext({ userId: actor.data }, () => db.selectFrom('user_roles')
          .select(['tenant_id', 'role']).where('user_id', '=', actor.data).where('role', 'in', ['admin', 'user']).execute())
      } catch {
        if (read) logKnowledgeDelivery(read, 'authorization', 'pending', 'membership_failed', authorizationStarted)
        return reply.status(503).send({ error: 'KNOWLEDGE_DOOR_ACTOR_UNAVAILABLE' })
      }
      if (read) logKnowledgeDelivery(read, 'authorization', 'pending',
        memberships.length === 1 ? 'membership_resolved' : 'membership_unavailable', authorizationStarted)
      if (memberships.length !== 1) return reply.status(503).send({ error: 'KNOWLEDGE_DOOR_ACTOR_UNAVAILABLE' })
      const membership = memberships[0]!
      try {
        const actorContext = { tenantId: membership.tenant_id, actorUserId: actor.data, actorRole: membership.role }
        const result = await runWithDatabaseTenantContext({ tenantId: membership.tenant_id, userId: actor.data,
          tenantRole: membership.role }, async () => {
          switch (name) {
            case 'turn': return reclassifySenderMode.safeParse(request.body).success
              ? reclassifyExternalTurnSenders(db, actorContext, request.body)
              : externalTurn(db, actorContext, request.body)
            case 'pass-request': return externalPassRequest(db, actorContext, request.body)
            case 'pass-commit': return externalPassCommit(db, actorContext, request.body)
            case 'pass-pending': return externalPassPending(db, actorContext, request.body)
            case 'search': {
              if (ownerSearchCategory.safeParse(request.body).success) {
                return searchOwnerKnowledge(db, membership.tenant_id, request.body)
              }
              if (z.object({ schema: z.literal('sara.knowledge-door.batch.v1') }).safeParse(request.body).success) {
                if (!read?.readId || !read.recipientId) throw new KnowledgeDoorError('KNOWLEDGE_READ_IDENTITY_REQUIRED')
                batchDoor ??= new KnowledgeDoorService(db)
                return batchDoor.searchBatch(request.body, read.readId, read.recipientId,
                  finish => reply.raw.once('finish', () => {
                    if (reply.raw.statusCode === 200) finish()
                  }))
              }
              return new KnowledgeDoorService(db).search(request.body)
            }
            case 'block': {
              const block = await externalBlock(db, actorContext, request.body)
              const budget = z.object({ budget_tokens: z.number() }).safeParse(request.body)
              request.log.info({ route: 'block', thread_id: block.thread_id,
                budget_tokens: budget.success ? budget.data.budget_tokens : undefined,
                checksum: block.checksum, parts: block.parts })
              return block
            }
            case 'propose': {
              const door = new KnowledgeDoorService(db)
              if ((request.body as { schema?: unknown } | null)?.schema !== 'sara.knowledge-door.review-rule.v1')
                return door.propose(request.body)
              const controller = new AbortController()
              const stop = () => { if (!reply.raw.writableFinished) controller.abort() }
              reply.raw.once('close', stop)
              if (reply.raw.destroyed) stop()
              try { return await door.propose(request.body, controller.signal) }
              finally { reply.raw.off('close', stop) }
            }
            default: return new KnowledgeDoorService(db)[name](request.body)
          }
        })
        if (read) logKnowledgeDelivery(read, 'result', 'ready', 'result_built', undefined,
          'revision' in result && typeof result.revision === 'string' && /^[a-f0-9]{64}$/.test(result.revision)
            ? { revisionId: result.revision } : {})
        return reply.status('status' in result && result.status === 'rejected' ? 422 : 200).send(result)
      } catch (error) {
        request.log.error({ route: name, ...operationFailure(error) }, 'Knowledge door operation failed')
        if (error instanceof KnowledgeDoorError) return reply.status(error.statusCode).send({ error: error.code })
        return reply.status(500).send({ error: 'KNOWLEDGE_DOOR_FAILED' })
      }
    })
  }
}
