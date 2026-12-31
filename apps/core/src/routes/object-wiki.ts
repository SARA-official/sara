import type {
  ContactWikiCollectionPage,
  ObjectWikiPageResponse,
  WikiEvidencePeekResponse,
  WikiItemActionResponse,
  WikiRevision,
} from '@sara/contracts'
import { OBJECT_WIKI_OBJECT_TYPES } from '@sara/contracts'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import { z } from 'zod'

import { requireAuth } from '../middleware/auth'
import { getAtomicUnitProductionRuntime } from '../services/atomic-units/AtomicUnitProductionRuntime'
import { ObjectWikiOverviewReader } from '../services/semantic-memory/wiki/ObjectWikiOverviewReader'
import { OBJECT_WIKI_PROJECTION_CAPABILITY_ID, OBJECT_WIKI_PROJECTION_CAPABILITY_VERSION } from '../services/semantic-memory/wiki/ObjectWikiProjectionContracts'
import { requireWorkspaceAiRuntimeManage } from '../middleware/settingsCapabilities'
import { ObjectWikiRestoreError } from '../services/semantic-memory/wiki/ObjectWikiProjectionRestore'
import { getDatabase } from '../config/database'
import { KnowledgeRetractionService } from '../services/atomic-units/KnowledgeRetractionService'
import {
  getObjectWikiProjectionService,
  getObjectWikiItemActionService,
  readObjectWikiProjection,
} from '../services/atomic-units/ObjectWikiProjectionRuntime'
import {
  ObjectWikiItemActionError,
  ObjectWikiItemActionRequestSchema,
  ObjectWikiUnitActionRequestSchema,
  WIKI_REVISION_HISTORY_LIMIT,
} from '../services/semantic-memory/wiki/ObjectWikiItemActionContracts'
import type { ObjectWikiItemActionService } from '../services/semantic-memory/wiki/ObjectWikiItemActionService'
import {
  ObjectWikiRolloutDeniedError,
  ObjectWikiSafePageUnavailableError,
  ObjectWikiSubjectNotFoundError,
  type ObjectWikiProjectionService,
} from '../services/semantic-memory/wiki/ObjectWikiProjectionService'
import { presentContactWiki } from '../services/semantic-memory/wiki/contact-presentation/ContactWikiPresentation'
import {
  ContactWikiCursorError,
  pageContactWikiCollection,
} from '../services/semantic-memory/wiki/contact-presentation/ContactWikiCollectionPager'
import {
  KyselyWikiEvidenceSourceStore,
  WikiEvidencePeekReader,
} from '../services/semantic-memory/wiki/evidence-peek/WikiEvidencePeekReader'

/**
 * GET /api/knowledge/wiki/:objectType/:objectId?language=de|en
 *
 * The page route of the LLM wiki over Atomic Units (design section A/C). Tenant-scoped through the
 * authenticated session and the route tenant scope; never a superuser path. Page states are
 * machine state from the service, never model prose: `current`, `stale` (regenerating or
 * debounced), `deterministic` (assistant rendering off, units verbatim), `disabled` (no governed
 * decision, the page says why), `unavailable`. AU4 read denial is a 403 with the rollout reason.
 * A missing safe stored page returns 425 while its canonical rewrite is queued/running, otherwise
 * an explicit 500 unavailable response; the request never waits for a complete context rebuild.
 *
 * `objectType` is every page family of the wire contract (`OBJECT_WIKI_OBJECT_TYPES`): contact,
 * initiative and — plan item AU6.company-wiki — company. The evidence peek and the presentation
 * collections below stay contact-only; a company page is the plain page an initiative gets.
 */
const paramsSchema = z
  .object({ objectType: z.enum(OBJECT_WIKI_OBJECT_TYPES), objectId: z.string().uuid() })
  .strict()
const overviewQuerySchema = z.object({
  language: z.enum(['de', 'en']).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(500),
  offset: z.coerce.number().int().min(0).default(0),
  q: z.string().optional(),
}).strict()
const querySchema = z.object({ language: z.enum(['de', 'en']).optional() }).strict()
const refreshRequestSchema = z
  .object({ action: z.literal('refresh'), language: z.enum(['de', 'en']) })
  .strict()
