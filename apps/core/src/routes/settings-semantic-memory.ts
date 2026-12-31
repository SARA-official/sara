import type {
  FastifyInstance,
  FastifyPluginAsync,
  FastifyReply,
  FastifyRequest,
  preHandlerHookHandler,
} from 'fastify'

import type { SemanticMemoryEffectiveSettingsResponse } from '../settings/semantic-memory/contracts'
import type { SemanticSourceAdmissionControlPlanePort } from '../services/semantic-memory/admission/SemanticSourceAdmissionControlPlaneService'
import {
  semanticMemorySettingsMutationSchema,
  type SemanticMemorySettingsMutation,
} from '../settings/semantic-memory/contracts'
import { SEMANTIC_MEMORY_SOURCE_STATUS_LIST_SCHEMA } from '@sara/contracts'

import { requireWorkspaceAiRuntimeManage } from '../middleware/settingsCapabilities'

export interface SettingsSemanticMemoryRouteService {
  getEffective(
    tenantId: string,
    editable?: boolean
  ): Promise<SemanticMemoryEffectiveSettingsResponse>
  update(input: {
    tenantId: string
    actorId: string
    requestId: string
    idempotencyKey: string
    mutation: SemanticMemorySettingsMutation
  }): Promise<SemanticMemoryEffectiveSettingsResponse>
}

/**
 * Content-safe source coverage, declared structurally so this route stays transport-only and the
 * coverage owner is injected rather than imported. Mirrors `SemanticSourceCoverageReader`.
 */
export interface SettingsSemanticMemoryCoverageReader {
  readTenant(input: { tenantId: string }): Promise<{
    readonly forcePartial: boolean
    readonly stale: boolean
    readonly limitations: readonly string[]
  }>
  /**
   * Per-family status. Optional so a reader that only answers the aggregate keeps satisfying this
   * port -- and so the per-family endpoint stays unregistered rather than answering untruthfully.
   */
  readTenantSources?(input: { tenantId: string }): Promise<
    readonly {
      readonly sourceFamily: string
      readonly adapterState: 'existing_compatibility' | 'registered' | 'reserved_disabled'
      readonly admissionEnabled: boolean
      readonly coverageState: string
      readonly controlState: 'active' | 'paused' | 'cancel_requested'
      readonly limitationCodes: readonly string[]
      readonly historyStartAt: string | null
      readonly historyEndAt: string | null
      readonly updatedAt: string | null
      readonly admissionRevision: number | null
    }[]
  >
}

/**
 * Narrow transport port for the canonical source-admission control plane. Request bodies remain
 * unknown here so strict admit/retire validation has one owner in the injected service.
 */
export type SettingsSemanticMemoryAdmissionControlPlane = SemanticSourceAdmissionControlPlanePort

export interface SettingsSemanticMemoryRouteOptions {
  service: SettingsSemanticMemoryRouteService
  /** Omitting it leaves the source-status endpoint unregistered rather than answering untruthfully. */
  coverage?: SettingsSemanticMemoryCoverageReader
  /** Omitting it leaves admission control unregistered rather than creating a second write owner. */
  admissionControlPlane?: SettingsSemanticMemoryAdmissionControlPlane
  readGuard: preHandlerHookHandler
  mutationGuard: preHandlerHookHandler
  canManage: (request: FastifyRequest) => boolean
}

function activeTenantId(request: FastifyRequest): string | null {
  const tenantId = request.tenantId
  return typeof tenantId === 'string' && tenantId.length > 0 ? tenantId : null
}

function setPrivateNoStore(reply: FastifyReply): void {
  reply.header('Cache-Control', 'private, no-store')
}

function idempotencyKey(request: FastifyRequest): string | null {
  const value = request.headers['idempotency-key']
  const candidate = Array.isArray(value) ? value[0] : value
  return typeof candidate === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(candidate)
    ? candidate.toLowerCase()
    : null
}

function serviceErrorCode(error: unknown): string | null {
  return error && typeof error === 'object' && 'code' in error
    ? String((error as { code?: unknown }).code)
    : null
}

export const settingsSemanticMemoryRoutes: FastifyPluginAsync<
  SettingsSemanticMemoryRouteOptions
