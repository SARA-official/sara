import { canReadRunContent, diagnosticEvent, runDiagnostics } from './run-diagnostics'
import { evidenceResearchReadableStatus } from '../workplanner/EvidenceResearchStore'
import { createHash } from 'node:crypto'
import { FastifyInstance } from 'fastify'
import { z } from 'zod'
import {
  KyselyProviderAttemptChainRollupRepository,
  ProviderAttemptChainRollupService,
} from '../ai-runtime/usage/ProviderAttemptChainRollup'
import { getDatabase } from '../config/database'
import { requireAuth } from '../middleware/auth'
import { workspaceCapabilityGranted } from '../middleware/settingsCapabilities'
import { evidenceResearchRunService } from '../services/EvidenceResearchRunService'
import { EvidenceReopenError } from '../workplanner/EvidenceReopen'

const providerAttemptChainRollupService = new ProviderAttemptChainRollupService(
  new KyselyProviderAttemptChainRollupRepository(getDatabase())
)

const runParamsSchema = z.object({
  id: z.string().uuid(),
})

const sourceParamsSchema = z.object({
  id: z.string().uuid(),
  refId: z.string().min(1).max(512),
})

const sourceRevisionSchema = z.object({
  revision: z.string().min(1).max(512),
})

const exportSchema = z.object({
  formats: z
    .array(z.enum(['markdown', 'pdf']))
    .min(1)
    .max(2)
    .default(['markdown', 'pdf']),
})

const coverageGoalSchema = z
  .object({
    coverage_goal: z.enum(['sufficient', 'exhaustive']),
  })
  .strict()

const researchControlAmendSchema = z
  .object({
    schema: z.literal('sara.research-control.v1'),
    requestKey: z.string().min(1).max(200),
    expectedVersion: z.number().int().nonnegative(),
    payload: z
      .object({
        kind: z.literal('amend'),
        scope: z.record(z.string(), z.unknown()),
        explanation: z.string().min(1).max(4_000),
      })
      .strict(),
  })
  .strict()

const researchControlFinishNowSchema = z
  .object({
    schema: z.literal('sara.research-control.v1'),
    requestKey: z.string().min(1).max(200),
    expectedVersion: z.number().int().nonnegative(),
    payload: z.object({ kind: z.literal('finish_now') }).strict(),
  })
  .strict()

const researchControlProvideInputSchema = z
  .object({
    schema: z.literal('sara.research-control.v1'),
    requestKey: z.string().min(1).max(200),
    expectedVersion: z.number().int().nonnegative(),
    payload: z
      .object({
        kind: z.literal('provide_input'),
        inputRequestId: z.string().uuid(),
        text: z
          .string()
          .min(1)
          .max(4_000)
          .refine((value) => value.trim().length > 0),
      })
      .strict(),
  })
  .strict()

const researchControlSchema = z.union([
  researchControlAmendSchema,
  researchControlFinishNowSchema,
  researchControlProvideInputSchema,
])

