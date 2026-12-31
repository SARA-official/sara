import type { JsonValue } from '@sara/plugin-contracts'
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify'
import type { Kysely } from 'kysely'

import { getDatabase } from '../config/database'
import { OwnStepRefusedError, guestAccessService } from '../services/GuestAccessService'
import { requireAuth } from '../middleware/auth'
import {
  DEV_CONTROL_DECISION_STATUSES,
  DEV_CONTROL_ITEM_STATUSES,
  DevControlItemsService,
  type DevControlItemsOutcome,
} from '../plugins/runner-host/dev-control-work-items'
import {
  InstallationInvocationRefusedError,
  type InstallationInvocationRefusalCode,
  type InstallationInvocationService,
} from '../plugins/runner-host/installation-invocation'
import { isDevelopmentOrDemoRuntime } from '../plugins/runner-host/runtime-guard'

import { createDefaultInvocationService, summarizeRegistrationCause } from './plugins-admin'

/**
 * PLG-L07: `GET/POST /api/plugins/dev-control/work-items` — the owner's work items, stored by the
 * tenant's installed dev-control plugin in its own storage schema.
 *
 * The tenant is the session's (`request.tenantId`), never a path or body field. The routes answer:
 *   200 `{ state: 'not_installed', installation }`  no active dev-control installation (never an
 *                                                    empty list)
 *   200 `{ state: 'ok', items, coverage, truncated }` / 201 `{ state: 'ok', item, created }`
 *   4xx/5xx `{ error: { code, message } }` with a bounded code; no database or host text.
 * Invocation runs the plugin supervisor inside Core (TD-046), so outside development/Demo an
 * installed plugin answers 503 `PLUGIN_RUNNER_HOST_NOT_AVAILABLE`.
 *
 * D3: `GET/POST /api/plugins/dev-control/decisions` — recorded decisions on the same path and the
 * same states, plus 200 `{ state: 'update_required', installationId, requiredVersion }` when the
 * active dev-control release predates the decision handlers (0.3.0 -> 0.4.0).
 *
 * PLG-L06: `POST /api/plugins/dev-control/decisions/:id/answer` `{ optionId }` forwards
 * `decisions.answer` (0.5.0; `update_required` on 0.4.0). Options, recipients and the answer are
 * the plugin's shape and pass through opaque; a refused answer is 409 `DECISION_ANSWER_REFUSED`
 * with the plugin's `reason`.
 */

export interface DevControlItemsRoutesOptions {
  /** Injected in tests; production composes it on Core's sara_app pool on first use. */
  readonly service?: Pick<
    DevControlItemsService,
    | 'list'
    | 'create'
    | 'listDecisions'
    | 'recordDecision'
    | 'answerDecision'
    | 'resolveInstallation'
  >
  /** Injected in tests; production reuses the D2 invocation composition. */
  readonly db?: Kysely<any>
  readonly invocationService?: Pick<InstallationInvocationService, 'invoke'>
  readonly env?: NodeJS.ProcessEnv
}

const REFUSAL_STATUS: Readonly<Record<InstallationInvocationRefusalCode, number>> = {
  invalid_input: 400,
  unknown_handler: 409,
  installation_not_found: 409,
  installation_not_active: 409,
  no_active_release: 409,
  release_not_eligible: 409,
  plugin_version_not_released: 409,
  manifest_invalid: 409,
  bundle_integrity_failed: 409,
  claim_refused: 409,
  invocation_type_not_declared: 409,
  bundle_store_unavailable: 503,
  bundle_unavailable: 503,
}

