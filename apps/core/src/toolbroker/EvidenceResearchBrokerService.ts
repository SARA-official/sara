import { normalizeLegacyToolName } from '@sara/contracts'
import * as agentSessionRepository from '../db/repositories/agentSession'
import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'

import { env } from '../config/env'
import { getDatabase } from '../config/database'
import { getCapturedRuntimeEnvironment } from '../config/runtimeEnvironment'
import { getWorkPlannerQueue } from '../queues'
import { getRuntimeInteractiveQueueName } from '../queues/runtimeQueueNames'
import {
  EVIDENCE_RESEARCH_CHILD_CAPABILITY_GRAPH_REF_TYPE,
  EVIDENCE_RESEARCH_CHILD_SOURCE_TURN_REF_TYPE,
  EVIDENCE_RESEARCH_CHILD_SELECTOR_REF,
  evidenceResearchChildBindingSchema,
  subprocessBudgetSchema,
  type EvidenceResearchChildBinding,
} from '../ai-employees/canonical/subprocess/contracts'
import {
  EvidenceResearchRunService,
  type EvidenceResearchRunMode,
} from '../services/EvidenceResearchRunService'
import { getRuntimeBuildMetadata } from '../services/RuntimeInstanceHeartbeatService'
import {
  buildEvidenceResearchPlan,
  EVIDENCE_RESEARCH_CAPABILITY_ID,
  EVIDENCE_RESEARCH_CAPABILITY_VERSION,
  EVIDENCE_RESEARCH_PLAN_VERSION,
  evidenceResearchRequestFingerprint,
  normalizeEvidenceResearchPlanRequest,
  resolveEvidenceResearchCoverageGoal,
  type EvidenceResearchCoverageGoal,
  type EvidenceResearchNormalizedRequest,
} from '../workplanner/EvidenceResearchPlanBuilder'
import { EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA } from '../workplanner/EvidenceResearchWorkPlannerNodeExecutors'
import { WorkPlannerService } from '../workplanner/WorkPlannerService'
import type { WorkPlannerQueueLike } from '../workplanner/WorkPlannerQueueTransport'
import {
  WorkPlannerQueueOutboxService,
  type WorkPlannerQueueIntentResult,
} from '../workplanner/WorkPlannerQueueOutboxService'
import type { WorkPlannerRunSnapshot } from '../workplanner/types'
import type { WorkPlannerEnvironment } from '../workplanner/types'
import { TOOL_BROKER_BACKGROUND_HANDOFF_SCHEMA } from './CaseResearchBrokerService'
import { ToolBrokerRunService } from './ToolBrokerRunService'
import { ToolBrokerSessionService } from './ToolBrokerSessionService'
import { isAfterBackgroundProcessingCutoff } from '../workers/processingCutoff'
import { ToolBrokerError } from './errors/ToolBrokerError'

export const EVIDENCE_RESEARCH_ADAPTER_ID = 'sara.workplanner.evidence-research'
export const EVIDENCE_RESEARCH_ADAPTER_VERSION = '2.0.0'
export const EVIDENCE_RESEARCH_EXECUTION_SCHEMA = 'sara.toolbroker.evidence-research-execution.v2'

interface EvidenceResearchIngressProvenance {
  ingressEnvironment: WorkPlannerEnvironment
  ingressReleaseSha: string
}

export function evidenceResearchRecoveryScopeForQueue(
  queueName: string
): WorkPlannerEnvironment | 'production_or_legacy' {
  if (queueName === getRuntimeInteractiveQueueName('dev', 'workplanner_coordinator')) return 'dev'
  if (queueName === getRuntimeInteractiveQueueName('production', 'workplanner_coordinator')) {
    return 'production'
  }
  return 'production_or_legacy'
}

function loadEvidenceResearchIngressProvenance(): EvidenceResearchIngressProvenance {
  const ingressEnvironment = getCapturedRuntimeEnvironment()
  const ingressReleaseSha = getRuntimeBuildMetadata().build_commit
  if (!/^[0-9a-f]{40}$/.test(ingressReleaseSha)) {
    throw new Error('EVIDENCE_RESEARCH_INGRESS_RELEASE_PROVENANCE_INVALID')
  }
  return { ingressEnvironment, ingressReleaseSha }
}