export function serializeEvidenceResearchRun(
  run: any,
  events?: any[],
  providerUsage?: Awaited<ReturnType<ProviderAttemptChainRollupService['read']>>
) {
  return {
    id: run.id,
    tenant_id: run.tenant_id,
    user_id: run.user_id,
    thread_id: run.thread_id,
    source_message_id: run.source_message_id,
    handoff_message_id: run.handoff_message_id,
    final_message_id: run.final_message_id,
    mode: run.mode,
    question: run.question,
    status: run.status,
    ...(run.persisted_state ? { persisted_state: {
      status: run.persisted_state.status,
      progress_label: run.persisted_state.progress_label,
      updated_at: run.persisted_state.updated_at?.toISOString?.() ?? run.persisted_state.updated_at,
    } } : {}),
    status_message: run.status_message,
    progress_key: run.progress_key,
    progress_label: run.progress_label,
    progress_label_key: run.progress_label_key,
    progress_label_params: run.progress_label_params ?? {},
    workplanner_run_id: run.workplanner_run_id ?? null,
    execution_strategy: run.execution_strategy ?? null,
    coverage_goal: run.coverage_goal ?? null,
    coverage_status: run.coverage_status ?? null,
    control_version: Number.isSafeInteger(run.control_version) ? run.control_version : null,
    input_request: run.input_request ?? null,
    ...(Object.hasOwn(run, 'control_receipt')
      ? { control_receipt: serializeControlReceipt(run.control_receipt, run.id) }
      : {}),
    scope_revision:
      record(run.input_json)._scope_revision === undefined
        ? 0
        : Number.isSafeInteger(record(run.input_json)._scope_revision) &&
            Number(record(run.input_json)._scope_revision) >= 0
          ? Number(record(run.input_json)._scope_revision)
          : null,
    coverage: run.coverage_json ?? run.search_diagnostics_json ?? null,
    ...evidenceResearchReadableStatus(run),
    interim_result: run.interim_result_json ?? null,
    next_cursor: run.next_cursor_json ?? null,
    can_change_coverage_goal:
      run.execution_strategy === 'workplanner_v2' &&
      run.status !== 'cancelled' &&
      run.status !== 'failed',
    sources: Array.isArray(run.sources_json) ? run.sources_json : [],
    caps: run.caps_json ?? null,
    search_diagnostics: run.search_diagnostics_json ?? null,
    provider_usage: providerUsage ?? null,
    report_available: Boolean(run.report_markdown),
    report_note_id: run.report_note_id,
    report_pdf_asset_id: run.report_pdf_asset_id,
    started_at: run.started_at?.toISOString?.() ?? run.started_at ?? null,
    completed_at: run.completed_at?.toISOString?.() ?? run.completed_at ?? null,
    cancelled_at: run.cancelled_at?.toISOString?.() ?? run.cancelled_at ?? null,
    created_at: run.created_at?.toISOString?.() ?? run.created_at,
    updated_at: run.updated_at?.toISOString?.() ?? run.updated_at,
    ...(events ? { events: events.map(serializeEvent) } : {}),
  }
}