const itemParamsSchema = paramsSchema.extend({ itemKey: z.string().min(1).max(512) }).strict()
const itemActionParamsSchema = z.object({
  objectType: z.enum(['contact', 'initiative', 'company', 'user', 'tenant', 'chat_thread', 'email_thread']),
  objectId: z.string().uuid(),
  itemKey: z.string().min(1).max(512),
}).strict()
const revisionParamsSchema = paramsSchema.extend({ revisionId: z.string().uuid() }).strict()
const revisionQuerySchema = z.object({ item_key: z.string().min(1).max(512).optional(), cursor: z.string().min(1).max(512).optional() }).strict()
const revertRequestSchema = z
  .object({
    request_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/),
    expected: z
      .object({
        projection_id: z.string().uuid(),
        head_version: z.number().int().nonnegative(),
        unit_set_hash: z.string().regex(/^[a-f0-9]{64}$/),
        unit_head: z
          .object({
            head_key_hash: z.string().regex(/^[a-f0-9]{64}$/),
            head_version: z.number().int().positive(),
          })
          .strict(),
      })
      .strict()
      .optional(),
  })
  .strict()
const evidenceQuerySchema = z
  .object({
    projection_id: z.string().uuid(),
    source_ref: z.string().regex(/^(email_message|chat_message):[0-9a-f-]{36}$/i),
    language: z.enum(['de', 'en']).optional(),
  })
  .strict()
const collectionParamsSchema = z
  .object({
    objectType: z.literal('contact'),
    objectId: z.string().uuid(),
    collection: z.enum(['sources', 'raw_units', 'omissions']),
  })
  .strict()
const collectionQuerySchema = z
  .object({
    language: z.enum(['de', 'en']).optional(),
    cursor: z.string().min(1).max(512).optional(),
    limit: z.coerce
      .number()
      .pipe(z.union([z.literal(25), z.literal(50), z.literal(100)]))
      .default(50),
  })
  .strict()

export interface ObjectWikiRoutesOptions {
  service?: Pick<ObjectWikiProjectionService, 'read'> &
    Partial<Pick<ObjectWikiProjectionService, 'enqueueRegeneration' | 'enqueueRestore'>>
  evidence?: Pick<WikiEvidencePeekReader, 'read'>
  actions?: Pick<ObjectWikiItemActionService, 'submit' | 'listRevisions' | 'revert'>
}

