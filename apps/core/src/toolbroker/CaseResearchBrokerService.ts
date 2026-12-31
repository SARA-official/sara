import { createHash, randomUUID } from 'node:crypto'
import type { Kysely } from 'kysely'

import { getDatabase } from '../config/database'
import { getWorkPlannerQueue } from '../queues'
import { EvidenceDossierService } from '../services/evidence/EvidenceDossierService'
import { redactSensitiveErrorMessage } from '../services/logging/SensitiveLogRedaction'
import {
  buildCaseResearchPlan,
  CASE_RESEARCH_CAPABILITY_ID,
  CASE_RESEARCH_CAPABILITY_VERSION,
  type CaseResearchPlanInput,
} from '../workplanner/CaseResearchPlanBuilder'
import { WorkPlannerService } from '../workplanner/WorkPlannerService'
import {
  enqueueWorkPlannerQueueJob,
  type WorkPlannerQueueLike,
} from '../workplanner/WorkPlannerQueueTransport'
import type { WorkPlannerRunSnapshot } from '../workplanner/types'
import {
  ToolBrokerRolloutService,
  toToolBrokerRolloutPolicyEvidence,
} from './rollout/ToolBrokerRolloutService'
import { ToolBrokerError } from './errors/ToolBrokerError'
import { toolBrokerRereadNotice, type ToolBrokerRereadNotice } from './ToolBrokerFreshReplay'
import { ToolBrokerRunService } from './ToolBrokerRunService'

export const CASE_RESEARCH_ADAPTER_ID = 'sara.prepared-evidence.case-research'
export const CASE_RESEARCH_ADAPTER_VERSION = '1.0.0'
export const CASE_RESEARCH_RESULT_SCHEMA = 'sara.toolbroker.case-research.v1'
export const TOOL_BROKER_BACKGROUND_HANDOFF_SCHEMA = 'sara.toolbroker.background-handoff.v1'
export const CASE_RESEARCH_REREAD_SCHEMA = 'sara.toolbroker.case-research-reread.v1'

const CASE_RESEARCH_REPLAY_UNAVAILABLE_MESSAGE =
  'The persisted case-research result is unavailable in this execution context; this does not mean the result was empty. Request a fresh case-research run.'

export interface CaseResearchRereadMetadata {
  schema: typeof CASE_RESEARCH_REREAD_SCHEMA
  root_broker_run_id: string
  prior_broker_run_id: string
  generation: number
  re_read_at: string
  stored_result_reused: false
}

export type CaseResearchRereadDisclosure = ToolBrokerRereadNotice

export interface ExecuteCaseResearchInput extends CaseResearchPlanInput {
  tenantId: string
  requestedBy?: string | null
  agentSessionId?: string | null
  agentSessionRunId?: string | null
  idempotencyKey?: string | null
  surface?: 'chat' | 'task' | 'chore' | 'api' | 'worker'
  shouldCancel?: () => Promise<boolean>
  onProgress?: (event: { progressKey: string; label: string }) => Promise<void> | void
  /**
   * Chat callers may transfer durable execution to WorkPlanner. Other surfaces
   * retain the bounded inline path until they adopt the same handoff contract.
   */
  background?: boolean
}