function researchResponse(request: import('fastify').FastifyRequest, run: any, events?: any[],
  usage?: Parameters<typeof serializeEvidenceResearchRun>[2]) {
  const detail = serializeEvidenceResearchRun(run, events, usage)
  if (canReadRunContent(request, run.user_id)) return detail
  return {
    ...runDiagnostics(detail, run.error_json),
    tenant_id: detail.tenant_id,
    user_id: detail.user_id,
    question: '',
    sources: [],
    source_count: detail.sources.length,
    report_available: false,
    input_request: null,
    progress_label: null,
    progress_key: null,
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function serializeControlReceipt(value: unknown, runId: string) {
  const receipt = record(value)
  const expectedVersion = receipt.expectedVersion
  const acceptedVersion = receipt.acceptedVersion
  if (
    receipt.operationId !== runId ||
    typeof receipt.commandId !== 'string' ||
    !receipt.commandId.trim() ||
    (receipt.kind !== 'finish_now' && receipt.kind !== 'provide_input') ||
    receipt.state !== 'applied' ||
    typeof receipt.requestKey !== 'string' ||
    !receipt.requestKey.trim() ||
    !Number.isSafeInteger(expectedVersion) ||
    (expectedVersion as number) < 0 ||
    !Number.isSafeInteger(acceptedVersion) ||
    acceptedVersion !== (expectedVersion as number) + 1
  ) {
    return null
  }
  return {
    commandId: receipt.commandId,
    kind: receipt.kind,
    state: 'applied' as const,
    expectedVersion: expectedVersion as number,
    acceptedVersion: acceptedVersion as number,
    requestKey: receipt.requestKey,
  }
}

function serializeEvent(event: any) {
  return {
    id: event.id,
    run_id: event.run_id,
    event_type: event.event_type,
    progress_key: event.progress_key,
    label: event.label,
    label_key: event.label_key,
    label_params: event.label_params ?? {},
    status: event.status,
    detail: event.detail,
    payload: event.payload_json ?? {},
    created_at: event.created_at?.toISOString?.() ?? event.created_at,
  }
}

export function evidenceResearchRunAccessGranted(request: any, runOwnerId: string | null): boolean {
  const userId = request.user?.id
  if (!userId) return false
  return runOwnerId === userId || workspaceCapabilityGranted(request, 'workspace.ai_runtime.manage')
}

export function evidenceResearchCancelRequestKey(
  operationId: string,
  idempotencyHeader: unknown,
  requestId: string
): string {
  const supplied = typeof idempotencyHeader === 'string' ? idempotencyHeader.trim() : ''
  const nonce = supplied || requestId
  const stableNonce = nonce.length <= 128 ? nonce : createHash('sha256').update(nonce).digest('hex')
  return `evidence-research-cancel:${operationId}:${stableNonce}`
}

export function evidenceResearchAmendRequestKey(operationId: string, requestKey: string): string {
  const nonce = requestKey.trim()
  const stableNonce = nonce.length <= 128 ? nonce : createHash('sha256').update(nonce).digest('hex')
  return `evidence-research-amend:${operationId}:${stableNonce}`
}

export function evidenceResearchFinishNowRequestKey(
  operationId: string,
  requestKey: string
): string {
  const nonce = requestKey.trim()
  const stableNonce = nonce.length <= 128 ? nonce : createHash('sha256').update(nonce).digest('hex')
  return `evidence-research-finish-now:${operationId}:${stableNonce}`
}

export function evidenceResearchProvideInputRequestKey(
  operationId: string,
  requestKey: string
): string {
  const nonce = requestKey.trim()
  const stableNonce = nonce.length <= 128 ? nonce : createHash('sha256').update(nonce).digest('hex')
  return `evidence-research-provide-input:${operationId}:${stableNonce}`
}

async function authorizedRun(request: any, reply: any, tenantId: string, runId: string) {
  const userId = request.user?.id
  if (!userId) {
    reply.status(401).send({ error: 'Unauthorized' })
    return null
  }
  const run = await evidenceResearchRunService.getRun(tenantId, runId, { readOnly: true })
  if (!run) {
    reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Run not found' } })
    return null
  }
  if (!evidenceResearchRunAccessGranted(request, run.user_id)) {
    reply.status(403).send({
      error: {
        code: 'EVIDENCE_RESEARCH_ACCESS_DENIED',
        message: 'Run ownership or Evidence Research management capability is required.',
      },
    })
    return null
  }
  return run
}

export async function evidenceResearchRoutes(fastify: FastifyInstance) {
  fastify.get(
    '/api/evidence-research/runs/:id',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const { id } = runParamsSchema.parse(request.params)
      const run = await authorizedRun(request, reply, tenantId, id)
      if (!run) return
      const [events, providerUsage] = await Promise.all([
        evidenceResearchRunService.listEvents(tenantId, id),
        providerAttemptChainRollupService.read({
          tenantId,
          evidenceResearchRunId: id,
        }),
      ])
      return reply
        .header('Cache-Control', 'private, no-store')
        .send(researchResponse(request, run, events, providerUsage))
    }
  )

  fastify.get(
    '/api/evidence-research/runs/:id/events',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const { id } = runParamsSchema.parse(request.params)
      const run = await authorizedRun(request, reply, tenantId, id)
      if (!run) return
      const events = await evidenceResearchRunService.listEvents(tenantId, id)
      return reply.send(canReadRunContent(request, run.user_id)
        ? { events: events.map(serializeEvent) }
        : { events: events.map(diagnosticEvent), content_restricted: true })
    }
  )

  fastify.get(
    '/api/evidence-research/runs/:id/sources/:refId',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const actorId = request.user?.id
      if (!tenantId || !actorId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const { id, refId } = sourceParamsSchema.parse(request.params)
      const { revision } = sourceRevisionSchema.parse(request.query)
      try {
        const reopened = await evidenceResearchRunService.reopenPersistedEvidence({
          tenantId,
          actorId,
          runId: id,
          refId: decodeURIComponent(refId),
          revision,
        })
        return reply.header('Cache-Control', 'private, no-store').send({
          ref: decodeURIComponent(refId),
          revision: reopened.revision,
          source_scope: reopened.sourceScope,
          backing: reopened.backing,
          complete: reopened.complete,
          limitations: reopened.limitations,
          content_base64: Buffer.from(reopened.bytes).toString('base64'),
        })
      } catch (error) {
        if (error instanceof EvidenceReopenError) {
          const status =
            error.code === 'EVIDENCE_NOT_ACCESSIBLE'
              ? 403
              : error.code === 'ORIGINAL_UNAVAILABLE'
                ? 410
                : 409
          return reply.status(status).send({
            error: {
              code: error.code,
              ...(error.newerRevisionReadable ? { newer_revision_readable: true } : {}),
            },
          })
        }
        throw error
      }
    }
  )

  fastify.post(
    '/api/evidence-research/runs/:id/coverage',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      if (!tenantId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const { id } = runParamsSchema.parse(request.params)
      const authorized = await authorizedRun(request, reply, tenantId, id)
      if (!authorized) return
      const body = coverageGoalSchema.parse(request.body || {})
      try {
        const run = await evidenceResearchRunService.changeCoverageGoal({
          tenantId,
          runId: id,
          coverageGoal: body.coverage_goal,
          authorizeCurrentOwner: (ownerId) => evidenceResearchRunAccessGranted(request, ownerId),
        })
        if (!run) {
          return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Run not found' } })
        }
        return reply.send(researchResponse(request, run))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (message === 'EVIDENCE_RESEARCH_COVERAGE_ACCESS_REVOKED') {
          return reply.status(403).send({
            error: {
              code: 'EVIDENCE_RESEARCH_ACCESS_DENIED',
              message: 'Run ownership or Evidence Research management capability is required.',
            },
          })
        }
        return reply.status(409).send({ error: { code: 'COVERAGE_GOAL_CHANGE_REJECTED', ...(canReadRunContent(request, authorized.user_id) && { message }) } })
      }
    }
  )

  fastify.post(
    '/api/evidence-research/runs/:id/control',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const actorId = request.user?.id
      if (!tenantId || !actorId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const { id } = runParamsSchema.parse(request.params)
      const authorized = await authorizedRun(request, reply, tenantId, id)
      if (!authorized) return
      const body = researchControlSchema.parse(request.body || {})
      try {
        const result =
          body.payload.kind === 'finish_now'
            ? await evidenceResearchRunService.finishNow({
                tenantId,
                runId: id,
                actorId,
                requestKey: evidenceResearchFinishNowRequestKey(id, body.requestKey),
                expectedVersion: body.expectedVersion,
                authorizeCurrentOwner: (ownerId) =>
                  evidenceResearchRunAccessGranted(request, ownerId),
              })
            : body.payload.kind === 'provide_input'
              ? await evidenceResearchRunService.provideInput({
                  tenantId,
                  runId: id,
                  actorId,
                  requestKey: evidenceResearchProvideInputRequestKey(id, body.requestKey),
                  expectedVersion: body.expectedVersion,
                  inputRequestId: body.payload.inputRequestId,
                  text: body.payload.text,
                  authorizeCurrentOwner: (ownerId) =>
                    evidenceResearchRunAccessGranted(request, ownerId),
                })
              : {
                  run: await evidenceResearchRunService.amendScope({
                    tenantId,
                    runId: id,
                    actorId,
                    requestKey: evidenceResearchAmendRequestKey(id, body.requestKey),
                    expectedVersion: body.expectedVersion,
                    scope: body.payload.scope,
                    explanation: body.payload.explanation,
                    authorizeCurrentOwner: (ownerId) =>
                      evidenceResearchRunAccessGranted(request, ownerId),
                  }),
                  receipt: null,
                }
        if (!result || !result.run) {
          return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Run not found' } })
        }
        const controlReceipt = result.receipt
        return reply.send({
          ...researchResponse(request, result.run),
          ...(controlReceipt
            ? {
                control_receipt: {
                  commandId: controlReceipt.commandId,
                  kind: controlReceipt.kind,
                  state: controlReceipt.state,
                  expectedVersion: controlReceipt.expectedVersion,
                  acceptedVersion: controlReceipt.acceptedVersion,
                  requestKey: controlReceipt.requestKey,
                },
              }
            : {}),
        })
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (
          message === 'EVIDENCE_RESEARCH_AMEND_CONTROL_NOT_AUTHORIZED' ||
          message === 'EVIDENCE_RESEARCH_FINISH_NOW_CONTROL_NOT_AUTHORIZED' ||
          message === 'EVIDENCE_RESEARCH_PROVIDE_INPUT_CONTROL_NOT_AUTHORIZED'
        ) {
          return reply.status(403).send({
            error: {
              code: 'EVIDENCE_RESEARCH_ACCESS_DENIED',
              message: 'Run ownership or Evidence Research management capability is required.',
            },
          })
        }
        if (message.startsWith('EVIDENCE_RESEARCH_AMEND_')) {
          return reply.status(409).send({
            error: { code: message.slice('EVIDENCE_RESEARCH_AMEND_'.length) },
          })
        }
        if (message.startsWith('EVIDENCE_RESEARCH_FINISH_NOW_')) {
          return reply.status(409).send({
            error: { code: message.slice('EVIDENCE_RESEARCH_FINISH_NOW_'.length) },
          })
        }
        if (message.startsWith('EVIDENCE_RESEARCH_PROVIDE_INPUT_')) {
          return reply.status(409).send({
            error: { code: message.slice('EVIDENCE_RESEARCH_PROVIDE_INPUT_'.length) },
          })
        }
        throw error
      }
    }
  )

  fastify.post(
    '/api/evidence-research/runs/:id/cancel',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const actorId = request.user?.id
      if (!tenantId || !actorId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const { id } = runParamsSchema.parse(request.params)
      const authorized = await authorizedRun(request, reply, tenantId, id)
      if (!authorized) return
      try {
        const run = await evidenceResearchRunService.cancel({
          tenantId,
          runId: id,
          actorId,
          requestKey: evidenceResearchCancelRequestKey(
            id,
            request.headers['idempotency-key'],
            request.id
          ),
          authorizeCurrentOwner: (ownerId) => evidenceResearchRunAccessGranted(request, ownerId),
        })
        if (!run) {
          return reply.status(404).send({ error: { code: 'NOT_FOUND', message: 'Run not found' } })
        }
        return reply.send(researchResponse(request, run))
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        if (message === 'EVIDENCE_RESEARCH_CANCEL_ACCESS_REVOKED') {
          return reply.status(403).send({
            error: {
              code: 'EVIDENCE_RESEARCH_ACCESS_DENIED',
              message: 'Run ownership or Evidence Research management capability is required.',
            },
          })
        }
        if (message.startsWith('EVIDENCE_RESEARCH_CANCEL_')) {
          return reply.status(409).send({
            error: { code: message.slice('EVIDENCE_RESEARCH_CANCEL_'.length) },
          })
        }
        throw error
      }
    }
  )

  fastify.post(
    '/api/evidence-research/runs/:id/exports',
    { preHandler: [requireAuth] },
    async (request, reply) => {
      const tenantId = request.tenantId || request.user?.tenant_id
      const userId = request.user?.id
      if (!tenantId || !userId) {
        return reply.status(401).send({ error: 'Unauthorized' })
      }
      const { id } = runParamsSchema.parse(request.params)
      const authorized = await authorizedRun(request, reply, tenantId, id)
      if (!authorized) return
      if (!canReadRunContent(request, authorized.user_id)) {
        return reply.status(403).send({ error: { code: 'EVIDENCE_RESEARCH_ACCESS_DENIED' } })
      }
      const body = exportSchema.parse(request.body || {})
      try {
        const report = await evidenceResearchRunService.createExport({
          tenantId,
          userId,
          runId: id,
          formats: body.formats,
        })
        return reply.send(report)
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        const status = /not found/i.test(message) ? 404 : 400
        return reply.status(status).send({ error: { code: 'EXPORT_FAILED', message } })
      }
    }
  )
}