export interface ExecuteEvidenceResearchInput {
  tenantId: string
  agentId?: string | null
  requestedBy?: string | null
  agentSessionId: string
  agentSessionRunId: string
  chatThreadId: string
  chatTurnId: string
  sourceMessageId: string
  toolBrokerSessionId?: string | null
  capabilityGraphSnapshotId?: string | null
  childBinding?: EvidenceResearchChildBinding | null
  idempotencyKey?: string | null
  mode?: EvidenceResearchRunMode
  coverageGoal?: EvidenceResearchCoverageGoal | null
  request: EvidenceResearchNormalizedRequest
}

export interface ExecuteEvidenceResearchOutput {
  schema: typeof EVIDENCE_RESEARCH_EXECUTION_SCHEMA
  broker_run_id: string
  workplanner_run_id: string
  evidence_research_run_id: string
  trace_id: string
  status: WorkPlannerRunSnapshot['status']
  coverage_goal: EvidenceResearchCoverageGoal
  execution_strategy: 'workplanner_v2'
  replayed: boolean
  background_handoff: {
    schema: typeof TOOL_BROKER_BACKGROUND_HANDOFF_SCHEMA
    broker_run_id: string
    workplanner_run_id: string
    queue_intent_id: string
    state: 'queued'
  }
}

function stableIdempotencyKey(input: ExecuteEvidenceResearchInput): string {
  const suppliedKey = input.idempotencyKey?.trim()
  if (input.childBinding) {
    const childIdentity = JSON.stringify({
      tenant_id: input.tenantId,
      dispatch_id: input.childBinding.dispatch_id,
      capability_id: EVIDENCE_RESEARCH_CAPABILITY_ID,
      capability_version: EVIDENCE_RESEARCH_CAPABILITY_VERSION,
    })
    return `toolbroker:evidence-research:child:${createHash('sha256').update(childIdentity).digest('hex')}`
  }
  if (suppliedKey) return suppliedKey
  const stable = JSON.stringify({
    tenant_id: input.tenantId,
    chat_turn_id: input.chatTurnId,
    source_message_id: input.sourceMessageId,
    capability: EVIDENCE_RESEARCH_CAPABILITY_ID,
  })
  return `toolbroker:evidence-research:${createHash('sha256').update(stable).digest('hex')}`
}

function bindChildExecution(
  input: ExecuteEvidenceResearchInput
): EvidenceResearchChildBinding | null {
  if (input.childBinding == null) return null
  const parsed = evidenceResearchChildBindingSchema.safeParse(input.childBinding)
  if (!parsed.success) {
    throw new ToolBrokerError({
      code: 'INVALID_EXECUTION_CONTEXT',
      message: 'Evidence Research child dispatch authority is invalid.',
      retryable: false,
      safe_details: { failed_dimension: 'child_binding' },
    })
  }
  const binding = parsed.data
  if (
    binding.tenant_id !== input.tenantId ||
    binding.agent_id !== input.agentId ||
    binding.requested_by_user_id !== input.requestedBy ||
    binding.child_session_id !== input.agentSessionId ||
    binding.child_run_id !== input.agentSessionRunId ||
    binding.source_chat_turn_id !== input.chatTurnId ||
    binding.capability_graph_snapshot_id !== input.capabilityGraphSnapshotId ||
    binding.child_session_id === input.toolBrokerSessionId
  ) {
    throw new ToolBrokerError({
      code: 'INVALID_EXECUTION_CONTEXT',
      message: 'Evidence Research child authority does not match its current runtime lineage.',
      retryable: false,
      safe_details: { failed_dimension: 'child_lineage' },
    })
  }
  return binding
}

function storedChildBinding(value: unknown): EvidenceResearchChildBinding | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const snapshot = (value as Record<string, unknown>).execution_snapshot_json
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return null
  const candidate = (snapshot as Record<string, unknown>).child_binding
  if (!candidate) return null
  const parsed = evidenceResearchChildBindingSchema.safeParse(candidate)
  return parsed.success ? parsed.data : null
}

function objectRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function recoveryChildBinding(value: unknown): EvidenceResearchChildBinding | null {
  const snapshot = objectRecord(objectRecord(value).execution_snapshot_json)
  if (!Object.prototype.hasOwnProperty.call(snapshot, 'child_binding')) return null
  const parsed = evidenceResearchChildBindingSchema.safeParse(snapshot.child_binding)
  if (!parsed.success) throw new Error('EVIDENCE_RESEARCH_CHILD_RECOVERY_BINDING_INVALID')
  return parsed.data
}

export class EvidenceResearchBrokerService {
  private readonly planner: WorkPlannerService
  private readonly brokerRuns: ToolBrokerRunService
  private readonly projections: EvidenceResearchRunService
  private readonly queue: WorkPlannerQueueLike
  private readonly queueOutbox: Pick<WorkPlannerQueueOutboxService, 'requestInitial'>

  constructor(
    private readonly db: Kysely<any> = getDatabase() as any,
    planner?: WorkPlannerService,
    brokerRuns?: ToolBrokerRunService,
    projections?: EvidenceResearchRunService,
    queue?: WorkPlannerQueueLike,
    queueOutbox?: Pick<WorkPlannerQueueOutboxService, 'requestInitial'>,
    private readonly loadIngressProvenance: () => EvidenceResearchIngressProvenance = loadEvidenceResearchIngressProvenance,
    private readonly sessions: Pick<
      ToolBrokerSessionService,
      'markBrokerRunActive' | 'attachBrokerRun'
    > = new ToolBrokerSessionService(db as any)
  ) {
    this.planner = planner ?? new WorkPlannerService(db as any)
    this.brokerRuns = brokerRuns ?? new ToolBrokerRunService(db)
    this.projections = projections ?? new EvidenceResearchRunService(db as any)
    this.queue = queue ?? getWorkPlannerQueue()
    this.queueOutbox = queueOutbox ?? new WorkPlannerQueueOutboxService(this.queue, db as any)
  }