export interface ExecuteCaseResearchOutput {
  schema: typeof CASE_RESEARCH_RESULT_SCHEMA
  broker_run_id: string
  workplanner_run_id: string
  trace_id: string
  status: WorkPlannerRunSnapshot['status']
  dossier_ref: string | null
  dossier_status: string | null
  coverage: Record<string, unknown>
  limitations: string[]
  replayed: boolean
  fresh_reexecution?: CaseResearchRereadDisclosure
  background_handoff?: {
    schema: typeof TOOL_BROKER_BACKGROUND_HANDOFF_SCHEMA
    broker_run_id: string
    workplanner_run_id: string
    state: 'queued'
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function parseCaseResearchRereadMetadata(value: unknown): CaseResearchRereadMetadata | null {
  const candidate = record(record(value).case_research_reread)
  if (
    candidate.schema !== CASE_RESEARCH_REREAD_SCHEMA ||
    typeof candidate.root_broker_run_id !== 'string' ||
    !candidate.root_broker_run_id ||
    typeof candidate.prior_broker_run_id !== 'string' ||
    !candidate.prior_broker_run_id ||
    typeof candidate.generation !== 'number' ||
    !Number.isSafeInteger(candidate.generation) ||
    candidate.generation < 1 ||
    typeof candidate.re_read_at !== 'string' ||
    !Number.isFinite(new Date(candidate.re_read_at).getTime()) ||
    new Date(candidate.re_read_at).toISOString() !== candidate.re_read_at ||
    candidate.stored_result_reused !== false
  ) {
    return null
  }
  return {
    schema: CASE_RESEARCH_REREAD_SCHEMA,
    root_broker_run_id: candidate.root_broker_run_id,
    prior_broker_run_id: candidate.prior_broker_run_id,
    generation: candidate.generation,
    re_read_at: candidate.re_read_at,
    stored_result_reused: false,
  }
}

export function caseResearchRereadDisclosure(
  metadata: CaseResearchRereadMetadata
): CaseResearchRereadDisclosure {
  return toolBrokerRereadNotice(metadata.re_read_at)
}

function rereadIdempotencyKey(input: {
  rootBrokerRunId: string
  requestedBy: string | null
  agentSessionRunId: string | null
  generation: number
}): string {
  const identity = JSON.stringify({
    root_broker_run_id: input.rootBrokerRunId,
    requested_by: input.requestedBy,
    server_run_lineage: input.agentSessionRunId
      ? { kind: 'agent_session_run', run_id: input.agentSessionRunId }
      : null,
    generation: input.generation,
  })
  return `toolbroker:case-reread:${createHash('sha256').update(identity).digest('hex')}`
}

function stableIdempotencyKey(input: ExecuteCaseResearchInput): string {
  if (input.idempotencyKey?.trim()) return input.idempotencyKey.trim()
  const stable = JSON.stringify({
    session_run_id: input.agentSessionRunId ?? randomUUID(),
    capability: CASE_RESEARCH_CAPABILITY_ID,
    goal: input.goal,
    start_refs: input.start_refs,
    claims: input.claims,
    budget_profile: input.budget_profile ?? 'deep',
    include_visual_verification: Boolean(input.include_visual_verification),
  })
  return `toolbroker:${createHash('sha256').update(stable).digest('hex')}`
}

function failurePayload(error: unknown): Record<string, unknown> {
  if (error instanceof ToolBrokerError) return error.toJSON()
  const source = error instanceof Error ? error : new Error(String(error))
  return {
    code: 'CASE_RESEARCH_FAILED',
    message: redactSensitiveErrorMessage(source),
    retryable: false,
  }
}

function stringValue(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function hasExactAgentRunLineage(
  run: Record<string, any>,
  input: Pick<ExecuteCaseResearchInput, 'agentSessionRunId'>
): boolean {
  const expectedRunId = input.agentSessionRunId ?? null
  if ((run.agent_session_run_id ?? null) !== expectedRunId) {
    return false
  }
  const storedLineage = record(run.execution_snapshot_json).server_run_lineage
  if (!expectedRunId) return storedLineage === undefined || storedLineage === null
  const lineage = record(storedLineage)
  return (
    lineage.schema === 'sara.toolbroker.server-run-lineage.v1' &&
    lineage.kind === 'agent_session_run' &&
    lineage.run_id === expectedRunId
  )
}

function caseResearchIntent(input: ExecuteCaseResearchInput): Record<string, unknown> {
  return {
    case_type: 'forensic_evidence',
    start_refs: input.start_refs,
    claim_keys: input.claims.map((claim) => claim.claim_key),
    budget_profile: input.budget_profile ?? 'deep',
    include_visual_verification: Boolean(input.include_visual_verification),
  }
}

export class CaseResearchBrokerService {
  private readonly db: Kysely<any>
  private readonly planner: WorkPlannerService
  private readonly runs: ToolBrokerRunService
  private readonly rollout: Pick<ToolBrokerRolloutService, 'assertExecutionAllowed'>
  private readonly dossiers: Pick<EvidenceDossierService, 'discardCancelledRunArtifact'>
  private readonly workPlannerQueue: WorkPlannerQueueLike | null

  constructor(
    db: Kysely<any> = getDatabase() as any,
    planner?: WorkPlannerService,
    runs?: ToolBrokerRunService,
    rollout?: Pick<ToolBrokerRolloutService, 'assertExecutionAllowed'>,
    dossiers?: Pick<EvidenceDossierService, 'discardCancelledRunArtifact'>,
    workPlannerQueue?: WorkPlannerQueueLike,
    private readonly clock: () => Date = () => new Date()
  ) {
    this.db = db
    this.planner = planner ?? new WorkPlannerService(db as any)
    this.runs = runs ?? new ToolBrokerRunService(db)
    this.rollout = rollout ?? new ToolBrokerRolloutService(db)
    this.dossiers = dossiers ?? new EvidenceDossierService(db)
    this.workPlannerQueue = workPlannerQueue ?? null
  }

  async research(input: ExecuteCaseResearchInput): Promise<ExecuteCaseResearchOutput> {
    const effectiveRollout = await this.rollout.assertExecutionAllowed(
      input.tenantId,
      CASE_RESEARCH_CAPABILITY_ID,
      CASE_RESEARCH_CAPABILITY_VERSION
    )
    const plan = buildCaseResearchPlan(input)
    const intent = caseResearchIntent(input)
    const createRun = (createInput: {
      idempotencyKey: string
      reread: CaseResearchRereadMetadata | null
      initialStatus?: 'planning'
    }) =>
      this.runs.createOrReplay({
        tenantId: input.tenantId,
        requestedBy: input.requestedBy ?? null,
        agentSessionId: input.agentSessionId ?? null,
        agentSessionRunId: input.agentSessionRunId ?? null,
        idempotencyKey: createInput.idempotencyKey,
        surface: input.surface ?? 'chat',
        capabilityId: CASE_RESEARCH_CAPABILITY_ID,
        capabilityVersion: CASE_RESEARCH_CAPABILITY_VERSION,
        adapterKey: CASE_RESEARCH_ADAPTER_ID,
        adapterVersion: CASE_RESEARCH_ADAPTER_VERSION,
        normalizedSchemaVersion: CASE_RESEARCH_RESULT_SCHEMA,
        executionSnapshot: createInput.reread
          ? { case_research_reread: createInput.reread }
          : undefined,
        intent,
        plan: {
          strategy: 'exact_source_refs_to_durable_evidence_dossier',
          workplanner_plan_version: plan.version,
          raw_bodies_included: false,
          file_bytes_accessed: false,
        },
        policyDecision: {
          decision: 'read_allowed',
          mutation_allowed: false,
          rollout: toToolBrokerRolloutPolicyEvidence(effectiveRollout),
        },
        ...(createInput.initialStatus
          ? {
              initialStatus: createInput.initialStatus,
              initialStatusMessage: 'Building a fresh exact-reference evidence plan.',
            }
          : {}),
      })

    const initial = await createRun({
      idempotencyKey: stableIdempotencyKey(input),
      reread: null,
    })
    let brokerRun = initial.run
    let brokerFresh = initial.fresh
    let reread = parseCaseResearchRereadMetadata(brokerRun.execution_snapshot_json)
    const rootBrokerRunId = reread?.root_broker_run_id ?? brokerRun.id
    let freshKeyAttempts = reread ? 1 : 0

    for (;;) {
      const requesterMatches = (brokerRun.requested_by ?? null) === (input.requestedBy ?? null)
      const headlessLineageMatches =
        (input.requestedBy ?? null) !== null || hasExactAgentRunLineage(brokerRun, input)
      if (!requesterMatches || !headlessLineageMatches) {
        throw new ToolBrokerError({
          code: 'RESOURCE_UNAVAILABLE',
          message: CASE_RESEARCH_REPLAY_UNAVAILABLE_MESSAGE,
          retryable: false,
          entity: 'evidence_dossier',
          safe_details: { replay_unavailable: true, fresh_run_required: true },
        })
      }
      if (
        (brokerRun.status === 'completed' || brokerRun.status === 'partial') &&
        brokerRun.result_json
      ) {
        const persistedResultRequest = {
          tenantId: input.tenantId,
          runId: brokerRun.id,
          requestedBy: input.requestedBy ?? null,
          serverRunLineage: input.agentSessionRunId
            ? ({ kind: 'agent_session_run', runId: input.agentSessionRunId } as const)
            : null,
          binding: {
            capability_id: CASE_RESEARCH_CAPABILITY_ID,
            capability_version: CASE_RESEARCH_CAPABILITY_VERSION,
            adapter_key: CASE_RESEARCH_ADAPTER_ID,
            adapter_version: CASE_RESEARCH_ADAPTER_VERSION,
            normalized_schema_version: CASE_RESEARCH_RESULT_SCHEMA,
            intent,
          },
        }
        const resolved = await this.runs.resolvePersistedResult(persistedResultRequest)
        if (resolved && typeof resolved === 'object' && !Array.isArray(resolved)) {
          const durable = resolved as Record<string, unknown>
          return {
            schema: CASE_RESEARCH_RESULT_SCHEMA,
            broker_run_id: brokerRun.id,
            workplanner_run_id: stringValue(durable.workplanner_run_id) ?? '',
            trace_id: brokerRun.trace_id,
            status: (stringValue(durable.status) ??
              brokerRun.status) as WorkPlannerRunSnapshot['status'],
            dossier_ref: stringValue(durable.dossier_ref),
            dossier_status: stringValue(durable.dossier_status),
            coverage: (durable.coverage as Record<string, unknown>) ?? {},
            limitations: Array.isArray(durable.limitations)
              ? durable.limitations.filter((item): item is string => typeof item === 'string')
              : [],
            replayed: true,
            ...(reread ? { fresh_reexecution: caseResearchRereadDisclosure(reread) } : {}),
          }
        }
      }

      const needsFreshRun = brokerRun.status === 'completed' || brokerRun.status === 'partial'
      if (!needsFreshRun) break
      const retryAfterStaleDeterministicClaim = freshKeyAttempts === 1 && !brokerFresh
      if (freshKeyAttempts > 1 || (freshKeyAttempts === 1 && !retryAfterStaleDeterministicClaim)) {
        throw new ToolBrokerError({
          code: 'RESOURCE_UNAVAILABLE',
          message: CASE_RESEARCH_REPLAY_UNAVAILABLE_MESSAGE,
          retryable: true,
          entity: 'evidence_dossier',
          safe_details: { replay_unavailable: true, fresh_run_required: true },
        })
      }
      if ((input.requestedBy ?? null) === null && !input.agentSessionRunId) {
        throw new ToolBrokerError({
          code: 'RESOURCE_UNAVAILABLE',
          message: CASE_RESEARCH_REPLAY_UNAVAILABLE_MESSAGE,
          retryable: false,
          entity: 'evidence_dossier',
          safe_details: {
            broker_run_id: brokerRun.id,
            replay_unavailable: true,
            fresh_run_required: true,
            server_run_lineage_required: true,
          },
        })
      }
      const freshMetadata: CaseResearchRereadMetadata = {
        schema: CASE_RESEARCH_REREAD_SCHEMA,
        root_broker_run_id: rootBrokerRunId,
        prior_broker_run_id: brokerRun.id,
        generation: 1,
        re_read_at: this.clock().toISOString(),
        stored_result_reused: false,
      }
      const boundedKey = rereadIdempotencyKey({
        rootBrokerRunId,
        requestedBy: input.requestedBy ?? null,
        agentSessionRunId: input.agentSessionRunId ?? null,
        generation: 1,
      })
      const selected = await createRun({
        idempotencyKey: retryAfterStaleDeterministicClaim
          ? `${boundedKey}:${randomUUID()}`
          : boundedKey,
        reread: freshMetadata,
        initialStatus: 'planning',
      })
      brokerRun = selected.run
      brokerFresh = selected.fresh
      freshKeyAttempts += 1
      reread = parseCaseResearchRereadMetadata(brokerRun.execution_snapshot_json) ?? freshMetadata
    }
    const rereadDisclosure = reread ? caseResearchRereadDisclosure(reread) : null
    const resumable = brokerRun.status === 'planning' || brokerRun.status === 'executing'
    if (brokerRun.status === 'created' && !brokerFresh) {
      throw new ToolBrokerError({
        code: 'RUN_ALREADY_ACTIVE',
        message: 'The idempotent case-research run is being initialized.',
        retryable: true,
        entity: 'evidence_dossier',
        safe_details: { broker_run_id: brokerRun.id, status: brokerRun.status },
      })
    }
    if (brokerRun.status !== 'created' && !resumable) {
      throw new ToolBrokerError({
        code:
          brokerRun.status === 'failed' ||
          brokerRun.status === 'cancelled' ||
          brokerRun.status === 'timed_out'
            ? 'PRIOR_RUN_TERMINAL'
            : 'RUN_ALREADY_ACTIVE',
        message: `The idempotent case-research run is ${brokerRun.status}.`,
        retryable: false,
        entity: 'evidence_dossier',
        safe_details: { broker_run_id: brokerRun.id, status: brokerRun.status },
      })
    }

    let plannerRunId: string | null = null
    try {
      if (brokerRun.status === 'created') {
        await this.runs.transition({
          tenantId: input.tenantId,
          runId: brokerRun.id,
          from: ['created'],
          to: 'planning',
          statusMessage: 'Building an exact-reference evidence plan.',
        })
      }
      await this.progress(
        input,
        brokerRun.id,
        brokerFresh ? 'case.plan.created' : 'case.plan.resumed',
        brokerFresh
          ? 'Planning source-chain verification and evidence claims.'
          : 'Resuming the durable evidence plan.',
        {
          source_ref_count: input.start_refs.length,
          claim_count: input.claims.length,
          resumed: !brokerFresh && resumable,
        }
      )
      await this.throwIfCancelled(input, brokerRun.id, null)
      await this.rollout.assertExecutionAllowed(
        input.tenantId,
        CASE_RESEARCH_CAPABILITY_ID,
        CASE_RESEARCH_CAPABILITY_VERSION
      )

      const plannerRun = await this.planner.createRun({
        tenantId: input.tenantId,
        requestedBy: input.requestedBy ?? null,
        parentBrokerRunId: brokerRun.id,
        idempotencyKey: `case-research:${brokerRun.id}`,
        plan,
      })
      plannerRunId = plannerRun.id
      if (brokerRun.status !== 'executing') {
        await this.runs.transition({
          tenantId: input.tenantId,
          runId: brokerRun.id,
          from: ['planning'],
          to: 'executing',
          statusMessage: 'Tracing sources and validating evidence claims.',
        })
      }

      await this.rollout.assertExecutionAllowed(
        input.tenantId,
        CASE_RESEARCH_CAPABILITY_ID,
        CASE_RESEARCH_CAPABILITY_VERSION
      )
      if (input.background) {
        await enqueueWorkPlannerQueueJob({
          queue: this.workPlannerQueue ?? getWorkPlannerQueue(),
          data: {
            tenant_id: input.tenantId,
            user_id: input.requestedBy ?? null,
            run_id: plannerRun.id,
            trigger: 'start',
            continuation_sequence: 0,
          },
        })
        await this.progress(
          input,
          brokerRun.id,
          'case.plan.queued',
          'Evidence research is queued for durable background execution.',
          { workplanner_run_id: plannerRun.id, execution_mode: 'background' }
        )
        return {
          schema: CASE_RESEARCH_RESULT_SCHEMA,
          broker_run_id: brokerRun.id,
          workplanner_run_id: plannerRun.id,
          trace_id: brokerRun.trace_id,
          status: plannerRun.status,
          dossier_ref: null,
          dossier_status: null,
          coverage: plannerRun.coverage,
          limitations: [
            'The durable evidence plan is still running.',
            ...(rereadDisclosure ? [rereadDisclosure.message] : []),
          ],
          replayed: false,
          ...(rereadDisclosure ? { fresh_reexecution: rereadDisclosure } : {}),
          background_handoff: {
            schema: TOOL_BROKER_BACKGROUND_HANDOFF_SCHEMA,
            broker_run_id: brokerRun.id,
            workplanner_run_id: plannerRun.id,
            state: 'queued',
          },
        }
      }
      let processed = await this.planner.processQueuedRun({
        tenantId: input.tenantId,
        runId: plannerRun.id,
        workerId: `toolbroker:${brokerRun.id}`,
        maxParallelism: 4,
        maxNodesPerInvocation: 16,
        leaseMs: 60_000,
      })
      for (let pass = 1; processed.shouldContinue && pass < 4; pass += 1) {
        await this.throwIfCancelled(input, brokerRun.id, plannerRun.id)
        await this.rollout.assertExecutionAllowed(
          input.tenantId,
          CASE_RESEARCH_CAPABILITY_ID,
          CASE_RESEARCH_CAPABILITY_VERSION
        )
        await this.progress(
          input,
          brokerRun.id,
          'case.plan.progress',
          'Continuing bounded evidence verification.',
          { planner_status: processed.run.status, pass }
        )
        processed = await this.planner.processQueuedRun({
          tenantId: input.tenantId,
          runId: plannerRun.id,
          workerId: `toolbroker:${brokerRun.id}`,
          maxParallelism: 4,
          maxNodesPerInvocation: 16,
          leaseMs: 60_000,
        })
      }
      await this.throwIfCancelled(input, brokerRun.id, plannerRun.id)
      await this.rollout.assertExecutionAllowed(
        input.tenantId,
        CASE_RESEARCH_CAPABILITY_ID,
        CASE_RESEARCH_CAPABILITY_VERSION
      )
      const finalPack = await (this.db as any)
        .selectFrom('workplanner_node')
        .select(['status', 'output_json', 'error_json'])
        .where('tenant_id', '=', input.tenantId)
        .where('run_id', '=', plannerRun.id)
        .where('node_key', '=', 'persist_dossier')
        .executeTakeFirst()
      const output = (finalPack?.output_json ?? {}) as Record<string, unknown>
      const dossierRef = stringValue(output.dossier_ref)
      const dossierStatus = stringValue(output.dossier_status)
      const limitations = [
        ...(processed.run.status !== 'completed'
          ? [
              'The evidence plan did not complete every required step; inspect planner coverage and errors.',
            ]
          : dossierStatus === 'partial'
            ? ['The durable dossier contains explicit evidence or coverage limitations.']
            : []),
        ...(rereadDisclosure ? [rereadDisclosure.message] : []),
      ]
      const result: ExecuteCaseResearchOutput = {
        schema: CASE_RESEARCH_RESULT_SCHEMA,
        broker_run_id: brokerRun.id,
        workplanner_run_id: plannerRun.id,
        trace_id: brokerRun.trace_id,
        status: processed.run.status,
        dossier_ref: dossierRef,
        dossier_status: dossierStatus,
        coverage: processed.run.coverage,
        limitations,
        replayed: false,
        ...(rereadDisclosure ? { fresh_reexecution: rereadDisclosure } : {}),
      }
      const successful = processed.run.status === 'completed' && Boolean(dossierRef)
      const terminal = successful ? 'completed' : 'partial'
      await this.runs.transition({
        tenantId: input.tenantId,
        runId: brokerRun.id,
        from: ['executing'],
        to: terminal,
        statusMessage: successful
          ? 'Evidence dossier completed.'
          : 'Case research ended with explicit coverage limits.',
        result: {
          workplanner_run_id: result.workplanner_run_id,
          status: result.status,
          dossier_ref: result.dossier_ref,
          dossier_status: result.dossier_status,
          coverage: result.coverage,
          limitations: result.limitations,
          ...(result.fresh_reexecution ? { fresh_reexecution: result.fresh_reexecution } : {}),
        },
        coverage: result.coverage,
        metrics: {
          node_count: processed.run.nodes?.length ?? 0,
          dossier_created: Boolean(dossierRef),
        },
      })
      await this.progress(
        input,
        brokerRun.id,
        'case.research.completed',
        successful ? 'Evidence dossier is ready.' : 'Evidence research completed with limitations.',
        { workplanner_status: processed.run.status, dossier_created: Boolean(dossierRef) },
        'terminal',
        terminal
      )
      return result
    } catch (error) {
      const cancelled =
        (error instanceof ToolBrokerError && error.code === 'CANCELLED') ||
        (await this.runs.isCancellationRequested(input.tenantId, brokerRun.id).catch(() => false))
      if (cancelled && plannerRunId) {
        await this.dossiers
          .discardCancelledRunArtifact({
            tenantId: input.tenantId,
            workplannerRunId: plannerRunId,
          })
          .catch(() => undefined)
      }
      if (plannerRunId && error instanceof ToolBrokerError && error.code === 'TOOL_DISABLED') {
        await this.planner.requestCancellation(input.tenantId, plannerRunId).catch(() => undefined)
      }
      const payload = failurePayload(error)
      await this.finalizeFailure(input.tenantId, brokerRun.id, cancelled, payload)
      throw error
    }
  }

  private async throwIfCancelled(
    input: ExecuteCaseResearchInput,
    brokerRunId: string,
    workplannerRunId: string | null
  ): Promise<void> {
    const cancelled =
      (await this.runs.isCancellationRequested(input.tenantId, brokerRunId)) ||
      (input.shouldCancel ? await input.shouldCancel() : false)
    if (!cancelled) return
    if (workplannerRunId) {
      await this.planner.requestCancellation(input.tenantId, workplannerRunId)
    }
    throw new ToolBrokerError({
      code: 'CANCELLED',
      message: 'Case research was cancelled.',
      retryable: false,
      entity: 'evidence_dossier',
    })
  }

  private async progress(
    input: ExecuteCaseResearchInput,
    runId: string,
    eventType: string,
    label: string,
    safeDetail: Record<string, unknown>,
    category: 'semantic_progress' | 'terminal' = 'semantic_progress',
    status = 'running'
  ): Promise<void> {
    try {
      await this.runs.appendEvent({
        tenantId: input.tenantId,
        runId,
        category,
        eventType,
        phase: category === 'terminal' ? status : 'executing',
        status,
        safeDetail,
      })
    } catch {
      // Telemetry cannot invalidate a safe evidence result.
    }
    try {
      await input.onProgress?.({ progressKey: `tool_broker:${runId}:${eventType}`, label })
    } catch {
      // UI progress delivery is best effort.
    }
  }

  private async finalizeFailure(
    tenantId: string,
    runId: string,
    cancelled: boolean,
    payload: Record<string, unknown>
  ): Promise<void> {
    const status = cancelled ? 'cancelled' : 'failed'
    try {
      await this.runs.transition({
        tenantId,
        runId,
        from: ['created', 'planning', 'executing', 'cancel_requested'],
        to: status,
        statusMessage: cancelled ? 'Case research was cancelled.' : 'Case research failed.',
        error: payload,
      })
    } catch {
      // Preserve the original failure.
    }
  }
}
