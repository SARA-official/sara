import { createHash, randomUUID } from 'node:crypto'
import type { Kysely } from 'kysely'

import { getDatabase } from '../config/database'
import { getCapturedRuntimeEnvironment } from '../config/runtimeEnvironment'
import { getWorkPlannerQueue } from '../queues'
import { EmailRetrievalGatewayService } from '../services/retrieval/EmailRetrievalGatewayService'
import { redactSensitiveErrorMessage } from '../services/logging/SensitiveLogRedaction'
import { getRuntimeBuildMetadata } from '../services/RuntimeInstanceHeartbeatService'
import {
  buildToolBrokerBriefPlan,
  TOOL_BROKER_BRIEF_CAPABILITY_ID,
  TOOL_BROKER_BRIEF_CAPABILITY_VERSION,
  type ToolBrokerBriefPlanInput,
} from '../workplanner/ToolBrokerBriefPlanBuilder'
import { TOOL_BROKER_BRIEF_RESULT_SCHEMA } from '../workplanner/ToolBrokerBriefNodeExecutors'
import { WorkPlannerService } from '../workplanner/WorkPlannerService'
import type { WorkPlannerEnvironment, WorkPlannerRunSnapshot } from '../workplanner/types'
import {
  enqueueWorkPlannerQueueJob,
  type WorkPlannerQueueLike,
} from '../workplanner/WorkPlannerQueueTransport'
import { WorkPlannerQueueOutboxService } from '../workplanner/WorkPlannerQueueOutboxService'
import { TOOL_BROKER_BACKGROUND_HANDOFF_SCHEMA } from './CaseResearchBrokerService'
import {
  ToolBrokerRolloutService,
  toToolBrokerRolloutPolicyEvidence,
} from './rollout/ToolBrokerRolloutService'
import { ToolBrokerError } from './errors/ToolBrokerError'
import { hashCapabilityGraphValue } from './capabilities/CapabilityGraphContracts'
import {
  ToolBrokerBriefSourceAuthority,
  type ToolBrokerBriefSourceAuthorityPorts,
} from './ToolBrokerBriefSourceAuthority'
import { ToolBrokerRunService } from './ToolBrokerRunService'
import { ToolBrokerService } from './ToolBrokerService'
import {
  parseToolBrokerSourceSetAuthorization,
  type ToolBrokerSourceSetAuthorization,
} from './ToolBrokerStoredSourceAuthorization'
import { toolBrokerRereadNotice } from './ToolBrokerFreshReplay'

export const TOOL_BROKER_BRIEF_ADAPTER_ID = 'sara.workplanner.brief'
export const TOOL_BROKER_BRIEF_ADAPTER_VERSION = '1.0.0'
export const TOOL_BROKER_BRIEF_EXECUTION_SCHEMA = 'sara.toolbroker.brief-execution.v1'
const TERMINAL_BRIEF_REPLAY_KEY_PREFIX = 'toolbroker-brief-terminal-replay:'

type ToolBrokerRereadNotice = ReturnType<typeof toolBrokerRereadNotice>

interface BriefIngressProvenance {
  ingressEnvironment: WorkPlannerEnvironment
  ingressReleaseSha: string
}

interface FreshBriefExecutionContext {
  startedAt?: string
  terminalReplay?: {
    schema: 'sara.toolbroker.brief-terminal-replay.v1'
    predecessorBrokerRunId: string
    predecessorWorkPlannerRunId: string
    generation: number
    requestedAt: string
  }
}

interface TerminalBriefReplayMetadata {
  schema: 'sara.toolbroker.brief-terminal-replay.v1'
  predecessorBrokerRunId: string
  predecessorWorkPlannerRunId: string
  generation: number
  requestedAt: string
}

class StoredBriefReplayUnavailable extends Error {
  constructor(readonly runId: string) {
    super('Stored brief replay could not be authorized.')
  }
}

function freshBriefKey(runId: string): string {
  return `toolbroker:fresh:${createHash('sha256')
    .update(`brief\u0000${runId}\u0000${randomUUID()}`)
    .digest('hex')}`
}

function terminalBriefReplayKey(priorBrokerRunId: string, priorWorkPlannerRunId: string): string {
  return `${TERMINAL_BRIEF_REPLAY_KEY_PREFIX}${createHash('sha256')
    .update(`${priorBrokerRunId}\u0000${priorWorkPlannerRunId}`)
    .digest('hex')}`
}

function parseTerminalBriefReplayMetadata(value: unknown): TerminalBriefReplayMetadata | null {
  const candidate = record(record(value).terminal_replay)
  const exactKeys = [
    'generation',
    'predecessor_broker_run_id',
    'predecessor_workplanner_run_id',
    'requested_at',
    'schema',
  ]
  if (Object.keys(candidate).sort().join('\u0000') !== exactKeys.join('\u0000')) return null
  if (
    candidate.schema !== 'sara.toolbroker.brief-terminal-replay.v1' ||
    typeof candidate.predecessor_broker_run_id !== 'string' ||
    !candidate.predecessor_broker_run_id ||
    typeof candidate.predecessor_workplanner_run_id !== 'string' ||
    !candidate.predecessor_workplanner_run_id ||
    !Number.isSafeInteger(candidate.generation) ||
    (candidate.generation as number) < 1 ||
    typeof candidate.requested_at !== 'string'
  ) {
    return null
  }
  try {
    if (new Date(candidate.requested_at).toISOString() !== candidate.requested_at) return null
  } catch {
    return null
  }
  return {
    schema: 'sara.toolbroker.brief-terminal-replay.v1',
    predecessorBrokerRunId: candidate.predecessor_broker_run_id,
    predecessorWorkPlannerRunId: candidate.predecessor_workplanner_run_id,
    generation: candidate.generation as number,
    requestedAt: candidate.requested_at,
  }
}