export async function objectWikiRoutes(
  fastify: FastifyInstance,
  options: ObjectWikiRoutesOptions = {}
) {
  const readPage = options.service
    ? options.service.read.bind(options.service)
    : readObjectWikiProjection
  const enqueueRegeneration = (
    input: Parameters<ObjectWikiProjectionService['enqueueRegeneration']>[0],
    origin: Parameters<ObjectWikiProjectionService['enqueueRegeneration']>[1]
  ) =>
    options.service?.enqueueRegeneration
      ? options.service.enqueueRegeneration(input, origin)
      : getObjectWikiProjectionService().enqueueRegeneration(input, origin)

  fastify.get('/api/knowledge/wiki/pages', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = requireTenantId(request, reply)
    if (!tenantId || !request.user?.id) return
    const query = overviewQuerySchema.safeParse(request.query)
    if (!query.success) return reply.status(400).send(errorBody('INVALID_REQUEST', 'Wiki overview request is invalid'))
    try {
      const db = getDatabase()
      const rollout = await getAtomicUnitProductionRuntime(db).rollout.getEffectiveRollout({
        tenant_id: tenantId, capability_id: OBJECT_WIKI_PROJECTION_CAPABILITY_ID,
        capability_version: OBJECT_WIKI_PROJECTION_CAPABILITY_VERSION,
      })
      if (!rollout.enabled) return reply.status(403).send(errorBody('WIKI_ROLLOUT_DENIED', 'Wiki read is not enabled'))
      return reply.send(await new ObjectWikiOverviewReader(db).read({
        tenantId, language: query.data.language ?? requestLanguage(request),
        limit: query.data.limit, offset: query.data.offset, q: query.data.q,
      }))
    } catch (error) {
      request.log.error({ error }, 'Wiki overview read failed')
      return reply.status(500).send(errorBody('WIKI_READ_FAILED', 'The wiki overview could not be read safely'))
    }
  })

  fastify.get(
    '/api/knowledge/wiki/:objectType/:objectId',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      const userId = request.user?.id
      if (!tenantId || !userId) return

      let params: z.infer<typeof paramsSchema>
      let query: z.infer<typeof querySchema>
      try {
        params = paramsSchema.parse(request.params)
        query = querySchema.parse(request.query)
      } catch (error) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send(errorBody('INVALID_REQUEST', 'Wiki request is invalid'))
        }
        throw error
      }

      try {
        const page = await readPage({
          tenantId,
          userId,
          objectType: params.objectType,
          objectId: params.objectId,
          language: query.language ?? requestLanguage(request),
        })
        const body: ObjectWikiPageResponse = {
          status: 'ok',
          page:
            params.objectType === 'contact'
              ? { ...page, contact_presentation: presentContactWiki(page) }
              : page,
        }
        return reply.send(body)
      } catch (error) {
        if (error instanceof ObjectWikiSafePageUnavailableError) {
          return safePageUnavailable(reply, error, query.language ?? requestLanguage(request))
        }
        if (error instanceof ObjectWikiSubjectNotFoundError) {
          return reply
            .status(404)
            .send(errorBody('WIKI_SUBJECT_NOT_FOUND', `No readable subject (${error.reason})`))
        }
        if (error instanceof ObjectWikiRolloutDeniedError) {
          return reply.status(403).send({
            status: 'error',
            error: {
              code: 'WIKI_ROLLOUT_DENIED',
              message: `Atomic context reads are not enabled for this tenant (${error.state}, ${error.stage}): ${error.reason}`,
              rollout: { state: error.state, stage: error.stage, reason: error.reason },
            },
          })
        }
        request.log.error({ error }, 'Object wiki read failed')
        return reply
          .status(500)
          .send(errorBody('WIKI_READ_FAILED', 'The wiki page could not be read safely'))
      }
    }
  )

  fastify.post(
    '/api/knowledge/wiki/:objectType/:objectId',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = requireTenantId(request, reply)
      const userId = request.user?.id
      if (!tenantId || !userId) return

      let params: z.infer<typeof paramsSchema>
      let body: z.infer<typeof refreshRequestSchema>
      try {
        params = paramsSchema.parse(request.params)
        body = refreshRequestSchema.parse(request.body)
      } catch (error) {
        if (error instanceof z.ZodError) {
          return reply.status(400).send(errorBody('INVALID_REQUEST', 'Wiki refresh is invalid'))
        }
        throw error
      }

      const input = {
        tenantId,
        userId,
        objectType: params.objectType,
        objectId: params.objectId,
        language: body.language,
      } as const
      try {
        // The canonical read is the existing readability, source-admission and rollout gate. A
        // refresh never grants access to a subject this actor cannot read and never waits for the
        // writer; after this check it only inserts/coalesces the established background job.
        const page = await readPage(input)
        if (page.generation.state === 'disabled' || page.generation.state === 'unavailable') {
          return reply
            .status(403)
            .send(errorBody('WIKI_ROLLOUT_DENIED', 'Wiki regeneration is not enabled'))
        }
        const regeneration = await enqueueRegeneration(input, 'manual')
        return reply.status(202).send({
          status: 'accepted',
          previous_projection_id: page.projection?.projection_id ?? null,
          regeneration,
        })
      } catch (error) {
        if (error instanceof ObjectWikiSafePageUnavailableError) {
          return safePageUnavailable(reply, error, body.language)
        }
        if (error instanceof ObjectWikiSubjectNotFoundError) {
          return reply
            .status(404)
            .send(errorBody('WIKI_SUBJECT_NOT_FOUND', `No readable subject (${error.reason})`))
        }
        if (error instanceof ObjectWikiRolloutDeniedError) {
          return reply.status(403).send(
            errorBody(
              'WIKI_ROLLOUT_DENIED',
              `Atomic context reads are not enabled for this tenant (${error.state}, ${error.stage})`
            )
          )
        }
        request.log.error({ error }, 'Object wiki refresh failed')
        return reply
          .status(500)
          .send(errorBody('WIKI_REFRESH_FAILED', 'The wiki refresh could not be queued safely'))
      }
    }
  )

  fastify.post(
    '/api/knowledge/wiki/contact/:objectId/versions/:projectionId/restore',
    { preHandler: [requireAuth, requireWorkspaceAiRuntimeManage] },
    async (request, reply) => {
      const identity = requireIdentity(request, reply)
      if (!identity) return
      const params = z.object({ objectId: z.string().uuid(), projectionId: z.string().uuid() }).safeParse(request.params)
      const body = z.object({ language: z.enum(['de', 'en']),
        request_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/-]{0,126}$/) }).strict().safeParse(request.body)
      if (!params.success || !body.success) return reply.status(400).send(errorBody('INVALID_REQUEST', 'Die Wiederherstellung ist ungültig.'))
      try {
        const service = options.service?.enqueueRestore ? options.service : getObjectWikiProjectionService()
        const regeneration = await service.enqueueRestore!({ tenantId: identity.tenantId,
          userId: identity.userId, objectType: 'contact', objectId: params.data.objectId,
          language: body.data.language }, { projection_id: params.data.projectionId,
          request_id: body.data.request_id })
        return reply.status(202).send({ status: 'accepted', restored_from_projection_id: params.data.projectionId,
          regeneration })
      } catch (error) {
        if (error instanceof ObjectWikiRestoreError) {
          return reply.status(error.statusCode).send(errorBody(error.code,
            error.statusCode === 409 ? 'Die Seite oder ihr Wissensstand hat sich geändert. Bitte neu laden.' :
              'Diese Profilversion kann nicht wiederhergestellt werden.'))
        }
        if (error instanceof ObjectWikiSubjectNotFoundError) return reply.status(404).send(errorBody('WIKI_SUBJECT_NOT_FOUND', 'Der Kontakt ist nicht lesbar.'))
        request.log.error({ error }, 'Profile restoration could not be queued')
        return reply.status(500).send(errorBody('WIKI_RESTORE_FAILED', 'Die Wiederherstellung konnte nicht eingereiht werden.'))
      }
    }
  )

  fastify.get(
    '/api/knowledge/wiki/:objectType/:objectId/items/:itemKey/evidence',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const identity = requireIdentity(request, reply)
      if (!identity) return
      let params: z.infer<typeof itemParamsSchema>
      let query: z.infer<typeof evidenceQuerySchema>
      try {
        params = itemParamsSchema.parse(request.params)
        query = evidenceQuerySchema.parse(request.query)
      } catch (error) {
        if (error instanceof z.ZodError)
          return reply.status(400).send(errorBody('INVALID_REQUEST', 'Evidence request is invalid'))
        throw error
      }
      if (params.objectType !== 'contact' && params.objectType !== 'user') {
        return reply.status(404).send(errorBody('WIKI_SUBJECT_NOT_FOUND', 'No readable subject'))
      }
      try {
        const page = await readPage({
          tenantId: identity.tenantId,
          userId: identity.userId,
          objectType: params.objectType,
          objectId: params.objectId,
          language: query.language ?? requestLanguage(request),
        })
        const evidence =
          options.evidence ??
          new WikiEvidencePeekReader(new KyselyWikiEvidenceSourceStore(getDatabase()))
        const body: WikiEvidencePeekResponse = await evidence.read({
          page,
          tenantId: identity.tenantId,
          userId: identity.userId,
          projectionId: query.projection_id,
          itemKey: params.itemKey,
          sourceRef: query.source_ref,
        })
        return reply.send(body)
      } catch (error) {
        if (error instanceof ObjectWikiSafePageUnavailableError) {
          return safePageUnavailable(reply, error, query.language ?? requestLanguage(request))
        }
        if (error instanceof ObjectWikiSubjectNotFoundError) {
          return reply.status(404).send(errorBody('WIKI_SUBJECT_NOT_FOUND', 'No readable subject'))
        }
        if (error instanceof ObjectWikiRolloutDeniedError) {
          return reply
            .status(403)
            .send(errorBody('WIKI_ROLLOUT_DENIED', 'Wiki read is not enabled'))
        }
        request.log.error({ error }, 'Wiki evidence read failed')
        return reply
          .status(500)
          .send(errorBody('WIKI_READ_FAILED', 'Evidence could not be read safely'))
      }
    }
  )

  fastify.get(
    '/api/knowledge/wiki/:objectType/:objectId/presentation/:collection',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const identity = requireIdentity(request, reply)
      if (!identity) return
      let params: z.infer<typeof collectionParamsSchema>
      let query: z.infer<typeof collectionQuerySchema>
      try {
        params = collectionParamsSchema.parse(request.params)
        query = collectionQuerySchema.parse(request.query)
      } catch (error) {
        if (error instanceof z.ZodError)
          return reply
            .status(400)
            .send(errorBody('INVALID_REQUEST', 'Collection request is invalid'))
        throw error
      }
      try {
        const page = await readPage({
          tenantId: identity.tenantId,
          userId: identity.userId,
          objectType: 'contact',
          objectId: params.objectId,
          language: query.language ?? requestLanguage(request),
        })
        const body: ContactWikiCollectionPage = pageContactWikiCollection({
          page,
          collection: params.collection,
          cursor: query.cursor,
          limit: query.limit,
        })
        return reply.send(body)
      } catch (error) {
        if (error instanceof ObjectWikiSafePageUnavailableError) {
          return safePageUnavailable(reply, error, query.language ?? requestLanguage(request))
        }
        if (error instanceof ContactWikiCursorError) {
          return reply
            .status(400)
            .send(errorBody('INVALID_REQUEST', 'Collection cursor is invalid'))
        }
        if (error instanceof ObjectWikiSubjectNotFoundError) {
          return reply.status(404).send(errorBody('WIKI_SUBJECT_NOT_FOUND', 'No readable subject'))
        }
        if (error instanceof ObjectWikiRolloutDeniedError) {
          return reply
            .status(403)
            .send(errorBody('WIKI_ROLLOUT_DENIED', 'Wiki read is not enabled'))
        }
        request.log.error({ error }, 'Wiki collection read failed')
        return reply
          .status(500)
          .send(errorBody('WIKI_READ_FAILED', 'Collection could not be read safely'))
      }
    }
  )
}

