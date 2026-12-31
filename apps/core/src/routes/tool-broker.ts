import { canReadRunContent, diagnosticFields, runDiagnostics } from './run-diagnostics'
import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { getDatabase } from '../config/database'
import { requireAuth } from '../middleware/auth'
import { CapabilityGraphSnapshotService } from '../toolbroker/capabilities/CapabilityGraphSnapshotService'
import { ToolBrokerEvaluationService } from '../toolbroker/rollout/ToolBrokerEvaluationService'
import { ToolBrokerRolloutService } from '../toolbroker/rollout/ToolBrokerRolloutService'
import {
  toolBrokerEvalModes,
  toolBrokerEvalRunStatuses,
  toolBrokerRolloutStages,
} from '../toolbroker/rollout/types'
import { getToolBrokerConnectorReadiness } from '../toolbroker/runtime'
import { toolBrokerRunAbortRegistry } from '../toolbroker/BrokerRunAbortRegistry'
import {
  publicToolBrokerExecutionSnapshot,
  toolBrokerRunService,
  type ToolBrokerReplayReadiness,
} from '../toolbroker/ToolBrokerRunService'
import { ToolBrokerHistoricalReplayService } from '../toolbroker/replay/ToolBrokerHistoricalReplayService'
import { cancelWorkPlannerRunsForBrokerRun } from '../workplanner/WorkPlannerBrokerCancellationService'

const runParamsSchema = z.object({ id: z.string().uuid() }).strict()
const evaluationParamsSchema = z.object({ id: z.string().uuid() }).strict()
const rolloutParamsSchema = z
  .object({
    capabilityId: z.string().trim().min(1).max(200),
    capabilityVersion: z.string().trim().min(1).max(100),
  })
  .strict()
export const toolBrokerRolloutDecisionBodySchema = z
  .object({
    capability_id: z.string().trim().min(1).max(200),
    capability_version: z.string().trim().min(1).max(100),
    idempotency_key: z.string().trim().min(1).max(300),
    to_stage: z.enum(toolBrokerRolloutStages),
    reason: z.string().trim().min(1).max(2000),
    scorecard_id: z.string().uuid().nullable().optional(),
    expected_decision_id: z.string().uuid().nullable().optional(),
    emergency_disabled: z.boolean().optional().default(false),
    operator_activation_opt_in: z.boolean().optional().default(false),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.emergency_disabled && value.to_stage !== 'disabled') {
      context.addIssue({
        code: 'custom',
        path: ['to_stage'],
        message: 'Emergency disable decisions must target the disabled stage.',
      })
    }
  })

const boundedEvaluationListQuerySchema = z
  .object({
    capability_id: z.string().trim().min(1).max(200).optional(),
    capability_version: z.string().trim().min(1).max(100).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional().default(50),
    offset: z.coerce.number().int().min(0).max(10_000).optional().default(0),
  })
  .strict()

export const toolBrokerEvalRunListQuerySchema = boundedEvaluationListQuerySchema.extend({
  status: z.enum(toolBrokerEvalRunStatuses).optional(),
  mode: z.enum(toolBrokerEvalModes).optional(),
})

export const toolBrokerScorecardListQuerySchema = boundedEvaluationListQuerySchema.extend({
  status: z.enum(['passed', 'failed', 'incomplete']).optional(),
})

export function canAccessToolBrokerRun(
  actor: {
    userId?: string | null
    tenantRole?: string | null
    isPlatformAdmin?: boolean
  },
  run: { requested_by?: string | null }
): boolean {
  if (actor.isPlatformAdmin || actor.tenantRole === 'admin') return true
  return Boolean(actor.userId && run.requested_by && actor.userId === run.requested_by)
}

export function canManageToolBrokerRollout(actor: {
  tenantRole?: string | null
  isPlatformAdmin?: boolean
}): boolean {
  return actor.isPlatformAdmin === true
}

export function canInspectToolBrokerEvaluations(actor: {
  tenantRole?: string | null
  isPlatformAdmin?: boolean
}): boolean {
  return actor.isPlatformAdmin === true || actor.tenantRole === 'admin'
}