interface ItemView {
  readonly id: string
  readonly title: string
  readonly status: string
  readonly rawStatus: string
  readonly sources: readonly string[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

/** The plugin's stored item flattened to what the surface shows; `null` if it is not one. */
const itemView = (value: unknown): ItemView | null => {
  if (!isRecord(value) || typeof value.id !== 'string') return null
  const title = isRecord(value.title) ? value.title.value : undefined
  const status = isRecord(value.status) ? value.status.value : undefined
  if (typeof title !== 'string' || typeof status !== 'string') return null
  const refs = Array.isArray(value.refs) ? value.refs : []
  const sources = [
    ...new Set(
      refs.flatMap((ref) => (isRecord(ref) && typeof ref.source === 'string' ? [ref.source] : []))
    ),
  ]
  return {
    id: value.id,
    title,
    status,
    rawStatus: typeof value.rawStatus === 'string' ? value.rawStatus : status,
    sources,
  }
}

interface DecisionView {
  readonly id: string
  readonly title: string
  readonly question: string
  readonly status: string
  readonly decision: string
  readonly decidedAt: string | null
  readonly createdAt: string
  /** Opaque plugin shapes (0.5.0): options, recipients, answer. Empty / null on 0.4.0. */
  readonly options: readonly unknown[]
  readonly recipients: readonly unknown[]
  readonly answer: Record<string, unknown> | null
}

const isoOf = (value: unknown): string | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? new Date(value).toISOString()
    : null

/** The plugin's stored `DecisionRecord` as the surface shows it; `null` if it is not one. */
const decisionView = (value: unknown): DecisionView | null => {
  if (!isRecord(value) || typeof value.id !== 'string' || typeof value.title !== 'string') {
    return null
  }
  const status = value.status
  const createdAt = isoOf(value.createdAtMs)
  if (
    !DEV_CONTROL_DECISION_STATUSES.includes(
      status as (typeof DEV_CONTROL_DECISION_STATUSES)[number]
    ) ||
    createdAt === null
  ) {
    return null
  }
  return {
    id: value.id,
    title: value.title,
    question: typeof value.question === 'string' ? value.question : '',
    status: status as string,
    decision: typeof value.decision === 'string' ? value.decision : '',
    decidedAt: isoOf(value.decidedAtMs),
    createdAt,
    options: Array.isArray(value.options) ? value.options : [],
    recipients: Array.isArray(value.recipients) ? value.recipients : [],
    answer: isRecord(value.answer) ? value.answer : null,
  }
}

/** A non-default reply an `ok` mapper can ask for (a refusal the plugin reported as a result). */
class RouteReply {
  constructor(
    readonly status: number,
    readonly body: unknown
  ) {}
}

const sendError = (reply: FastifyReply, status: number, code: string, message: string) =>
  reply.status(status).send({ error: { code, message } })

export async function devControlItemsRoutes(
  fastify: FastifyInstance,
  options: DevControlItemsRoutesOptions = {}
): Promise<void> {
  const routeEnv = options.env ?? process.env
  let composed = options.service ?? null
  const service = () =>
    (composed ??= new DevControlItemsService({
      db: options.db ?? (getDatabase() as unknown as Kysely<any>),
      invocations: options.invocationService ?? createDefaultInvocationService(routeEnv),
    }))

  /** Runs one operation; answers every refusal and failure with a bounded code. */
  const handle = async (
    request: FastifyRequest,
    reply: FastifyReply,
    operation: (tenantId: string, userId: string) => Promise<DevControlItemsOutcome>,
    ok: (outcome: Extract<DevControlItemsOutcome, { state: 'ok' }>) => unknown,
    failure: { readonly code: string; readonly message: string } = {
      code: 'DEV_CONTROL_WORK_ITEMS_FAILED',
      message: 'Work items could not be processed.',
    }
  ) => {
    const tenantId = request.tenantId
    const userId = request.user?.id
    if (!tenantId || !userId) {
      return sendError(reply, 400, 'ACTIVE_TENANT_REQUIRED', 'An active tenant is required.')
    }
    try {
      if (!isDevelopmentOrDemoRuntime(routeEnv)) {
        // Say "not installed" honestly even here; only running the plugin needs the host.
        const installation = await service().resolveInstallation(tenantId)
        if (installation === null || installation.state !== 'active') {
          return reply.status(200).send({ state: 'not_installed', installation })
        }
        return sendError(
          reply,
          503,
          'PLUGIN_RUNNER_HOST_NOT_AVAILABLE',
          'Plugin invocation is not available in this environment.'
        )
      }
      const outcome = await operation(tenantId, userId)
      if (outcome.state === 'not_installed' || outcome.state === 'update_required') {
        return reply.status(200).send(outcome)
      }
      if (outcome.state === 'run_failed') {
        request.log.warn({ code: outcome.code }, 'dev-control run did not succeed')
        return sendError(reply, 502, outcome.code, 'The dev-control plugin did not succeed.')
      }
      const body = ok(outcome)
      if (body instanceof RouteReply) return reply.status(body.status).send(body.body)
      if (body === null) {
        return sendError(
          reply,
          502,
          'PLUGIN_RESULT_INVALID',
          'The dev-control plugin returned an unexpected result.'
        )
      }
      return reply.status(request.method === 'POST' ? 201 : 200).send(body)
    } catch (error) {
      if (error instanceof InstallationInvocationRefusedError) {
        request.log.warn(
          { code: error.code, err: summarizeRegistrationCause(error) },
          'dev-control invocation refused'
        )
        return sendError(
          reply,
          REFUSAL_STATUS[error.code],
          error.code,
          'The dev-control plugin could not be invoked.'
        )
      }
      request.log.error({ err: summarizeRegistrationCause(error) }, 'dev-control request failed')
      return sendError(reply, 500, failure.code, failure.message)
    }
  }

  fastify.get(
    '/api/plugins/dev-control/work-items',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Plugins'],
        summary: "List the work items stored by this workspace's dev-control plugin",
      },
    },
    async (request, reply) =>
      handle(
        request,
        reply,
        (tenantId, userId) =>
          service().list({ tenantId, userId, requestId: String(request.id).slice(0, 200) }),
        (outcome) => {
          const result = outcome.result
          if (!isRecord(result) || !Array.isArray(result.items)) return null
          const items = result.items.map(itemView)
          if (items.some((item) => item === null)) return null
          return {
            state: 'ok',
            installationId: outcome.installationId,
            items,
            coverage: isRecord(result.coverage) ? result.coverage : null,
            truncated: result.truncated === true,
          }
        }
      )
  )