function briefBrokerPlan(input: {
  workPlannerPlanVersion: string
  sourceCount: number
  freshContext?: FreshBriefExecutionContext
}): Record<string, unknown> {
  return {
    strategy: 'parallel_normalized_sources_to_bounded_brief',
    workplanner_plan_version: input.workPlannerPlanVersion,
    source_count: input.sourceCount,
    raw_provider_payloads_persisted: false,
    ...(input.freshContext?.startedAt
      ? { fresh_reexecution_started_at: input.freshContext.startedAt }
      : {}),
    ...(input.freshContext?.terminalReplay
      ? {
          terminal_replay: {
            schema: input.freshContext.terminalReplay.schema,
            predecessor_broker_run_id: input.freshContext.terminalReplay.predecessorBrokerRunId,
            predecessor_workplanner_run_id:
              input.freshContext.terminalReplay.predecessorWorkPlannerRunId,
            generation: input.freshContext.terminalReplay.generation,
            requested_at: input.freshContext.terminalReplay.requestedAt,
          },
        }
      : {}),
  }
}

function loadBriefIngressProvenance(): BriefIngressProvenance {
  const ingressEnvironment = getCapturedRuntimeEnvironment()
  const ingressReleaseSha = getRuntimeBuildMetadata().build_commit
  if (!/^[0-9a-f]{40}$/.test(ingressReleaseSha)) {
    throw new Error('TOOL_BROKER_BRIEF_INGRESS_RELEASE_PROVENANCE_INVALID')
  }
  return { ingressEnvironment, ingressReleaseSha }
}

function terminalBriefWinner(
  value: unknown
): { kind: 'exact'; workPlannerRunId: string } | { kind: 'missing' } | { kind: 'conflict' } {
  const run = record(value)
  const resultId =
    typeof record(run.result_json).workplanner_run_id === 'string'
      ? String(record(run.result_json).workplanner_run_id).trim()
      : ''
  const metricsId =
    typeof record(run.metrics_json).terminal_workplanner_run_id === 'string'
      ? String(record(run.metrics_json).terminal_workplanner_run_id).trim()
      : ''
  if (resultId && metricsId && resultId !== metricsId) return { kind: 'conflict' }
  const workPlannerRunId = resultId || metricsId
  return workPlannerRunId ? { kind: 'exact', workPlannerRunId } : { kind: 'missing' }
}

function briefRecoveryKey(
  priorBrokerRunId: string,
  priorWorkPlannerRunId: string,
  generation: number
): string {
  return `toolbroker-brief-recovery:${createHash('sha256')
    .update(`${priorBrokerRunId}\u0000${priorWorkPlannerRunId}\u0000generation:${generation}`)
    .digest('hex')}`
}

interface BriefRecoveryMetadata {
  generation: number
  predecessorWorkPlannerRunId: string
  requestedAt: string
}

function briefRecoveryMetadata(plan: unknown): BriefRecoveryMetadata | null | 'invalid' {
  const metadata = record(record(plan).metadata)
  const keys = [
    'brief_fresh_recovery_schema',
    'brief_fresh_recovery_generation',
    'predecessor_workplanner_run_id',
    'fresh_reexecution_requested_at',
  ]
  const present = keys.filter((key) => metadata[key] !== undefined)
  if (present.length === 0) return null
  if (present.length !== keys.length) return 'invalid'
  const requestedAt = metadata.fresh_reexecution_requested_at
  if (
    metadata.brief_fresh_recovery_schema !== 'sara.toolbroker.brief-fresh-recovery.v1' ||
    !Number.isSafeInteger(metadata.brief_fresh_recovery_generation) ||
    (metadata.brief_fresh_recovery_generation as number) < 1 ||
    typeof metadata.predecessor_workplanner_run_id !== 'string' ||
    !metadata.predecessor_workplanner_run_id ||
    typeof requestedAt !== 'string'
  ) {
    return 'invalid'
  }
  try {
    if (new Date(requestedAt).toISOString() !== requestedAt) return 'invalid'
  } catch {
    return 'invalid'
  }
  return {
    generation: metadata.brief_fresh_recovery_generation as number,
    predecessorWorkPlannerRunId: metadata.predecessor_workplanner_run_id,
    requestedAt,
  }
}

function withoutBriefRecoveryMetadata(plan: Record<string, unknown>): Record<string, unknown> {
  const metadata = { ...record(plan.metadata) }
  delete metadata.brief_fresh_recovery_schema
  delete metadata.brief_fresh_recovery_generation
  delete metadata.predecessor_workplanner_run_id
  delete metadata.fresh_reexecution_requested_at
  return { ...plan, metadata }
}

export interface ExecuteToolBrokerBriefInput extends ToolBrokerBriefPlanInput {
  tenantId: string
  requestedBy?: string | null
  agentSessionId?: string | null
  agentSessionRunId?: string | null
  idempotencyKey?: string | null
  surface?: 'chat' | 'task' | 'chore' | 'api' | 'worker'
  shouldCancel?: () => Promise<boolean>
  onProgress?: (event: { progressKey: string; label: string }) => Promise<void> | void
  background?: boolean
}

export interface ExecuteToolBrokerBriefOutput {
  schema: typeof TOOL_BROKER_BRIEF_EXECUTION_SCHEMA
  broker_run_id: string
  workplanner_run_id: string
  trace_id: string
  status: WorkPlannerRunSnapshot['status']
  result: Record<string, unknown> | null
  coverage: Record<string, unknown>
  limitations: string[]
  replayed: boolean
  fresh_reexecution?: ToolBrokerRereadNotice
  fresh_reexecution_requested_at?: string
  background_handoff?: {
    schema: typeof TOOL_BROKER_BACKGROUND_HANDOFF_SCHEMA
    broker_run_id: string
    workplanner_run_id: string
    state: 'queued'
  }
}

export interface ToolBrokerBriefFreshRecoveryInput extends ExecuteToolBrokerBriefInput {
  priorWorkPlannerRunId: string
}

export interface ToolBrokerBriefFreshRecoveryResult {
  broker_run_id: string
  workplanner_run_id: string
  predecessor_workplanner_run_id: string
  fresh_reexecution_requested_at: string
  recovery_generation: number
  queue_intent_id: string
  queue_delivery_pending: boolean
  status: WorkPlannerRunSnapshot['status']
}