  async research(input: ExecuteEvidenceResearchInput): Promise<ExecuteEvidenceResearchOutput> {
    const childBinding = bindChildExecution(input)
    const request = normalizeEvidenceResearchPlanRequest(input.request)
    const mode = input.mode ?? 'exhaustive'
    const coverageGoal = resolveEvidenceResearchCoverageGoal({
      requested: input.coverageGoal,
      mode,
      selectedCandidateRefs: request.selected_candidate_refs,
      selectedMessageIds: request.selected_message_ids,
    })
    const requestFingerprint = evidenceResearchRequestFingerprint({
      request,
      mode,
      coverageGoal,
      planVersion: EVIDENCE_RESEARCH_PLAN_VERSION,
    })
    const brokerKey = stableIdempotencyKey(input)
    const brokerRun = await this.brokerRuns.create({
      tenantId: input.tenantId,
      requestedBy: input.requestedBy ?? null,
      agentSessionId: input.agentSessionId,
      agentSessionRunId: input.agentSessionRunId,
      toolBrokerSessionId: input.toolBrokerSessionId ?? null,
      idempotencyKey: brokerKey,
      surface: 'chat',
      capabilityId: EVIDENCE_RESEARCH_CAPABILITY_ID,
      capabilityVersion: EVIDENCE_RESEARCH_CAPABILITY_VERSION,
      adapterKey: EVIDENCE_RESEARCH_ADAPTER_ID,
      adapterVersion: EVIDENCE_RESEARCH_ADAPTER_VERSION,
      normalizedSchemaVersion: EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA,
      capabilityGraphSnapshotId: input.capabilityGraphSnapshotId ?? null,
      ...(childBinding ? { executionSnapshot: { child_binding: childBinding } } : {}),
      intent: {
        operation: 'evidence_research',
        question: request.question,
        request_fingerprint: requestFingerprint,
        plan_version: EVIDENCE_RESEARCH_PLAN_VERSION,
        mode,
        coverage_goal: coverageGoal,
        selected_message_count: request.selected_message_ids?.length ?? 0,
        source_account_count: request.source_account_ids?.length ?? 0,
      },
      plan: {
        strategy: 'candidate_first_resumable_workplanner_v2',
        workplanner_plan_version: 'sara.workplanner.plan.v2',
        evidence_research_plan_version: EVIDENCE_RESEARCH_PLAN_VERSION,
        mode,
        coverage_goal: coverageGoal,
        normalized_request: request,
        workplanner_is_sole_scheduler: true,
        legacy_evidence_queue_used: false,
        raw_bodies_included: false,
        file_bytes_accessed: false,
      },
      policyDecision: {
        decision: 'read_allowed',
        mutation_allowed: false,
        internal_capability: true,
      },
    })
    if (
      brokerRun.requested_by !== (input.requestedBy ?? null) ||
      brokerRun.agent_session_id !== input.agentSessionId ||
      brokerRun.agent_session_run_id !== input.agentSessionRunId ||
      brokerRun.surface !== 'chat' ||
      brokerRun.capability_id !== EVIDENCE_RESEARCH_CAPABILITY_ID ||
      brokerRun.capability_version !== EVIDENCE_RESEARCH_CAPABILITY_VERSION ||
      brokerRun.adapter_key !== EVIDENCE_RESEARCH_ADAPTER_ID ||
      brokerRun.adapter_version !== EVIDENCE_RESEARCH_ADAPTER_VERSION ||
      (brokerRun.intent_json as Record<string, unknown> | null)?.request_fingerprint !==
        requestFingerprint ||
      (childBinding &&
        JSON.stringify(storedChildBinding(brokerRun)) !== JSON.stringify(childBinding))
    ) {
      throw new Error('EVIDENCE_RESEARCH_IDEMPOTENCY_CAUSAL_IDENTITY_MISMATCH')
    }
    if (input.toolBrokerSessionId) {
      await this.sessions.markBrokerRunActive({
        tenantId: input.tenantId,
        sessionId: input.toolBrokerSessionId,
        brokerRunId: brokerRun.id,
        agentSessionRunId: input.agentSessionRunId,
      })
    }
    const replayed = brokerRun.status !== 'created'
    if (brokerRun.status === 'created') {
      await this.brokerRuns.transition({
        tenantId: input.tenantId,
        runId: brokerRun.id,
        from: ['created'],
        to: 'planning',
        statusMessage: 'Building a durable candidate-first evidence plan.',
      })
    }

    const projection = await this.projections.ensureWorkPlannerProjection({
      tenantId: input.tenantId,
      userId: input.requestedBy ?? null,
      threadId: input.chatThreadId,
      sourceMessageId: input.sourceMessageId,
      chatTurnId: input.chatTurnId,
      question: request.question,
      mode,
      coverageGoal,
      toolBrokerRunId: brokerRun.id,
      idempotencyKey: childBinding
        ? `child:${childBinding.dispatch_id}:evidence_research:v2`
        : `chat:${input.chatThreadId}:${input.sourceMessageId}:evidence_research:v2`,
      normalizedInput: request as unknown as Record<string, unknown>,
      requestFingerprint,
    })
    const plan = buildEvidenceResearchPlan({
      research_run_id: projection.id,
      request,
      coverage_goal: coverageGoal,
      mode,
      child_binding: childBinding ?? undefined,
      now: new Date(projection.created_at),
    })
    const ingressProvenance = this.loadIngressProvenance()
    const plannerRun = await this.planner.createRun({
      tenantId: input.tenantId,
      requestedBy: input.requestedBy ?? null,
      parentBrokerRunId: brokerRun.id,
      idempotencyKey: `evidence-research:${brokerRun.id}`,
      ...ingressProvenance,
      plan,
      initialQueueIntent: {
        queueName:
          typeof (this.queue as WorkPlannerQueueLike & { name?: unknown }).name === 'string'
            ? String((this.queue as WorkPlannerQueueLike & { name?: unknown }).name)
            : 'queue.workplanner.run',
        userId: input.requestedBy ?? null,
        trigger: 'start',
      },
    })
    const plannerIdentity = await this.planner.getCausalIdentity(input.tenantId, plannerRun.id)
    if (
      !plannerIdentity ||
      plannerIdentity.requested_by !== (input.requestedBy ?? null) ||
      plannerIdentity.parent_broker_run_id !== brokerRun.id ||
      plannerIdentity.idempotency_key !== `evidence-research:${brokerRun.id}` ||
      plannerIdentity.capability_id !== EVIDENCE_RESEARCH_CAPABILITY_ID ||
      plannerIdentity.capability_version !== EVIDENCE_RESEARCH_CAPABILITY_VERSION
    ) {
      throw new Error('EVIDENCE_RESEARCH_WORKPLANNER_CAUSAL_IDENTITY_MISMATCH')
    }
    await this.projections.linkWorkPlannerRun({
      tenantId: input.tenantId,
      runId: projection.id,
      toolBrokerRunId: brokerRun.id,
      workPlannerRunId: plannerRun.id,
    })
    if (brokerRun.status === 'created' || brokerRun.status === 'planning') {
      await this.brokerRuns.transition({
        tenantId: input.tenantId,
        runId: brokerRun.id,
        from: ['planning'],
        to: 'executing',
        statusMessage: 'Evidence research is continuing in WorkPlanner.',
      })
    }
    if (input.toolBrokerSessionId) {
      await this.sessions.attachBrokerRun({
        tenantId: input.tenantId,
        sessionId: input.toolBrokerSessionId,
        brokerRunId: brokerRun.id,
        agentSessionRunId: input.agentSessionRunId,
        summary: {
          capability_id: EVIDENCE_RESEARCH_CAPABILITY_ID,
          status: plannerRun.status,
          execution_strategy: 'workplanner_v2',
        },
        sourceRefs: [
          {
            kind: 'chat_message',
            entity_type: 'chat_message',
            entity_id: input.sourceMessageId,
          },
        ],
        capabilityRefs: [
          {
            id: EVIDENCE_RESEARCH_CAPABILITY_ID,
            version: EVIDENCE_RESEARCH_CAPABILITY_VERSION,
          },
        ],
        statePatch: {
          workplanner_run_id: plannerRun.id,
          evidence_research_run_id: projection.id,
        },
        eventType: 'broker.read.attached',
      })
    }
    const enqueueIntent: WorkPlannerQueueIntentResult = await this.queueOutbox.requestInitial({
      tenantId: input.tenantId,
      userId: input.requestedBy ?? null,
      runId: plannerRun.id,
      trigger: 'start',
    })
    await this.brokerRuns
      .appendEvent({
        tenantId: input.tenantId,
        runId: brokerRun.id,
        category: 'semantic_progress',
        eventType: replayed ? 'evidence_research.plan.reused' : 'evidence_research.plan.queued',
        phase: 'background_handoff',
        status: 'executing',
        safeDetail: {
          workplanner_run_id: plannerRun.id,
          evidence_research_run_id: projection.id,
          coverage_goal: coverageGoal,
          execution_strategy: 'workplanner_v2',
          legacy_evidence_queue_used: false,
          queue_intent_id: enqueueIntent.intent_id,
          queue_delivery_pending: !enqueueIntent.delivered,
          continuation_sequence: enqueueIntent.continuation_sequence,
        },
        coverage: plannerRun.coverage,
      })
      .catch(() => undefined)

    return {
      schema: EVIDENCE_RESEARCH_EXECUTION_SCHEMA,
      broker_run_id: brokerRun.id,
      workplanner_run_id: plannerRun.id,
      evidence_research_run_id: projection.id,
      trace_id: brokerRun.trace_id,
      status: plannerRun.status,
      coverage_goal: coverageGoal,
      execution_strategy: 'workplanner_v2',
      replayed,
      background_handoff: {
        schema: TOOL_BROKER_BACKGROUND_HANDOFF_SCHEMA,
        broker_run_id: brokerRun.id,
        workplanner_run_id: plannerRun.id,
        queue_intent_id: enqueueIntent.intent_id,
        state: 'queued',
      },
    }
  }