  fastify.post(
    '/api/plugins/dev-control/work-items',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Plugins'],
        summary: "Create a manual work item in this workspace's dev-control plugin",
        body: {
          type: 'object',
          required: ['title'],
          additionalProperties: false,
          properties: {
            title: { type: 'string', minLength: 1, maxLength: 500 },
            status: { type: 'string', enum: [...DEV_CONTROL_ITEM_STATUSES] },
          },
        },
      },
    },
    async (request, reply) => {
      const body = request.body as {
        title: string
        status?: (typeof DEV_CONTROL_ITEM_STATUSES)[number]
      }
      const title = body.title.trim()
      if (title.length === 0) {
        return sendError(reply, 400, 'INVALID_WORK_ITEM', 'A work item needs a title.')
      }
      return handle(
        request,
        reply,
        (tenantId, userId) =>
          service().create(
            { tenantId, userId, requestId: String(request.id).slice(0, 200) },
            { title, status: body.status ?? 'open' }
          ),
        (outcome) => {
          const result = outcome.result
          if (!isRecord(result)) return null
          const item = itemView(result.item)
          if (item === null) return null
          return {
            state: 'ok',
            installationId: outcome.installationId,
            item,
            created: result.created === true,
          }
        }
      )
    }
  )

  const decisionsFailure = {
    code: 'DEV_CONTROL_DECISIONS_FAILED',
    message: 'Decisions could not be processed.',
  }

  fastify.get(
    '/api/plugins/dev-control/decisions',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Plugins'],
        summary: "List the decisions recorded by this workspace's dev-control plugin",
      },
    },
    async (request, reply) =>
      handle(
        request,
        reply,
        (tenantId, userId) =>
          service().listDecisions({
            tenantId,
            userId,
            requestId: String(request.id).slice(0, 200),
          }),
        (outcome) => {
          const result = outcome.result
          if (!isRecord(result) || !Array.isArray(result.decisions)) return null
          const decisions = result.decisions.map(decisionView)
          if (decisions.some((decision) => decision === null)) return null
          return {
            state: 'ok',
            installationId: outcome.installationId,
            decisions,
            truncated: result.truncated === true,
          }
        },
        decisionsFailure
      )
  )

  fastify.post(
    '/api/plugins/dev-control/decisions',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Plugins'],
        summary: "Record a decision in this workspace's dev-control plugin",
        body: {
          type: 'object',
          required: ['title'],
          additionalProperties: false,
          properties: {
            title: { type: 'string', minLength: 1, maxLength: 500 },
            question: { type: 'string', maxLength: 4000 },
            status: { type: 'string', enum: [...DEV_CONTROL_DECISION_STATUSES] },
            decision: { type: 'string', maxLength: 4000 },
            // Validated by the plugin (DecisionRequest contract); Core only bounds the size.
            options: { type: 'array', maxItems: 10, items: { type: 'object' } },
            recipients: { type: 'array', maxItems: 50, items: { type: 'object' } },
          },
        },
      },
    },
    async (request, reply) => {
      const body = request.body as {
        title: string
        question?: string
        status?: (typeof DEV_CONTROL_DECISION_STATUSES)[number]
        decision?: string
        options?: JsonValue[]
        recipients?: JsonValue[]
      }
      const title = body.title.trim()
      const status = body.status ?? 'proposed'
      const decision = (body.decision ?? '').trim()
      if (title.length === 0) {
        return sendError(reply, 400, 'INVALID_DECISION', 'A decision needs a title.')
      }
      if (status === 'decided' && decision.length === 0) {
        return sendError(reply, 400, 'INVALID_DECISION', 'A decided decision needs its text.')
      }
      if (status === 'decided') {
        try {
          await guestAccessService.assertOwnDecision(request.user!.id, 'decide')
        } catch (error) {
          if (!(error instanceof OwnStepRefusedError)) throw error
          return sendError(reply, error.statusCode, error.code, error.message)
        }
      }
      return handle(
        request,
        reply,
        (tenantId, userId) =>
          service().recordDecision(
            { tenantId, userId, requestId: String(request.id).slice(0, 200) },
            {
              title,
              question: (body.question ?? '').trim(),
              status,
              decision,
              ...(body.options === undefined ? {} : { options: body.options }),
              ...(body.recipients === undefined ? {} : { recipients: body.recipients }),
            }
          ),
        (outcome) => {
          const result = outcome.result
          if (!isRecord(result)) return null
          const view = decisionView(result.decision)
          if (view === null) return null
          return {
            state: 'ok',
            installationId: outcome.installationId,
            decision: view,
            created: result.created === true,
          }
        },
        decisionsFailure
      )
    }
  )

  fastify.post(
    '/api/plugins/dev-control/decisions/:id/answer',
    {
      preHandler: [requireAuth],
      schema: {
        tags: ['Plugins'],
        summary: "Answer an open decision in this workspace's dev-control plugin",
        params: {
          type: 'object',
          required: ['id'],
          properties: { id: { type: 'string', minLength: 1, maxLength: 200 } },
        },
        body: {
          type: 'object',
          required: ['optionId'],
          additionalProperties: false,
          properties: { optionId: { type: 'string', minLength: 1, maxLength: 100 } },
        },
      },
    },
    async (request, reply) => {
      const { id } = request.params as { id: string }
      const { optionId } = request.body as { optionId: string }
      return handle(
        request,
        reply,
        (tenantId, userId) =>
          service().answerDecision(
            { tenantId, userId, requestId: String(request.id).slice(0, 200) },
            { id, optionId }
          ),
        (outcome) => {
          const result = outcome.result
          if (!isRecord(result)) return null
          if (result.outcome === 'refused') {
            return new RouteReply(409, {
              error: {
                code: 'DECISION_ANSWER_REFUSED',
                message: 'The decision cannot take this answer.',
                reason: typeof result.reason === 'string' ? result.reason.slice(0, 80) : null,
              },
            })
          }
          const view = decisionView(result.decision)
          if (view === null) return null
          return new RouteReply(200, {
            state: 'ok',
            installationId: outcome.installationId,
            decision: view,
            changed: result.outcome === 'accepted',
          })
        },
        decisionsFailure
      )
    }
  )
}