/**
 * The item-action route family (design section E). Page edits fence `expected` against the
 * persisted projection head plus AU7 policy/head preconditions. Unit-addressed retract uses real
 * AU7 heads without requiring a rendered page, including for a contact in Trash.
 * `request_id` is the idempotency key on both sides -- the client revision id of the
 * `object_wiki_revision` row and the AU7 operation identity -- so a retried gesture replays instead
 * of acting twice. Withdraw is `retract`, never `forget`: history stays.
 */
export async function objectWikiItemActionRoutes(
  fastify: FastifyInstance,
  options: ObjectWikiRoutesOptions = {}
) {
  fastify.post(
    '/api/knowledge/wiki/:objectType/:objectId/items/:itemKey/actions',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const identity = requireIdentity(request, reply)
      if (!identity) return
      let params: z.infer<typeof itemActionParamsSchema>
      let body: z.infer<typeof ObjectWikiItemActionRequestSchema> | z.infer<typeof ObjectWikiUnitActionRequestSchema>
      try {
        params = itemActionParamsSchema.parse(request.params)
        body = z.union([ObjectWikiItemActionRequestSchema, ObjectWikiUnitActionRequestSchema]).parse(request.body)
      } catch (error) {
        if (error instanceof z.ZodError) return replyActionError(reply, invalidActionRequest())
        throw error
      }
      try {
        if (body.action === 'prepare_retract' || body.action === 'retract' ||
            body.action === 'prepare_correct' || body.action === 'correct_unit' ||
            body.action === 'prepare_restore' || body.action === 'restore') {
          if (params.itemKey !== `atomic_unit:${body.unit_id}`) return replyActionError(reply, invalidActionRequest())
          const units = new KnowledgeRetractionService()
          const target = { tenantId: identity.tenantId, userId: identity.userId, unitId: body.unit_id,
            objectType: params.objectType, objectId: params.objectId }
          if (body.action === 'prepare_restore') return reply.send({ status: 'ok', restoration: await units.prepareRestore(target) })
          if (body.action === 'prepare_retract') return reply.send({ status: 'ok', retraction: await units.prepare(target) })
          if (body.action === 'prepare_correct') return reply.send({ status: 'ok', correction: await units.prepareCorrection(target) })
          const fenced = { ...target, requestId: body.request_id!,
            expectedHeadVersions: body.expected_head_versions!,
            expectedRevision: 'expected_revision' in body ? body.expected_revision : null }
          return reply.send({ status: 'ok', governed_action: body.action === 'retract'
            ? await units.retract(fenced)
            : body.action === 'restore' ? await units.restore(fenced)
            : await units.correct({ ...fenced, correctionText: body.correction_text! }) })
        }
        if (params.objectType === 'user' || params.objectType === 'tenant' ||
            params.objectType === 'chat_thread' || params.objectType === 'email_thread') {
          return replyActionError(reply, invalidActionRequest())
        }
        const service = options.actions ?? getObjectWikiItemActionService()
        const report = await service.submit({
          tenantId: identity.tenantId,
          userId: identity.userId,
          objectType: params.objectType,
          objectId: params.objectId,
          language: requestLanguage(request),
          itemKey: params.itemKey,
          request: body,
        })
        const response: WikiItemActionResponse = { status: 'ok', report }
        return reply.send(response)
      } catch (error) {
        return replyActionError(reply, error, request)
      }
    }
  )

  fastify.post(
    '/api/knowledge/wiki/:objectType/:objectId/revisions/:revisionId/revert',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const identity = requireIdentity(request, reply)
      if (!identity) return
      let params: z.infer<typeof revisionParamsSchema>
      let body: z.infer<typeof revertRequestSchema>
      try {
        params = revisionParamsSchema.parse(request.params)
        body = revertRequestSchema.parse(request.body)
      } catch (error) {
        if (error instanceof z.ZodError) return replyActionError(reply, invalidActionRequest())
        throw error
      }
      const service = options.actions ?? getObjectWikiItemActionService()
      try {
        const revertInput = {
          tenantId: identity.tenantId,
          userId: identity.userId,
          objectType: params.objectType,
          objectId: params.objectId,
          revisionId: params.revisionId,
          requestId: body.request_id,
          expected: body.expected,
        }
        const report = await service.revert(revertInput)
        const response: WikiItemActionResponse = {
          status: 'ok',
          report,
          capability: { revert: 'available' },
        }
        return reply.send(response)
      } catch (error) {
        return replyActionError(reply, error, request)
      }
    }
  )

  fastify.get(
    '/api/knowledge/wiki/:objectType/:objectId/revisions',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const identity = requireIdentity(request, reply)
      if (!identity) return
      let params: z.infer<typeof paramsSchema>
      let query: z.infer<typeof revisionQuerySchema>
      try {
        params = paramsSchema.parse(request.params)
        query = revisionQuerySchema.parse(request.query)
      } catch (error) {
        if (error instanceof z.ZodError) return replyActionError(reply, invalidActionRequest())
        throw error
      }
      const service = options.actions ?? getObjectWikiItemActionService()
      try {
        const history: readonly WikiRevision[] = await service.listRevisions({
          tenantId: identity.tenantId,
          userId: identity.userId,
          objectType: params.objectType,
          objectId: params.objectId,
          itemKey: query.item_key ?? null,
          // Zero requests the complete merged history so the total includes both revision sources.
          limit: 0,
        })
        let cursor: { created_at: string; revision_id: string } | null = null
        if (query.cursor) {
          try {
            cursor = z.object({ created_at: z.string().datetime(), revision_id: z.string().uuid() }).strict()
              .parse(JSON.parse(Buffer.from(query.cursor, 'base64url').toString('utf8')))
          } catch {
            return replyActionError(reply, invalidActionRequest())
          }
        }
        const remaining = cursor ? history.filter((revision) =>
          revision.created_at < cursor!.created_at ||
          (revision.created_at === cursor!.created_at && revision.revision_id < cursor!.revision_id)
        ) : history
        const revisions = remaining.slice(0, WIKI_REVISION_HISTORY_LIMIT)
        const last = revisions.at(-1)
        const next_cursor = remaining.length > revisions.length && last
          ? Buffer.from(JSON.stringify({ created_at: last.created_at, revision_id: last.revision_id })).toString('base64url')
          : null
        return reply.send({ revisions, total: history.length, next_cursor })
      } catch (error) {
        return replyActionError(reply, error, request)
      }
    }
  )
}