function iso(value: Date | string | null | undefined): string | null {
  if (!value) return null
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

export function serializeToolBrokerEvent(event: any) {
  return {
    id: event.id,
    run_id: event.broker_run_id,
    sequence: String(event.sequence),
    category: event.category,
    event_type: event.event_type,
    phase: event.phase,
    status: event.status,
    detail: event.safe_detail_json ?? {},
    coverage: event.coverage_json ?? {},
    created_at: iso(event.created_at),
  }
}

export function serializeToolBrokerRun(
  run: any,
  events?: any[],
  replay: ToolBrokerReplayReadiness | null = null
) {
  return {
    id: run.id,
    trace_id: run.trace_id,
    capability_id: run.capability_id,
    capability_version: run.capability_version,
    adapter_key: run.adapter_key,
    adapter_version: run.adapter_version,
    normalized_schema_version: run.normalized_schema_version,
    capability_graph_snapshot_id: run.capability_graph_snapshot_id ?? null,
    execution_snapshot: publicToolBrokerExecutionSnapshot(run.execution_snapshot_json),
    status: run.status,
    status_message: run.status_message,
    coverage: run.coverage_json ?? {},
    metrics: run.metrics_json ?? {},
    retries: run.retries_json ?? [],
    fallbacks: run.fallbacks_json ?? [],
    replay,
    rollout: run.policy_decision_json?.rollout ?? null,
    started_at: iso(run.started_at),
    semantic_progress_at: iso(run.semantic_progress_at),
    cancel_requested_at: iso(run.cancel_requested_at),
    completed_at: iso(run.completed_at),
    created_at: iso(run.created_at),
    updated_at: iso(run.updated_at),
    ...(events ? { events: events.map(serializeToolBrokerEvent) } : {}),
  }
}

function summaryDate(value: Date | string | null | undefined): string | null {
  return iso(value)
}

export function buildToolBrokerRolloutSummary(input: {
  capabilities: any[]
  scorecards: any[]
  evalRuns: any[]
}) {
  const scorecardsByCapability = new Map<string, any>()
  for (const scorecard of input.scorecards) {
    const key = `${scorecard.capability_id}\u0000${scorecard.capability_version}`
    if (!scorecardsByCapability.has(key)) scorecardsByCapability.set(key, scorecard)
  }
  const evalsByCapability = new Map<string, any[]>()
  for (const run of input.evalRuns) {
    const key = `${run.capability_id}\u0000${run.capability_version}`
    const existing = evalsByCapability.get(key) ?? []
    existing.push(run)
    evalsByCapability.set(key, existing)
  }

  return input.capabilities
    .map((capability) => {
      const card = capability.card ?? {}
      const key = `${card.id}\u0000${card.version}`
      const evals = evalsByCapability.get(key) ?? []
      const latestFor = (mode: string) => evals.find((run) => run.mode === mode) ?? null
      const summaryEval = (run: any | null) =>
        run
          ? {
              id: run.id,
              mode: run.mode,
              status: run.status,
              verdict: run.verdict ?? null,
              broker_run_id: run.broker_run_id ?? null,
              created_at: summaryDate(run.created_at),
              completed_at: summaryDate(run.completed_at),
            }
          : null
      const scorecard = scorecardsByCapability.get(key) ?? null
      return {
        capability: {
          id: card.id,
          version: card.version,
          provider: card.provider,
          adapter_id: card.adapter?.id ?? null,
          adapter_version: card.adapter?.version ?? null,
          available: capability.available === true,
          unavailable_reason: capability.unavailable_reason ?? null,
          connection: capability.connection
            ? {
                id: capability.connection.id,
                display_name: capability.connection.display_name,
                status: capability.connection.status,
              }
            : null,
          resource: capability.resource
            ? {
                id: capability.resource.id,
                resource_key: capability.resource.resource_key,
                display_name: capability.resource.display_name,
              }
            : null,
        },
        rollout: capability.rollout ?? null,
        latest_scorecard: scorecard
          ? {
              id: scorecard.id,
              status: scorecard.status,
              sample_size: Number(scorecard.sample_size),
              critical_regression_count: Number(scorecard.critical_regression_count),
              created_at: summaryDate(scorecard.created_at),
            }
          : null,
        latest_shadow: summaryEval(latestFor('shadow')),
        latest_live_smoke: summaryEval(latestFor('live_smoke')),
      }
    })
    .sort((left, right) => {
      const leftKey = `${left.capability.provider}\u0000${left.capability.id}`
      const rightKey = `${right.capability.provider}\u0000${right.capability.id}`
      return leftKey.localeCompare(rightKey)
    })
}

export async function toolBrokerRoutes(fastify: FastifyInstance): Promise<void> {
  fastify.get(
    '/api/tool-broker/capabilities',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })

      const db = getDatabase()
      const service = new CapabilityGraphSnapshotService(db as any)
      const [snapshot, readiness] = await Promise.all([
        service.getCurrentSnapshot(tenantId),
        getToolBrokerConnectorReadiness(db as any),
      ])
      return reply.send({
        enabled: readiness.ready,
        readiness,
        ...snapshot.manifest,
        snapshot_ref: snapshot.reference,
      })
    }
  )

  fastify.get('/api/tool-broker/rollout', { preHandler: [requireAuth] }, async (request, reply) => {
    const tenantId = request.tenantId || request.user?.tenant_id
    if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
    if (
      !canInspectToolBrokerEvaluations({
        tenantRole: request.tenantRole ?? request.user?.tenant_role ?? null,
        isPlatformAdmin: Boolean(request.isPlatformAdmin),
      })
    ) {
      return reply.status(403).send({
        error: { code: 'FORBIDDEN', message: 'Tenant admin permission is required.' },
      })
    }

    const db = getDatabase()
    const [snapshot, scorecards, evalRuns] = await Promise.all([
      new CapabilityGraphSnapshotService(db as any).getCurrentSnapshot(tenantId),
      new ToolBrokerEvaluationService(db as any).listCapabilityScorecards({ tenantId, limit: 100 }),
      new ToolBrokerEvaluationService(db as any).listEvalRuns({ tenantId, limit: 100 }),
    ])
    return reply.send({
      snapshot_ref: snapshot.reference,
      capabilities: buildToolBrokerRolloutSummary({
        capabilities: snapshot.snapshot.capabilities,
        scorecards,
        evalRuns,
      }),
    })
  })

  fastify.get(
    '/api/tool-broker/rollout/:capabilityId/:capabilityVersion',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { capabilityId, capabilityVersion } = rolloutParamsSchema.parse(request.params)
      const service = new ToolBrokerRolloutService(getDatabase() as any)
      const effective = await service.getEffectiveRollout(tenantId, capabilityId, capabilityVersion)
      return reply.send({ effective })
    }
  )

  fastify.post(
    '/api/tool-broker/rollout/decisions',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      if (
        !canManageToolBrokerRollout({
          tenantRole: request.tenantRole ?? request.user?.tenant_role ?? null,
          isPlatformAdmin: Boolean(request.isPlatformAdmin),
        })
      ) {
        return reply.status(403).send({
          error: { code: 'FORBIDDEN', message: 'Platform admin permission is required.' },
        })
      }

      const body = toolBrokerRolloutDecisionBodySchema.parse(request.body)
      const service = new ToolBrokerRolloutService(getDatabase() as any)
      const result = await service.requestDecision({
        tenantId,
        capabilityId: body.capability_id,
        capabilityVersion: body.capability_version,
        idempotencyKey: body.idempotency_key,
        toStage: body.to_stage,
        reason: body.reason,
        scorecardId: body.scorecard_id ?? null,
        expectedDecisionId: body.expected_decision_id,
        emergencyDisabled: body.emergency_disabled,
        operatorActivationOptIn: body.operator_activation_opt_in,
        decidedBy: request.user?.id ?? null,
      })
      return reply.status(result.decision.decision === 'applied' ? 201 : 409).send(result)
    }
  )

  fastify.get(
    '/api/tool-broker/evaluations/fixtures',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      if (
        !canInspectToolBrokerEvaluations({
          tenantRole: request.tenantRole ?? request.user?.tenant_role ?? null,
          isPlatformAdmin: Boolean(request.isPlatformAdmin),
        })
      ) {
        return reply.status(403).send({
          error: { code: 'FORBIDDEN', message: 'Tenant admin permission is required.' },
        })
      }
      const query = boundedEvaluationListQuerySchema.parse(request.query)
      const service = new ToolBrokerEvaluationService(getDatabase() as any)
      const fixtures = await service.listFixtures({
        tenantId,
        capabilityId: query.capability_id,
        capabilityVersion: query.capability_version,
        limit: query.limit,
        offset: query.offset,
      })
      return reply.send({ fixtures, limit: query.limit, offset: query.offset })
    }
  )

  fastify.get(
    '/api/tool-broker/evaluations/runs',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      if (
        !canInspectToolBrokerEvaluations({
          tenantRole: request.tenantRole ?? request.user?.tenant_role ?? null,
          isPlatformAdmin: Boolean(request.isPlatformAdmin),
        })
      ) {
        return reply.status(403).send({
          error: { code: 'FORBIDDEN', message: 'Tenant admin permission is required.' },
        })
      }
      const query = toolBrokerEvalRunListQuerySchema.parse(request.query)
      const service = new ToolBrokerEvaluationService(getDatabase() as any)
      const runs = await service.listEvalRuns({
        tenantId,
        capabilityId: query.capability_id,
        capabilityVersion: query.capability_version,
        status: query.status,
        mode: query.mode,
        limit: query.limit,
        offset: query.offset,
      })
      return reply.send({ runs, limit: query.limit, offset: query.offset })
    }
  )

  fastify.get(
    '/api/tool-broker/evaluations/runs/:id',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      if (
        !canInspectToolBrokerEvaluations({
          tenantRole: request.tenantRole ?? request.user?.tenant_role ?? null,
          isPlatformAdmin: Boolean(request.isPlatformAdmin),
        })
      ) {
        return reply.status(403).send({
          error: { code: 'FORBIDDEN', message: 'Tenant admin permission is required.' },
        })
      }
      const { id } = evaluationParamsSchema.parse(request.params)
      const service = new ToolBrokerEvaluationService(getDatabase() as any)
      const run = await service.getEvalRun(tenantId, id)
      if (!run) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Evaluation run not found.' },
        })
      }
      const [caseResult, shadowDiff] = await Promise.all([
        service.getCaseResultForRun(tenantId, id),
        service.getShadowDiff(tenantId, id),
      ])
      return reply.send({ run, case_result: caseResult ?? null, shadow_diff: shadowDiff ?? null })
    }
  )

  fastify.get(
    '/api/tool-broker/evaluations/scorecards',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      if (
        !canInspectToolBrokerEvaluations({
          tenantRole: request.tenantRole ?? request.user?.tenant_role ?? null,
          isPlatformAdmin: Boolean(request.isPlatformAdmin),
        })
      ) {
        return reply.status(403).send({
          error: { code: 'FORBIDDEN', message: 'Tenant admin permission is required.' },
        })
      }
      const query = toolBrokerScorecardListQuerySchema.parse(request.query)
      const service = new ToolBrokerEvaluationService(getDatabase() as any)
      const scorecards = await service.listCapabilityScorecards({
        tenantId,
        capabilityId: query.capability_id,
        capabilityVersion: query.capability_version,
        status: query.status,
        limit: query.limit,
        offset: query.offset,
      })
      return reply.send({ scorecards, limit: query.limit, offset: query.offset })
    }
  )

  fastify.get(
    '/api/tool-broker/evaluations/scorecards/:id',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      if (
        !canInspectToolBrokerEvaluations({
          tenantRole: request.tenantRole ?? request.user?.tenant_role ?? null,
          isPlatformAdmin: Boolean(request.isPlatformAdmin),
        })
      ) {
        return reply.status(403).send({
          error: { code: 'FORBIDDEN', message: 'Tenant admin permission is required.' },
        })
      }
      const { id } = evaluationParamsSchema.parse(request.params)
      const service = new ToolBrokerEvaluationService(getDatabase() as any)
      const scorecard = await service.getCapabilityScorecard(tenantId, id)
      if (!scorecard) {
        return reply.status(404).send({
          error: { code: 'NOT_FOUND', message: 'Capability scorecard not found.' },
        })
      }
      return reply.send({ scorecard })
    }
  )

  fastify.get(
    '/api/tool-broker/runs/:id',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = runParamsSchema.parse(request.params)
      const run = await toolBrokerRunService.get(tenantId, id)
      if (
        !run ||
        !canAccessToolBrokerRun(
          {
            userId: request.user?.id,
            tenantRole: request.tenantRole ?? request.user?.tenant_role ?? null,
            isPlatformAdmin: Boolean(request.isPlatformAdmin),
          },
          run
        )
      ) {
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Run not found' } })
      }
      const [events, replay] = await Promise.all([
        toolBrokerRunService.listEvents(tenantId, id),
        toolBrokerRunService.getReplayReadiness(tenantId, id),
      ])
      const detail = serializeToolBrokerRun(run, events, replay)
      if (canReadRunContent(request, run.requested_by)) return reply.send(detail)
      return reply.send({
        ...runDiagnostics(detail, run.error_json),
        retry_count: detail.retries.length,
        fallback_count: detail.fallbacks.length,
        replay: replay && diagnosticFields(replay, ['exact_replay', 'code', 'replay_mode']),
      })
    }
  )

  fastify.post(
    '/api/tool-broker/runs/:id/replay',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = runParamsSchema.parse(request.params)
      const existing = await toolBrokerRunService.get(tenantId, id)
      if (
        !existing ||
        !canAccessToolBrokerRun(
          {
            userId: request.user?.id,
            tenantRole: request.tenantRole ?? request.user?.tenant_role ?? null,
            isPlatformAdmin: Boolean(request.isPlatformAdmin),
          },
          existing
        )
      ) {
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Run not found' } })
      }
      const report = await new ToolBrokerHistoricalReplayService(getDatabase() as any).replay(
        tenantId,
        id
      )
      return reply.status(report.status === 'passed' ? 200 : 409).send({
        replay: canReadRunContent(request, existing.requested_by) ? report : {
          ...diagnosticFields(report, ['schema', 'broker_run_id', 'status', 'code', 'checks']),
          content_restricted: true,
        },
      })
    }
  )

  fastify.post(
    '/api/tool-broker/runs/:id/cancel',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) return reply.status(401).send({ error: 'Unauthorized' })
      const { id } = runParamsSchema.parse(request.params)
      const existing = await toolBrokerRunService.get(tenantId, id)
      if (
        !existing ||
        !canAccessToolBrokerRun(
          {
            userId: request.user?.id,
            tenantRole: request.tenantRole ?? request.user?.tenant_role ?? null,
            isPlatformAdmin: Boolean(request.isPlatformAdmin),
          },
          existing
        )
      ) {
        return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Run not found' } })
      }
      const run = await toolBrokerRunService.requestCancellation(tenantId, id)
      const workPlannerCancellation = await cancelWorkPlannerRunsForBrokerRun({
        tenantId,
        brokerRunId: id,
      })
      const providerAbortRequested = toolBrokerRunAbortRegistry.abort(id)
      const replay = await toolBrokerRunService.getReplayReadiness(tenantId, id)
      const detail = serializeToolBrokerRun(run, undefined, replay)
      return reply.send({
        ...(canReadRunContent(request, existing.requested_by) ? detail : runDiagnostics(detail, existing.error_json)),
        provider_abort_requested: providerAbortRequested,
        workplanner_cancellation: workPlannerCancellation,
      })
    }
  )
}