function stableIdempotencyKey(input: ExecuteToolBrokerBriefInput): string {
  if (input.idempotencyKey?.trim()) return input.idempotencyKey.trim()
  const stable = JSON.stringify({
    session_run_id: input.agentSessionRunId ?? randomUUID(),
    capability: TOOL_BROKER_BRIEF_CAPABILITY_ID,
    subject: input.subject,
    sources: input.sources,
    budget_profile: input.budget_profile ?? 'balanced',
    result_mode: input.result_mode ?? 'summary',
  })
  return `toolbroker:${createHash('sha256').update(stable).digest('hex')}`
}

function failurePayload(error: unknown): Record<string, unknown> {
  if (error instanceof ToolBrokerError) return error.toJSON()
  const source = error instanceof Error ? error : new Error(String(error))
  return {
    code: 'TOOL_BROKER_BRIEF_FAILED',
    message: redactSensitiveErrorMessage(source),
    retryable: false,
  }
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function strings(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string').slice(0, 64)
    : []
}

function briefIntent(input: ExecuteToolBrokerBriefInput): Record<string, unknown> {
  return {
    operation: 'brief',
    subject: input.subject,
    source_descriptors: input.sources.map((source) => ({
      source_key: source.source_key,
      source_kind: source.kind,
      required: source.required ?? false,
    })),
    budget_profile: input.budget_profile ?? 'balanced',
    result_mode: input.result_mode ?? 'summary',
  }
}

function persistedSourceAuthorization(run: unknown): ToolBrokerSourceSetAuthorization | null {
  return parseToolBrokerSourceSetAuthorization(
    record(record(run).execution_snapshot_json).source_authorization
  )
}

function visibleBriefResult(value: Record<string, unknown>): Record<string, unknown> {
  const visible = { ...value }
  delete visible.source_scope_facts
  return visible
}

function parseRereadNotice(value: unknown): ToolBrokerRereadNotice | undefined {
  const candidate = record(value)
  if (typeof candidate.re_read_at !== 'string' || candidate.stored_result_reused !== false) {
    return undefined
  }
  try {
    const expected = toolBrokerRereadNotice(candidate.re_read_at)
    return candidate.message === expected.message ? expected : undefined
  } catch {
    return undefined
  }
}

function briefRunBindingMatches(input: {
  run: Record<string, any>
  requestedBy: string | null
  agentSessionRunId: string | null
  intent: Record<string, unknown>
}): boolean {
  return (
    (input.run.requested_by ?? null) === input.requestedBy &&
    (input.requestedBy !== null ||
      ((input.run.agent_session_run_id ?? null) === input.agentSessionRunId &&
        input.agentSessionRunId !== null)) &&
    input.run.capability_id === TOOL_BROKER_BRIEF_CAPABILITY_ID &&
    input.run.capability_version === TOOL_BROKER_BRIEF_CAPABILITY_VERSION &&
    input.run.adapter_key === TOOL_BROKER_BRIEF_ADAPTER_ID &&
    input.run.adapter_version === TOOL_BROKER_BRIEF_ADAPTER_VERSION &&
    input.run.normalized_schema_version === TOOL_BROKER_BRIEF_RESULT_SCHEMA &&
    hashCapabilityGraphValue(input.run.intent_json) === hashCapabilityGraphValue(input.intent)
  )
}

export class ToolBrokerBriefBrokerService {
  private readonly planner: WorkPlannerService
  private readonly runs: ToolBrokerRunService
  private readonly rollout: Pick<ToolBrokerRolloutService, 'assertExecutionAllowed'>
  private readonly workPlannerQueue: WorkPlannerQueueLike | null
  private readonly sourceAuthority: ToolBrokerBriefSourceAuthority
  private readonly queueOutbox: Pick<
    WorkPlannerQueueOutboxService,
    'requestInitial' | 'activateIntent' | 'deliverIntent'
  > | null
  private readonly loadIngressProvenance: () => BriefIngressProvenance

  constructor(
    private readonly db: Kysely<any> = getDatabase() as any,
    planner?: WorkPlannerService,
    runs?: ToolBrokerRunService,
    rollout?: Pick<ToolBrokerRolloutService, 'assertExecutionAllowed'>,
    workPlannerQueue?: WorkPlannerQueueLike,
    sourceAuthorities?: ToolBrokerBriefSourceAuthorityPorts,
    queueOutbox?: Pick<
      WorkPlannerQueueOutboxService,
      'requestInitial' | 'activateIntent' | 'deliverIntent'
    >,
    ingressProvenance?: () => BriefIngressProvenance
  ) {
    this.planner = planner ?? new WorkPlannerService(db as any)
    this.runs = runs ?? new ToolBrokerRunService(db)
    this.rollout = rollout ?? new ToolBrokerRolloutService(db)
    this.workPlannerQueue = workPlannerQueue ?? null
    this.queueOutbox = queueOutbox ?? null
    this.loadIngressProvenance = ingressProvenance ?? loadBriefIngressProvenance
    this.sourceAuthority = new ToolBrokerBriefSourceAuthority(
      sourceAuthorities ??
        ({
          email: new EmailRetrievalGatewayService(db as any),
          connector: new ToolBrokerService(db),
        } as unknown as ToolBrokerBriefSourceAuthorityPorts)
    )
  }

  async brief(input: ExecuteToolBrokerBriefInput): Promise<ExecuteToolBrokerBriefOutput> {
    try {
      return await this.briefOnce(input)
    } catch (error) {
      if (!(error instanceof StoredBriefReplayUnavailable)) {
        throw error
      }
      const rereadStartedAt = new Date().toISOString()
      try {
        const output = await this.briefOnce(
          { ...input, idempotencyKey: freshBriefKey(error.runId) },
          { startedAt: rereadStartedAt }
        )
        return output
      } catch (freshError) {
        if (!(freshError instanceof StoredBriefReplayUnavailable)) {
          throw freshError
        }
      }
    }
    throw new ToolBrokerError({
      code: 'RESOURCE_UNAVAILABLE',
      message: 'The durable fresh Tool Broker brief is no longer replayable.',
      retryable: false,
      entity: input.subject.entity,
    })
  }

  /**
   * Starts or resumes the deterministic replacement for one terminal background Brief winner.
   * This server-only seam ignores caller idempotency and binds every generation to the immutable
   * predecessor Broker + WorkPlanner pair, so repeated Handoff scans converge on one successor.
   */
  async briefFreshFromTerminalReplay(
    input: ExecuteToolBrokerBriefInput,
    priorBrokerRunId: string,
    priorWorkPlannerRunId: string
  ): Promise<ExecuteToolBrokerBriefOutput> {
    let predecessorBrokerRunId = priorBrokerRunId
    let predecessorWorkPlannerRunId = priorWorkPlannerRunId
    let generation = 1
    const visited = new Set<string>()
    await this.assertTerminalBriefReplayPredecessor({
      input,
      brokerRunId: predecessorBrokerRunId,
      workPlannerRunId: predecessorWorkPlannerRunId,
      allowMissingWinner: true,
    })
    await this.rollout.assertExecutionAllowed(
      input.tenantId,
      TOOL_BROKER_BRIEF_CAPABILITY_ID,
      TOOL_BROKER_BRIEF_CAPABILITY_VERSION,
      { executionRole: 'user' }
    )

    while (true) {
      const pair = `${predecessorBrokerRunId}\u0000${predecessorWorkPlannerRunId}`
      if (visited.has(pair) || !Number.isSafeInteger(generation)) {
        throw new ToolBrokerError({
          code: 'RESOURCE_UNAVAILABLE',
          message: 'The terminal Brief recovery lineage is cyclic or malformed.',
          retryable: false,
          entity: input.subject.entity,
        })
      }
      visited.add(pair)
      try {
        return await this.briefOnce(
          {
            ...input,
            background: true,
            idempotencyKey: terminalBriefReplayKey(
              predecessorBrokerRunId,
              predecessorWorkPlannerRunId
            ),
          },
          {
            terminalReplay: {
              schema: 'sara.toolbroker.brief-terminal-replay.v1',
              predecessorBrokerRunId,
              predecessorWorkPlannerRunId,
              generation,
              requestedAt: new Date().toISOString(),
            },
          }
        )
      } catch (error) {
        if (!(error instanceof StoredBriefReplayUnavailable)) throw error
        const successorBroker = await this.runs.get(input.tenantId, error.runId)
        const successorWinner = terminalBriefWinner(successorBroker)
        if (successorWinner.kind !== 'exact') {
          throw new ToolBrokerError({
            code: 'RESOURCE_UNAVAILABLE',
            message: 'The terminal Brief recovery successor has no exact WorkPlanner winner.',
            retryable: false,
            entity: input.subject.entity,
          })
        }
        predecessorBrokerRunId = error.runId
        predecessorWorkPlannerRunId = successorWinner.workPlannerRunId
        await this.assertTerminalBriefReplayPredecessor({
          input,
          brokerRunId: predecessorBrokerRunId,
          workPlannerRunId: predecessorWorkPlannerRunId,
          allowMissingWinner: false,
        })
        generation += 1
      }
    }
  }

  private async assertTerminalBriefReplayPredecessor(input: {
    input: ExecuteToolBrokerBriefInput
    brokerRunId: string
    workPlannerRunId: string
    allowMissingWinner: boolean
  }): Promise<void> {
    const broker = await this.runs.get(input.input.tenantId, input.brokerRunId)
    const intent = briefIntent(input.input)
    const winner = terminalBriefWinner(broker)
    if (
      !broker ||
      (broker.status !== 'completed' && broker.status !== 'partial') ||
      !briefRunBindingMatches({
        run: broker,
        requestedBy: input.input.requestedBy ?? null,
        agentSessionRunId: input.input.agentSessionRunId ?? null,
        intent,
      }) ||
      winner.kind === 'conflict' ||
      (winner.kind === 'missing' && !input.allowMissingWinner) ||
      (winner.kind === 'exact' && winner.workPlannerRunId !== input.workPlannerRunId)
    ) {
      throw new ToolBrokerError({
        code: 'RESOURCE_UNAVAILABLE',
        message: 'The terminal Brief winner does not match the requested recovery predecessor.',
        retryable: false,
        entity: input.input.subject.entity,
      })
    }

    const planner = await (this.db as any)
      .selectFrom('workplanner_run')
      .select([
        'id',
        'parent_broker_run_id',
        'requested_by',
        'capability_id',
        'capability_version',
        'plan_json',
        'completed_at',
      ])
      .where('tenant_id', '=', input.input.tenantId)
      .where('id', '=', input.workPlannerRunId)
      .executeTakeFirst()
    const plannerPlan = record(planner?.plan_json)
    const recovery = briefRecoveryMetadata(plannerPlan)
    const canonicalPlan = buildToolBrokerBriefPlan(input.input)
    if (
      !planner ||
      planner.parent_broker_run_id !== input.brokerRunId ||
      (planner.requested_by ?? null) !== (input.input.requestedBy ?? null) ||
      planner.capability_id !== TOOL_BROKER_BRIEF_CAPABILITY_ID ||
      planner.capability_version !== TOOL_BROKER_BRIEF_CAPABILITY_VERSION ||
      recovery === 'invalid' ||
      hashCapabilityGraphValue(withoutBriefRecoveryMetadata(plannerPlan)) !==
        hashCapabilityGraphValue(canonicalPlan) ||
      !planner.completed_at
    ) {
      throw new ToolBrokerError({
        code: 'RESOURCE_UNAVAILABLE',
        message: 'The terminal Brief recovery predecessor is unavailable or malformed.',
        retryable: false,
        entity: input.input.subject.entity,
      })
    }
  }

  /**
   * Requeues one changed background Brief under its existing parent Broker run.
   *
   * The predecessor's final pack is never returned or published. A deterministic generation-one
   * WorkPlanner successor makes crash recovery idempotent while its new run id forces every source
   * node (and therefore the final pack) to execute again. Completion disclosure belongs to the
   * successor Handoff; this method records only the truthful start time.
   */
  async briefFreshFromRecovery(
    input: ToolBrokerBriefFreshRecoveryInput,
    priorBrokerRunId: string
  ): Promise<ToolBrokerBriefFreshRecoveryResult> {
    const priorBroker = await this.runs.get(input.tenantId, priorBrokerRunId)
    const intent = briefIntent(input)
    if (
      !priorBroker ||
      !briefRunBindingMatches({
        run: priorBroker,
        requestedBy: input.requestedBy ?? null,
        agentSessionRunId: input.agentSessionRunId ?? null,
        intent,
      }) ||
      (priorBroker.status !== 'planning' && priorBroker.status !== 'executing')
    ) {
      throw new ToolBrokerError({
        code: 'RESOURCE_UNAVAILABLE',
        message: 'The background Brief cannot be re-read in this execution context.',
        retryable: false,
        entity: input.subject.entity,
      })
    }

    await this.rollout.assertExecutionAllowed(
      input.tenantId,
      TOOL_BROKER_BRIEF_CAPABILITY_ID,
      TOOL_BROKER_BRIEF_CAPABILITY_VERSION,
      { executionRole: 'user' }
    )

    const priorPlanner = await (this.db as any)
      .selectFrom('workplanner_run')
      .select([
        'id',
        'parent_broker_run_id',
        'requested_by',
        'capability_id',
        'capability_version',
        'plan_json',
        'completed_at',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('id', '=', input.priorWorkPlannerRunId)
      .executeTakeFirst()
    const priorPlan = record(priorPlanner?.plan_json)
    const priorRecovery = briefRecoveryMetadata(priorPlan)
    const canonicalPlan = buildToolBrokerBriefPlan(input)
    if (
      !priorPlanner ||
      priorPlanner.parent_broker_run_id !== priorBrokerRunId ||
      (priorPlanner.requested_by ?? null) !== (input.requestedBy ?? null) ||
      priorPlanner.capability_id !== TOOL_BROKER_BRIEF_CAPABILITY_ID ||
      priorPlanner.capability_version !== TOOL_BROKER_BRIEF_CAPABILITY_VERSION ||
      priorRecovery === 'invalid' ||
      hashCapabilityGraphValue(withoutBriefRecoveryMetadata(priorPlan)) !==
        hashCapabilityGraphValue(canonicalPlan) ||
      !priorPlanner.completed_at
    ) {
      throw new ToolBrokerError({
        code: 'RESOURCE_UNAVAILABLE',
        message: 'The background Brief recovery predecessor is unavailable or already refreshed.',
        retryable: false,
        entity: input.subject.entity,
      })
    }

    const generation = (priorRecovery?.generation ?? 0) + 1
    if (!Number.isSafeInteger(generation)) {
      throw new ToolBrokerError({
        code: 'RESOURCE_UNAVAILABLE',
        message: 'The background Brief recovery generation is invalid.',
        retryable: false,
        entity: input.subject.entity,
      })
    }
    let requestedAt: string
    try {
      requestedAt = new Date(priorPlanner.completed_at).toISOString()
    } catch {
      throw new ToolBrokerError({
        code: 'RESOURCE_UNAVAILABLE',
        message: 'The background Brief recovery predecessor completion time is invalid.',
        retryable: false,
        entity: input.subject.entity,
      })
    }
    const recoveryPlan = {
      ...canonicalPlan,
      metadata: {
        ...canonicalPlan.metadata,
        brief_fresh_recovery_schema: 'sara.toolbroker.brief-fresh-recovery.v1',
        brief_fresh_recovery_generation: generation,
        predecessor_workplanner_run_id: input.priorWorkPlannerRunId,
        fresh_reexecution_requested_at: requestedAt,
      },
    }
    const selectedQueue = this.workPlannerQueue ?? getWorkPlannerQueue()
    const queueOutbox =
      this.queueOutbox ?? new WorkPlannerQueueOutboxService(selectedQueue, this.db as any)
    const queueName =
      typeof (selectedQueue as WorkPlannerQueueLike & { name?: unknown }).name === 'string' &&
      String((selectedQueue as WorkPlannerQueueLike & { name?: unknown }).name).trim()
        ? String((selectedQueue as WorkPlannerQueueLike & { name?: unknown }).name)
            .trim()
            .slice(0, 256)
        : 'queue.workplanner.run'
    // A successor is new work admitted by the runtime executing this recovery. Never inherit a
    // predecessor release: an old or legacy-null ingress identity cannot authorize today's queue.
    const ingress = this.loadIngressProvenance()
    const successor = await this.planner.createRun({
      tenantId: input.tenantId,
      requestedBy: input.requestedBy ?? null,
      parentBrokerRunId: priorBrokerRunId,
      idempotencyKey: briefRecoveryKey(priorBrokerRunId, input.priorWorkPlannerRunId, generation),
      plan: recoveryPlan,
      ingressEnvironment: ingress.ingressEnvironment,
      ingressReleaseSha: ingress.ingressReleaseSha,
      initialQueueIntent: {
        queueName,
        userId: input.requestedBy ?? null,
        trigger: 'recover',
      },
    })
    const queueIntent = await queueOutbox.requestInitial({
      tenantId: input.tenantId,
      userId: input.requestedBy ?? null,
      runId: successor.id,
      trigger: 'recover',
    })
    await queueOutbox.activateIntent({
      tenantId: input.tenantId,
      intentId: queueIntent.intent_id,
    })
    const delivery = await queueOutbox.deliverIntent({
      tenantId: input.tenantId,
      intentId: queueIntent.intent_id,
    })
    return {
      broker_run_id: priorBrokerRunId,
      workplanner_run_id: successor.id,
      predecessor_workplanner_run_id: input.priorWorkPlannerRunId,
      fresh_reexecution_requested_at: requestedAt,
      recovery_generation: generation,
      queue_intent_id: queueIntent.intent_id,
      queue_delivery_pending: !delivery.delivered,
      status: successor.status,
    }
  }

  private async briefOnce(
    input: ExecuteToolBrokerBriefInput,
    freshContext?: FreshBriefExecutionContext
  ): Promise<ExecuteToolBrokerBriefOutput> {
    const suppliedKey = input.idempotencyKey?.trim() ?? ''
    if (
      (!freshContext?.terminalReplay && suppliedKey.startsWith(TERMINAL_BRIEF_REPLAY_KEY_PREFIX)) ||
      (freshContext?.terminalReplay &&
        suppliedKey !==
          terminalBriefReplayKey(
            freshContext.terminalReplay.predecessorBrokerRunId,
            freshContext.terminalReplay.predecessorWorkPlannerRunId
          ))
    ) {
      throw new ToolBrokerError({
        code: 'INVALID_EXECUTION_CONTEXT',
        message: 'The terminal Brief replay idempotency namespace is server-only.',
        retryable: false,
        entity: input.subject.entity,
      })
    }
    const effectiveRollout = await this.rollout.assertExecutionAllowed(
      input.tenantId,
      TOOL_BROKER_BRIEF_CAPABILITY_ID,
      TOOL_BROKER_BRIEF_CAPABILITY_VERSION
    )
    const plan = buildToolBrokerBriefPlan(input)
    const brokerKey = stableIdempotencyKey(input)
    const intent = briefIntent(input)
    let effectiveFreshContext = freshContext
    const createRunInput: Parameters<ToolBrokerRunService['create']>[0] = {
      tenantId: input.tenantId,
      requestedBy: input.requestedBy ?? null,
      agentSessionId: input.agentSessionId ?? null,
      agentSessionRunId: input.agentSessionRunId ?? null,
      idempotencyKey: brokerKey,
      surface: input.surface ?? 'chat',
      capabilityId: TOOL_BROKER_BRIEF_CAPABILITY_ID,
      capabilityVersion: TOOL_BROKER_BRIEF_CAPABILITY_VERSION,
      adapterKey: TOOL_BROKER_BRIEF_ADAPTER_ID,
      adapterVersion: TOOL_BROKER_BRIEF_ADAPTER_VERSION,
      normalizedSchemaVersion: TOOL_BROKER_BRIEF_RESULT_SCHEMA,
      intent,
      plan: briefBrokerPlan({
        workPlannerPlanVersion: plan.version,
        sourceCount: input.sources.length,
        freshContext,
      }),
      policyDecision: {
        decision: 'read_allowed',
        mutation_allowed: false,
        rollout: toToolBrokerRolloutPolicyEvidence(effectiveRollout),
      },
    }
    const created = await this.runs.createOrReplay(createRunInput)
    const brokerRun = created.run

    if (
      !created.fresh &&
      !freshContext?.terminalReplay &&
      Object.prototype.hasOwnProperty.call(record(brokerRun.plan_json), 'terminal_replay')
    ) {
      throw new ToolBrokerError({
        code: 'RESOURCE_UNAVAILABLE',
        message: 'A server-owned terminal Brief recovery cannot be resumed by a normal request.',
        retryable: false,
        entity: input.subject.entity,
      })
    }

    if (!created.fresh && freshContext?.terminalReplay) {
      const stored = parseTerminalBriefReplayMetadata(brokerRun.plan_json)
      const expectedTerminal = freshContext.terminalReplay
      if (
        !stored ||
        stored.predecessorBrokerRunId !== expectedTerminal.predecessorBrokerRunId ||
        stored.predecessorWorkPlannerRunId !== expectedTerminal.predecessorWorkPlannerRunId ||
        stored.generation !== expectedTerminal.generation
      ) {
        throw new ToolBrokerError({
          code: 'RESOURCE_UNAVAILABLE',
          message: 'The deterministic terminal Brief recovery key was claimed by another run.',
          retryable: false,
          entity: input.subject.entity,
        })
      }
      effectiveFreshContext = {
        terminalReplay: {
          ...expectedTerminal,
          requestedAt: stored.requestedAt,
        },
      }
      const expectedPlan = briefBrokerPlan({
        workPlannerPlanVersion: plan.version,
        sourceCount: input.sources.length,
        freshContext: effectiveFreshContext,
      })
      if (
        hashCapabilityGraphValue(brokerRun.plan_json) !== hashCapabilityGraphValue(expectedPlan)
      ) {
        throw new ToolBrokerError({
          code: 'RESOURCE_UNAVAILABLE',
          message: 'The deterministic terminal Brief recovery plan does not match its owner.',
          retryable: false,
          entity: input.subject.entity,
        })
      }
    }

    if (
      !created.fresh &&
      !briefRunBindingMatches({
        run: brokerRun,
        requestedBy: input.requestedBy ?? null,
        agentSessionRunId: input.agentSessionRunId ?? null,
        intent,
      })
    ) {
      throw new ToolBrokerError({
        code: 'RESOURCE_UNAVAILABLE',
        message: 'The persisted Tool Broker brief is not available in this execution context.',
        retryable: false,
        entity: input.subject.entity,
      })
    }

    if (!created.fresh && brokerRun.status === 'created') {
      throw new ToolBrokerError({
        code: 'RUN_ALREADY_ACTIVE',
        message: 'The fresh Tool Broker brief is being initialized.',
        retryable: true,
        entity: input.subject.entity,
        safe_details: { broker_run_id: brokerRun.id, status: brokerRun.status },
      })
    }

    if ((brokerRun.requested_by ?? null) !== (input.requestedBy ?? null)) {
      throw new ToolBrokerError({
        code: 'RESOURCE_UNAVAILABLE',
        message: 'The persisted Tool Broker brief is not available in this execution context.',
        retryable: false,
        entity: input.subject.entity,
      })
    }
    if (brokerRun.status === 'completed' || brokerRun.status === 'partial') {
      if (!brokerRun.result_json) {
        throw new StoredBriefReplayUnavailable(brokerRun.id)
      }
      const sourceAuthorization = persistedSourceAuthorization(brokerRun)
      if (
        !sourceAuthorization ||
        !(await this.sourceAuthority.authorize(input.tenantId, sourceAuthorization))
      ) {
        throw new StoredBriefReplayUnavailable(brokerRun.id)
      }
      const persistedResultRequest = {
        tenantId: input.tenantId,
        runId: brokerRun.id,
        requestedBy: input.requestedBy ?? null,
        serverRunLineage: input.agentSessionRunId
          ? ({ kind: 'agent_session_run', runId: input.agentSessionRunId } as const)
          : null,
        binding: {
          capability_id: TOOL_BROKER_BRIEF_CAPABILITY_ID,
          capability_version: TOOL_BROKER_BRIEF_CAPABILITY_VERSION,
          adapter_key: TOOL_BROKER_BRIEF_ADAPTER_ID,
          adapter_version: TOOL_BROKER_BRIEF_ADAPTER_VERSION,
          normalized_schema_version: TOOL_BROKER_BRIEF_RESULT_SCHEMA,
          intent,
        },
        authorizeBeforeBackingRead: async (stored: unknown) => {
          const parsed = parseToolBrokerSourceSetAuthorization(stored)
          return parsed ? this.sourceAuthority.authorize(input.tenantId, parsed) : false
        },
      }
      const resolved = await this.runs.resolvePersistedResult(persistedResultRequest)
      if (!resolved || typeof resolved !== 'object' || Array.isArray(resolved)) {
        throw new StoredBriefReplayUnavailable(brokerRun.id)
      }
      const durable = record(resolved)
      const storedRereadNotice =
        parseRereadNotice(durable.fresh_reexecution) ??
        parseRereadNotice(record(brokerRun.plan_json).fresh_reexecution)
      return {
        schema: TOOL_BROKER_BRIEF_EXECUTION_SCHEMA,
        broker_run_id: brokerRun.id,
        workplanner_run_id:
          typeof durable.workplanner_run_id === 'string' ? durable.workplanner_run_id : '',
        trace_id: brokerRun.trace_id,
        status: (typeof durable.status === 'string'
          ? durable.status
          : brokerRun.status) as WorkPlannerRunSnapshot['status'],
        result: record(durable.result),
        coverage: record(durable.coverage),
        limitations: strings(durable.limitations),
        replayed: true,
        ...(storedRereadNotice ? { fresh_reexecution: storedRereadNotice } : {}),
        ...(effectiveFreshContext?.terminalReplay
          ? {
              fresh_reexecution_requested_at: effectiveFreshContext.terminalReplay.requestedAt,
            }
          : {}),
      }
    }
    const resumable = brokerRun.status === 'planning' || brokerRun.status === 'executing'
    if (brokerRun.status !== 'created' && !resumable) {
      throw new ToolBrokerError({
        code:
          brokerRun.status === 'failed' ||
          brokerRun.status === 'cancelled' ||
          brokerRun.status === 'timed_out'
            ? 'PRIOR_RUN_TERMINAL'
            : 'RUN_ALREADY_ACTIVE',
        message: `The idempotent Tool Broker brief run is ${brokerRun.status}.`,
        retryable: false,
        entity: input.subject.entity,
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
          statusMessage: 'Building a bounded multi-source brief plan.',
        })
      }
      await this.progress(
        input,
        brokerRun.id,
        resumable ? 'brief.plan.resumed' : 'brief.plan.created',
        resumable ? 'Resuming the durable brief plan.' : 'Planning independent source reads.',
        { source_count: input.sources.length, resumed: resumable }
      )
      await this.throwIfCancelled(input, brokerRun.id, null)

      const ingress = input.background ? this.loadIngressProvenance() : null
      const plannerRun = await this.planner.createRun({
        tenantId: input.tenantId,
        requestedBy: input.requestedBy ?? null,
        parentBrokerRunId: brokerRun.id,
        idempotencyKey: `toolbroker-brief:${brokerRun.id}`,
        plan,
        ...(ingress
          ? {
              ingressEnvironment: ingress.ingressEnvironment,
              ingressReleaseSha: ingress.ingressReleaseSha,
            }
          : {}),
      })
      plannerRunId = plannerRun.id
      if (brokerRun.status !== 'executing') {
        await this.runs.transition({
          tenantId: input.tenantId,
          runId: brokerRun.id,
          from: ['planning'],
          to: 'executing',
          statusMessage: 'Reading independent sources for the brief.',
        })
      }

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
        await this.progress(input, brokerRun.id, 'brief.plan.queued', 'Brief is queued.', {
          workplanner_run_id: plannerRun.id,
          execution_mode: 'background',
        })
        return {
          schema: TOOL_BROKER_BRIEF_EXECUTION_SCHEMA,
          broker_run_id: brokerRun.id,
          workplanner_run_id: plannerRun.id,
          trace_id: brokerRun.trace_id,
          status: plannerRun.status,
          result: null,
          coverage: plannerRun.coverage,
          limitations: [
            'The durable multi-source brief is still running.',
            ...(effectiveFreshContext?.startedAt
              ? [`Re-read scheduled at ${effectiveFreshContext.startedAt}; completion is pending.`]
              : effectiveFreshContext?.terminalReplay
                ? ['Re-read scheduled; completion is pending.']
                : []),
          ],
          replayed: false,
          ...(effectiveFreshContext?.terminalReplay
            ? {
                fresh_reexecution_requested_at: effectiveFreshContext.terminalReplay.requestedAt,
              }
            : {}),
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
        maxParallelism: 8,
        maxNodesPerInvocation: 16,
        leaseMs: 60_000,
      })
      for (let pass = 1; processed.shouldContinue && pass < 4; pass += 1) {
        await this.throwIfCancelled(input, brokerRun.id, plannerRun.id)
        processed = await this.planner.processQueuedRun({
          tenantId: input.tenantId,
          runId: plannerRun.id,
          workerId: `toolbroker:${brokerRun.id}`,
          maxParallelism: 8,
          maxNodesPerInvocation: 16,
          leaseMs: 60_000,
        })
      }
      await this.throwIfCancelled(input, brokerRun.id, plannerRun.id)
      const finalNode = await (this.db as any)
        .selectFrom('workplanner_node')
        .select(['status', 'output_json'])
        .where('tenant_id', '=', input.tenantId)
        .where('run_id', '=', plannerRun.id)
        .where('node_key', '=', 'final_pack')
        .executeTakeFirst()
      const internalResult = record(finalNode?.output_json)
      const sourceResolution = await this.sourceAuthority.resolve({
        tenantId: input.tenantId,
        requestedBy: input.requestedBy ?? null,
        workPlannerRunId: plannerRun.id,
        sourceScopeFacts: internalResult.source_scope_facts,
      })
      // A resumed broker may be observing a final pack synthesized by an earlier invocation. A
      // fresh-only nested source proves first publication only; it cannot authorize reusing that
      // earlier synthesis. Route through the outer fresh-Broker path instead of publishing it.
      if (resumable && sourceResolution.kind === 'fresh_only') {
        throw new StoredBriefReplayUnavailable(brokerRun.id)
      }
      if (sourceResolution.kind === 'unavailable') {
        throw new ToolBrokerError({
          code: 'RESOURCE_UNAVAILABLE',
          message: 'The brief ended without immutable source authorization.',
          retryable: false,
          entity: input.subject.entity,
        })
      }
      const result = visibleBriefResult(internalResult)
      const limitations = Array.isArray(result.limitations)
        ? result.limitations
            .map((item) => record(item).message)
            .filter((item): item is string => typeof item === 'string')
            .slice(0, 64)
        : []
      if (processed.run.status !== 'completed') {
        limitations.push('The brief ended before every planned source produced a complete result.')
      }
      if (sourceResolution.kind === 'fresh_only') {
        limitations.push(...sourceResolution.limitations)
      }
      const nestedRereadNotice =
        sourceResolution.kind === 'fresh_only'
          ? sourceResolution.nested_runs.find((entry) => entry.fresh_reexecution)?.fresh_reexecution
          : undefined
      const completedRereadNotice = effectiveFreshContext
        ? toolBrokerRereadNotice(new Date().toISOString())
        : undefined
      const effectiveRereadNotice = completedRereadNotice ?? nestedRereadNotice
      const output: ExecuteToolBrokerBriefOutput = {
        schema: TOOL_BROKER_BRIEF_EXECUTION_SCHEMA,
        broker_run_id: brokerRun.id,
        workplanner_run_id: plannerRun.id,
        trace_id: brokerRun.trace_id,
        status: processed.run.status,
        result,
        coverage: processed.run.coverage,
        limitations: [...new Set(limitations)],
        replayed: false,
        ...(effectiveRereadNotice ? { fresh_reexecution: effectiveRereadNotice } : {}),
        ...(effectiveFreshContext?.terminalReplay
          ? {
              fresh_reexecution_requested_at: effectiveFreshContext.terminalReplay.requestedAt,
            }
          : {}),
      }
      const successful =
        processed.run.status === 'completed' && result.schema === TOOL_BROKER_BRIEF_RESULT_SCHEMA
      const terminalTransition: Parameters<ToolBrokerRunService['transition']>[0] = {
        tenantId: input.tenantId,
        runId: brokerRun.id,
        from: ['executing'],
        to: successful ? 'completed' : 'partial',
        statusMessage: successful
          ? 'Multi-source brief completed.'
          : 'Multi-source brief ended with explicit coverage limits.',
        result: {
          workplanner_run_id: output.workplanner_run_id,
          status: output.status,
          result: output.result,
          coverage: output.coverage,
          limitations: output.limitations,
          ...(output.fresh_reexecution ? { fresh_reexecution: output.fresh_reexecution } : {}),
          ...(output.fresh_reexecution_requested_at
            ? {
                fresh_reexecution_requested_at: output.fresh_reexecution_requested_at,
              }
            : {}),
        },
        coverage: output.coverage,
        metrics: {
          node_count: processed.run.nodes?.length ?? 0,
          source_count: input.sources.length,
        },
        ...(sourceResolution.kind === 'exact'
          ? { sourceAuthorization: sourceResolution.source_authorization }
          : {}),
      }
      if (!(await this.sourceAuthority.authorizeResolution(input.tenantId, sourceResolution))) {
        throw new ToolBrokerError({
          code: 'RESOURCE_UNAVAILABLE',
          message: 'A brief source was revoked before the terminal result could be published.',
          retryable: false,
          entity: input.subject.entity,
        })
      }
      await this.runs.transition(terminalTransition)
      return output
    } catch (error) {
      const cancelled =
        (error instanceof ToolBrokerError && error.code === 'CANCELLED') ||
        (await this.runs.isCancellationRequested(input.tenantId, brokerRun.id).catch(() => false))
      if (
        plannerRunId &&
        (cancelled || (error instanceof ToolBrokerError && error.code === 'TOOL_DISABLED'))
      ) {
        await this.planner.requestCancellation(input.tenantId, plannerRunId).catch(() => undefined)
      }
      await this.finalizeFailure(input.tenantId, brokerRun.id, cancelled, failurePayload(error))
      throw error
    }
  }

  private async throwIfCancelled(
    input: ExecuteToolBrokerBriefInput,
    brokerRunId: string,
    workplannerRunId: string | null
  ): Promise<void> {
    const cancelled =
      (await this.runs.isCancellationRequested(input.tenantId, brokerRunId)) ||
      (input.shouldCancel ? await input.shouldCancel() : false)
    if (!cancelled) return
    if (workplannerRunId) await this.planner.requestCancellation(input.tenantId, workplannerRunId)
    throw new ToolBrokerError({
      code: 'CANCELLED',
      message: 'The multi-source brief was cancelled.',
      retryable: false,
      entity: input.subject.entity,
    })
  }

  private async progress(
    input: ExecuteToolBrokerBriefInput,
    runId: string,
    eventType: string,
    label: string,
    safeDetail: Record<string, unknown>
  ): Promise<void> {
    await this.runs
      .appendEvent({
        tenantId: input.tenantId,
        runId,
        category: 'semantic_progress',
        eventType,
        phase: 'executing',
        status: 'running',
        safeDetail,
      })
      .catch(() => undefined)
    await Promise.resolve(
      input.onProgress?.({ progressKey: `tool_broker:${runId}:${eventType}`, label })
    ).catch(() => undefined)
  }

  private async finalizeFailure(
    tenantId: string,
    runId: string,
    cancelled: boolean,
    payload: Record<string, unknown>
  ): Promise<void> {
    await this.runs
      .transition({
        tenantId,
        runId,
        from: ['created', 'planning', 'executing', 'cancel_requested'],
        to: cancelled ? 'cancelled' : 'failed',
        statusMessage: cancelled
          ? 'Multi-source brief was cancelled.'
          : 'Multi-source brief failed.',
        error: payload,
      })
      .catch(() => undefined)
  }
}