> = async (fastify: FastifyInstance, options): Promise<void> => {
  fastify.get(
    '/api/settings/semantic-memory',
    {
      preHandler: [options.readGuard],
      schema: {
        tags: ['Settings', 'Semantic Memory'],
        summary: 'Get effective Semantic Memory source settings',
      },
    },
    async (request, reply) => {
      setPrivateNoStore(reply)
      const tenantId = activeTenantId(request)
      if (!tenantId) {
        return reply.status(400).send({
          error: 'Active tenant is required',
          code: 'ACTIVE_TENANT_REQUIRED',
        })
      }
      try {
        return reply.send(await options.service.getEffective(tenantId, options.canManage(request)))
      } catch {
        request.log.error(
          { code: 'SEMANTIC_MEMORY_SETTINGS_RESOLUTION_FAILED' },
          'Semantic Memory settings read failed'
        )
        return reply.status(503).send({
          error: 'Semantic Memory settings are temporarily unavailable',
          code: 'SEMANTIC_MEMORY_SETTINGS_UNAVAILABLE',
        })
      }
    }
  )

  if (options.coverage) {
    const coverage = options.coverage
    fastify.get(
      '/api/settings/semantic-memory/source-status',
      {
        preHandler: [options.readGuard],
        schema: {
          tags: ['Settings', 'Semantic Memory'],
          summary: 'Get content-safe Semantic Memory source coverage status',
        },
      },
      async (request, reply) => {
        setPrivateNoStore(reply)
        const tenantId = activeTenantId(request)
        if (!tenantId) {
          return reply.status(400).send({
            error: 'Active tenant is required',
            code: 'ACTIVE_TENANT_REQUIRED',
          })
        }
        try {
          const snapshot = await coverage.readTenant({ tenantId })
          return reply.send({
            // The snapshot carries coverage state only: bounded limitation codes, never source
            // content, counts, or identifiers (KNO-003, KNO-004).
            force_partial: snapshot.forcePartial,
            stale: snapshot.stale,
            limitations: [...snapshot.limitations],
          })
        } catch {
          // Failing closed matters more here than elsewhere: a status surface that answers
          // "complete" because its own read broke is the one untruthful answer it must never give.
          request.log.error(
            { code: 'SEMANTIC_SOURCE_COVERAGE_READ_FAILED' },
            'Semantic Memory source coverage read failed'
          )
          return reply.status(503).send({
            error: 'Semantic Memory source status is temporarily unavailable',
            code: 'SEMANTIC_SOURCE_COVERAGE_UNAVAILABLE',
          })
        }
      }
    )

    if (coverage.readTenantSources) {
      const readTenantSources = coverage.readTenantSources.bind(coverage)
      /*
       * The per-family half of source status. The client for this endpoint shipped with C6 and has
       * been answering 404 ever since; this is the route it was written against. Same guard, same
       * envelope discipline as the aggregate: family constants, states and timestamps only, never a
       * count, a hash, or a source identifier.
       */
      fastify.get(
        '/api/settings/semantic-memory/source-status/sources',
        {
          preHandler: [options.readGuard],
          schema: {
            tags: ['Settings', 'Semantic Memory'],
            summary: 'Get content-safe Semantic Memory source coverage status per source family',
          },
        },
        async (request, reply) => {
          setPrivateNoStore(reply)
          const tenantId = activeTenantId(request)
          if (!tenantId) {
            return reply.status(400).send({
              error: 'Active tenant is required',
              code: 'ACTIVE_TENANT_REQUIRED',
            })
          }
          try {
            const sources = await readTenantSources({ tenantId })
            return reply.send({
              schema: SEMANTIC_MEMORY_SOURCE_STATUS_LIST_SCHEMA,
              sources: sources.slice(0, 32).map((source) => ({
                source_family: source.sourceFamily,
                adapter_state: source.adapterState,
                admission_enabled: source.admissionEnabled,
                coverage_state: source.coverageState,
                control_state: source.controlState,
                limitation_codes: [...source.limitationCodes],
                history_start_at: source.historyStartAt,
                history_end_at: source.historyEndAt,
                updated_at: source.updatedAt,
                admission_revision: source.admissionRevision,
              })),
            })
          } catch {
            // Same rule as the aggregate: never report clean coverage because the read broke.
            request.log.error(
              { code: 'SEMANTIC_SOURCE_COVERAGE_SOURCES_READ_FAILED' },
              'Semantic Memory per-source coverage read failed'
            )
            return reply.status(503).send({
              error: 'Semantic Memory source status is temporarily unavailable',
              code: 'SEMANTIC_SOURCE_COVERAGE_UNAVAILABLE',
            })
          }
        }
      )
    }
  }

  if (options.admissionControlPlane) {
    const admissionControlPlane = options.admissionControlPlane
    fastify.get(
      '/api/settings/semantic-memory/source-admission',
      {
        preHandler: [options.readGuard],
        schema: {
          tags: ['Settings', 'Semantic Memory'],
          summary: 'Get content-free Semantic Memory source admission state and plan',
        },
      },
      async (request, reply) => {
        setPrivateNoStore(reply)
        const tenantId = activeTenantId(request)
        if (!tenantId) {
          return reply.status(400).send({
            error: 'Active tenant is required',
            code: 'ACTIVE_TENANT_REQUIRED',
          })
        }
        try {
          return reply.send(await admissionControlPlane.readCurrent({ tenantId }))
        } catch (error) {
          const code = serviceErrorCode(error)
          request.log.error(
            { code: code ?? 'SEMANTIC_SOURCE_ADMISSION_CONTROL_UNAVAILABLE' },
            'Semantic source admission control read failed'
          )
          return reply.status(503).send({
            error: 'Semantic source admission control is temporarily unavailable',
            code: 'SEMANTIC_SOURCE_ADMISSION_CONTROL_UNAVAILABLE',
          })
        }
      }
    )

    fastify.post(
      '/api/settings/semantic-memory/source-admission',
      {
        preHandler: [options.mutationGuard, requireWorkspaceAiRuntimeManage],
        schema: {
          tags: ['Settings', 'Semantic Memory'],
          summary: 'Append a Semantic Memory source admission decision',
        },
      },
      async (request, reply) => {
        setPrivateNoStore(reply)
        const tenantId = activeTenantId(request)
        const actorId = request.user?.id
        if (!tenantId) {
          return reply.status(400).send({
            error: 'Active tenant is required',
            code: 'ACTIVE_TENANT_REQUIRED',
          })
        }
        if (!actorId) {
          return reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' })
        }
        const operationId = idempotencyKey(request)
        if (!operationId) {
          return reply.status(400).send({
            error: 'A UUID Idempotency-Key header is required',
            code: 'IDEMPOTENCY_KEY_REQUIRED',
          })
        }
        try {
          return reply.send(
            await admissionControlPlane.mutate({
              tenantId,
              actorId,
              operationId,
              requestId: request.id,
              request: request.body,
            })
          )
        } catch (error) {
          const code = serviceErrorCode(error)
          if (
            code === 'SEMANTIC_SOURCE_ADMISSION_CONTROL_INVALID' ||
            code === 'SEMANTIC_SOURCE_ADMISSION_CONTROL_RULE_NOT_FOUND' ||
            code === 'SEMANTIC_SOURCE_ADMISSION_CONTROL_RULE_NOT_RETIRABLE'
          ) {
            return reply.status(400).send({
              error: 'Semantic source admission request is invalid',
              code,
            })
          }
          if (
            code === 'SEMANTIC_SOURCE_ADMISSION_CONTROL_STALE_REVISION' ||
            code === 'SEMANTIC_SOURCE_ADMISSION_CONTROL_IDEMPOTENCY_CONFLICT' ||
            code === 'SEMANTIC_SOURCE_ADMISSION_CONTROL_ACTIVE_SCOPE_CONFLICT'
          ) {
            return reply.status(409).send({
              error: 'Semantic source admission state changed; refresh before saving',
              code,
            })
          }
          request.log.error(
            { code: code ?? 'SEMANTIC_SOURCE_ADMISSION_CONTROL_UNAVAILABLE' },
            'Semantic source admission control mutation failed'
          )
          return reply.status(503).send({
            error: 'Semantic source admission control could not be updated',
            code: 'SEMANTIC_SOURCE_ADMISSION_CONTROL_UNAVAILABLE',
          })
        }
      }
    )
  }

  fastify.put(
    '/api/settings/semantic-memory',
    {
      preHandler: [options.mutationGuard, requireWorkspaceAiRuntimeManage],
      schema: {
        tags: ['Settings', 'Semantic Memory'],
        summary: 'Replace requested Semantic Memory source settings',
      },
    },
    async (request, reply) => {
      setPrivateNoStore(reply)
      const tenantId = activeTenantId(request)
      const actorId = request.user?.id
      if (!tenantId) {
        return reply.status(400).send({
          error: 'Active tenant is required',
          code: 'ACTIVE_TENANT_REQUIRED',
        })
      }
      if (!actorId) {
        return reply.status(401).send({ error: 'Unauthorized', code: 'UNAUTHORIZED' })
      }
      const key = idempotencyKey(request)
      if (!key) {
        return reply.status(400).send({
          error: 'A UUID Idempotency-Key header is required',
          code: 'IDEMPOTENCY_KEY_REQUIRED',
        })
      }
      const parsed = semanticMemorySettingsMutationSchema.safeParse(request.body)
      if (!parsed.success) {
        return reply.status(400).send({
          error: 'Semantic Memory settings are invalid',
          code: 'INVALID_SEMANTIC_MEMORY_SETTINGS',
        })
      }
      try {
        return reply.send(
          await options.service.update({
            tenantId,
            actorId,
            requestId: request.id,
            idempotencyKey: key,
            mutation: parsed.data,
          })
        )
      } catch (error) {
        const code = serviceErrorCode(error)
        if (code === 'WORKSPACE_CAPABILITY_REQUIRED') {
          return reply.status(403).send({ error: 'Workspace owner or platform admin required', code })
        }
        if (code === 'STALE_SETTING_REVISION' || code === 'IDEMPOTENCY_KEY_REUSED') {
          return reply.status(409).send({
            error:
              code === 'STALE_SETTING_REVISION'
                ? 'Semantic Memory settings changed; refresh before saving'
                : 'Idempotency key was already used for another settings update',
            code,
          })
        }
        request.log.error(
          { code: code ?? 'SEMANTIC_MEMORY_SETTINGS_UPDATE_FAILED' },
          'Semantic Memory settings update failed'
        )
        return reply.status(503).send({
          error: 'Semantic Memory settings could not be updated',
          code: 'SEMANTIC_MEMORY_SETTINGS_UPDATE_FAILED',
        })
      }
    }
  )
}