function invalidActionRequest(): ObjectWikiItemActionError {
  return new ObjectWikiItemActionError('INVALID_REQUEST', 'Wiki action request is invalid', 400)
}

function actionErrorBody(
  code: Extract<WikiItemActionResponse, { status: 'error' }>['error']['code'],
  message: string,
  current?: { projection_id: string; head_version: number } | null
): WikiItemActionResponse {
  return {
    status: 'error',
    error: {
      code,
      message,
      ...(current ? { current } : {}),
      ...(code === 'WIKI_REVERT_UNAVAILABLE'
        ? { capability: { revert: 'unavailable' as const } }
        : {}),
    },
  }
}

/** An unmapped failure is a 500 with no detail: it is not translated into a reloadable conflict. */
function replyActionError(reply: FastifyReply, error: unknown, request?: FastifyRequest) {
  if (error instanceof ObjectWikiItemActionError) {
    return reply
      .status(error.statusCode)
      .send(actionErrorBody(error.code, error.message, error.current))
  }
  request?.log.error({ error }, 'Object wiki item action failed')
  return reply
    .status(500)
    .send(actionErrorBody('WIKI_ACTION_FAILED', 'The change could not be applied safely.'))
}

function requireIdentity(
  request: FastifyRequest,
  reply: FastifyReply
): { tenantId: string; userId: string } | null {
  const tenantId = request.tenantId || request.user?.tenant_id
  const userId = request.user?.id
  if (!tenantId || !userId) {
    reply.status(401).send(actionErrorBody('AUTH_REQUIRED', 'Tenant scope missing'))
    return null
  }
  return { tenantId, userId }
}