  async recoverStagedOperations(input: {
    tenantId: string
    limit?: number
  }): Promise<{ scanned: number; repaired: number; failed: number }> {
    const limit = Math.min(Math.max(Math.floor(input.limit ?? 32), 1), 128)
    const selectedQueueName =
      typeof (this.queue as WorkPlannerQueueLike & { name?: unknown }).name === 'string'
        ? String((this.queue as WorkPlannerQueueLike & { name?: unknown }).name)
        : 'queue.workplanner.run'
    const recoveryScope = evidenceResearchRecoveryScopeForQueue(selectedQueueName)
    const cutoff = env.SARA_BACKGROUND_PROCESSING_CUTOFF_UTC
    const { rows } = await agentSessionRepository.listBrokerStagedRecoveryPage({ tenantId: input.tenantId, ...( this.db.isTransaction ? { trx: this.db as never } : {}) }, { recoveryScope, cutoff, capabilityId: EVIDENCE_RESEARCH_CAPABILITY_ID, adapterKey: EVIDENCE_RESEARCH_ADAPTER_ID }, { size: limit })
    let repaired = 0
    let failed = 0
    for (const row of rows) {
      if (!isAfterBackgroundProcessingCutoff(row.created_at, cutoff)) continue
      try {
        const intent = (row.intent_json ?? {}) as Record<string, unknown>
        const persistedPlan = (row.plan_json ?? {}) as Record<string, unknown>
        const childBinding = recoveryChildBinding(row)
        if (childBinding) {
          const budget = subprocessBudgetSchema.safeParse(row.dispatch_budget_reserved_json)
          const writeScope = objectRecord(row.dispatch_write_scope_json)
          const contextRefs: Record<string, unknown>[] = Array.isArray(
            row.dispatch_context_refs_json
          )
            ? row.dispatch_context_refs_json.map(objectRecord)
            : []
          const hasBoundRef = (refType: string, refId: string) =>
            contextRefs.some((ref) => ref.ref_type === refType && ref.ref_id === refId)
          const hasExactSelector = contextRefs.some(
            (ref) =>
              ref.ref_type === EVIDENCE_RESEARCH_CHILD_SELECTOR_REF.ref_type &&
              ref.ref_id === EVIDENCE_RESEARCH_CHILD_SELECTOR_REF.ref_id &&
              ref.version_ref === EVIDENCE_RESEARCH_CHILD_SELECTOR_REF.version_ref
          )
          const scopes = writeScope.data_scopes
          const dispatchDeadline =
            row.dispatch_deadline_at instanceof Date
              ? row.dispatch_deadline_at.toISOString()
              : typeof row.dispatch_deadline_at === 'string'
                ? new Date(row.dispatch_deadline_at).toISOString()
                : null
          if (
            !budget.success ||
            !Array.isArray(scopes) ||
            !Array.isArray(row.dispatch_allowed_tools_json) ||
            !Array.isArray(row.dispatch_denied_tools_json) ||
            row.dispatch_id !== childBinding.dispatch_id ||
            row.dispatch_tenant_id !== input.tenantId ||
            row.dispatch_owner_employee_id !== childBinding.agent_id ||
            row.dispatch_parent_session_id !== childBinding.parent_session_id ||
            row.dispatch_parent_run_id !== childBinding.parent_run_id ||
            row.dispatch_child_session_id !== childBinding.child_session_id ||
            row.current_agent_run_id !== childBinding.child_run_id ||
            row.current_agent_session_id !== childBinding.child_session_id ||
            row.child_agent_id !== childBinding.agent_id ||
            row.child_source_entity_type !== 'agent_subprocess_dispatch' ||
            row.child_source_entity_id !== childBinding.dispatch_id ||
            row.child_active_run_id !== childBinding.child_run_id ||
            row.agent_session_id !== childBinding.child_session_id ||
            row.agent_session_run_id !== childBinding.child_run_id ||
            row.requested_by !== childBinding.requested_by_user_id ||
            row.chat_turn_id !== childBinding.source_chat_turn_id ||
            JSON.stringify(budget.success ? budget.data : null) !==
              JSON.stringify(childBinding.budget_reserved) ||
            JSON.stringify(scopes) !== JSON.stringify(childBinding.data_scopes) ||
            dispatchDeadline !== childBinding.deadline_at ||
            !row.dispatch_allowed_tools_json.some(tool => typeof tool === 'string' && normalizeLegacyToolName(tool) === 'evidence_research_start') ||
            row.dispatch_denied_tools_json.some(tool => typeof tool === 'string' && normalizeLegacyToolName(tool) === 'evidence_research_start') ||
            !hasExactSelector ||
            !hasBoundRef(
              EVIDENCE_RESEARCH_CHILD_SOURCE_TURN_REF_TYPE,
              childBinding.source_chat_turn_id
            ) ||
            !hasBoundRef(
              EVIDENCE_RESEARCH_CHILD_CAPABILITY_GRAPH_REF_TYPE,
              childBinding.capability_graph_snapshot_id
            )
          ) {
            throw new Error('EVIDENCE_RESEARCH_CHILD_RECOVERY_DISPATCH_MISMATCH')
          }
        }
        const request = normalizeEvidenceResearchPlanRequest(
          persistedPlan.normalized_request as EvidenceResearchNormalizedRequest
        )
        const mode = persistedPlan.mode as EvidenceResearchRunMode
        const coverageGoal = persistedPlan.coverage_goal as EvidenceResearchCoverageGoal
        if (
          !['quick', 'standard', 'deep', 'exhaustive'].includes(mode) ||
          !['targeted', 'sufficient', 'exhaustive'].includes(coverageGoal)
        ) {
          throw new Error('EVIDENCE_RESEARCH_STAGED_IDENTITY_INVALID')
        }
        const requestFingerprint = evidenceResearchRequestFingerprint({
          request,
          mode,
          coverageGoal,
          planVersion: EVIDENCE_RESEARCH_PLAN_VERSION,
        })
        if (intent.request_fingerprint !== requestFingerprint) {
          throw new Error('EVIDENCE_RESEARCH_STAGED_IDEMPOTENCY_MISMATCH')
        }
        const projection = await this.projections.ensureWorkPlannerProjection({
          tenantId: input.tenantId,
          userId: row.requested_by ?? null,
          threadId: row.thread_id,
          sourceMessageId: row.user_message_id,
          chatTurnId: row.chat_turn_id,
          question: request.question,
          mode,
          coverageGoal,
          toolBrokerRunId: row.broker_id,
          idempotencyKey: childBinding
            ? `child:${childBinding.dispatch_id}:evidence_research:v2`
            : `chat:${row.thread_id}:${row.user_message_id}:evidence_research:v2`,
          normalizedInput: request as unknown as Record<string, unknown>,
          requestFingerprint,
        })
        const ingressProvenance = this.loadIngressProvenance()
        const plannerRun = await this.planner.createRun({
          tenantId: input.tenantId,
          requestedBy: row.requested_by ?? null,
          parentBrokerRunId: row.broker_id,
          idempotencyKey: `evidence-research:${row.broker_id}`,
          ...ingressProvenance,
          plan: buildEvidenceResearchPlan({
            research_run_id: projection.id,
            request,
            coverage_goal: coverageGoal,
            mode,
            child_binding: childBinding ?? undefined,
            now: new Date(projection.created_at),
          }),
          initialQueueIntent: {
            queueName:
              typeof (this.queue as WorkPlannerQueueLike & { name?: unknown }).name === 'string'
                ? String((this.queue as WorkPlannerQueueLike & { name?: unknown }).name)
                : 'queue.workplanner.run',
            userId: row.requested_by ?? null,
            trigger: 'start',
          },
        })
        await this.projections.linkWorkPlannerRun({
          tenantId: input.tenantId,
          runId: projection.id,
          toolBrokerRunId: row.broker_id,
          workPlannerRunId: plannerRun.id,
        })
        repaired += 1
      } catch {
        failed += 1
      }
    }
    return { scanned: rows.length, repaired, failed }
  }
}