function safePageUnavailable(
  reply: FastifyReply,
  error: ObjectWikiSafePageUnavailableError,
  language: 'de' | 'en'
) {
  const pending = error.regeneration.status === 'queued' || error.regeneration.status === 'running'
  const message = pending
    ? language === 'de'
      ? 'Die Seite wird gerade erstellt. Sie wird automatisch angezeigt, sobald sie fertig ist.'
      : 'The wiki page is not safely readable yet. A replacement is pending. Please try again later.'
    : language === 'de'
      ? 'Die Wissensseite ist derzeit nicht sicher lesbar. Eine sichere Ersatzseite ist noch nicht verfügbar. Bitte versuche es erneut.'
      : 'The wiki page cannot be read safely. A safe replacement is not available yet. Please try again.'
  return reply.status(pending ? 425 : 500).send(errorBody('WIKI_READ_FAILED', message))
}

function errorBody(
  code: Extract<ObjectWikiPageResponse, { status: 'error' }>['error']['code'],
  message: string
): ObjectWikiPageResponse {
  return { status: 'error', error: { code, message } }
}

function requireTenantId(request: FastifyRequest, reply: FastifyReply): string | null {
  const tenantId = request.tenantId || request.user?.tenant_id
  if (!tenantId) {
    reply.status(401).send(errorBody('AUTH_REQUIRED', 'Tenant scope missing'))
    return null
  }
  return tenantId
}

/** Requester locale: the explicit query wins; otherwise Accept-Language, German or English only. */
export function requestLanguage(request: Pick<FastifyRequest, 'headers'>): 'de' | 'en' {
  const header = request.headers['accept-language']
  const value = Array.isArray(header) ? header[0] : header
  return value?.trim().toLowerCase().startsWith('de') ? 'de' : 'en'
}
