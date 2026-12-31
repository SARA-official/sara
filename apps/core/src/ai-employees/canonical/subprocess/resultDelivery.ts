import { agentSessionScope, getSubprocessDeliveryChildRun, getSubprocessDeliveryChildSession, getSubprocessDeliveryParentRun, lockBlockedSubprocessDeliveryParentSession, lockSubprocessDeliveryParentSession, wakeSubprocessDeliveryParentSession } from '../../../db/repositories/agentSession'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { sql, type Kysely, type Selectable, type Transaction } from 'kysely'

import type {
  AgentSessionTable,
  AgentSubprocessDispatchTable,
  AgentSubprocessResultTable,
  Database,
} from '../../../config/database'
import {
  EVIDENCE_RESEARCH_CHILD_CAPABILITY_ID,
  EVIDENCE_RESEARCH_CHILD_CAPABILITY_VERSION,
  evidenceResearchChildBindingSchema,
} from './contracts'
import {
  fanoutRuntimeEvent,
  persistRuntimeEventInTransaction,
  runtimeEventDedupId,
  type RuntimeEventFanout,
} from '../runtime/emitRuntimeEvent'
import {
  runtimeEventDraftForWaitTransition,
  wakeSessionForWaitInTransaction,
} from '../runtime/WaitRequestRuntime'
import { WaitRequestService, type WaitRequest } from '../runtime/WaitRequestService'
import {
  getDatabaseTenantContext,
  runWithDatabaseTenantContext,
} from '../../../services/DatabaseTenantContext'
import type {
  AnyRuntimeEventDraft,
  RuntimeEventDraft,
  RuntimeEventEnvelope,
} from '../runtime/runtimeEvents'
import type { SubprocessDeliveryKillBoundaryHarness } from './outbox'
import { subprocessReviewedResultIdentity } from './result'
import { appendSubprocessResultPendingEventInTransaction } from './resultPendingInput'
import {
  acknowledgeSubprocessDeliveryInTransaction,
  blockSubprocessDeliveryInTransaction,
  deferBusyChatSubprocessDeliveryInTransaction,
  leaseNextSubprocessDelivery,
  recordSubprocessDeliveryFailureInTransaction,
  SubprocessDeliveryFenceError,
  SubprocessResultConflictError,
  type LeasedSubprocessOwnerDelivery,
} from './resultPersistence'

type ResultRow = Selectable<AgentSubprocessResultTable>
type DispatchRow = Selectable<AgentSubprocessDispatchTable>
type SessionRow = Selectable<AgentSessionTable>

const DEFAULT_LEASE_DURATION_MS = 30_000
const DEFAULT_RETRY_POLICY = Object.freeze({
  initialDelayMs: 1_000,
  multiplier: 2,
  maximumDelayMs: 60_000,
  maximumAttempts: 8,
})
const TERMINAL_PARENT_STATUSES = new Set([
  'done',
  'completed',
  'cancelled',
  'failed',
  'paused',
  'escalated',
])

export interface SubprocessResultDeliverySweepInput {
  tenantId?: string | null
  /** Exact post-commit child delivery; normal Heartbeat scans remain unchanged. */
  resultId?: string
  limit?: number
  now?: Date
  /** Production reads this per attempt; fixed `now` remains available for deterministic tests. */
  clock?: () => Date
  leaseOwner?: string
  leaseDurationMs?: number
  eventFanout?: RuntimeEventFanout
  onEventFanoutError?: (
    error: unknown,
    context: { stage: keyof RuntimeEventFanout; eventId: string }
  ) => void
  killBoundary?: SubprocessDeliveryKillBoundaryHarness
}

export interface SubprocessResultDeliverySweepResult {
  scanned: number
  leased: number
  delivered: number
  deliveryBlocked: number
  retried: number
  deferred: number
  waitsResolved: number
  sessionsWoken: number
  eventsPersisted: number
  errors: number
}

type StoredEvent = {
  event: RuntimeEventEnvelope
  deduplicated: boolean
}

type DeliveryTransactionResult = {
  outcome: 'delivered' | 'delivery_blocked' | 'deferred'
  waitResolved: boolean
  sessionWoken: boolean
  events: StoredEvent[]
}

type TerminalChatResearchCandidate = {
  terminalStatus: 'completed' | 'deadline_exceeded'
  threadId: string
  requesterUserId: string
  childSessionId: string
  childRunId: string
  brokerRunId: string
  evidenceResearchRunId: string
  workPlannerRunId: string
  resultKind: string
  reviewRevisionHash: string
  content: string
  sources: Record<string, unknown>[]
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function uniqueRefs(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((item): item is string => typeof item === 'string'))].sort()
}

function resultRef(resultId: string) {
  return { ref_kind: 'subprocess_result' as const, ref_id: resultId }
}

function subprocessRef(subprocessId: string) {
  return { ref_kind: 'subprocess' as const, ref_id: subprocessId }
}

function expectedBusinessDeliveryIdentity(
  result: Pick<ResultRow, 'id' | 'tenant_id' | 'subprocess_id'>,
  dispatch: Pick<DispatchRow, 'owner_employee_id' | 'parent_session_id'>
): string {
  return [
    'subprocess-result-delivery.v1',
    result.tenant_id,
    result.id,
    result.subprocess_id,
    dispatch.owner_employee_id,
    dispatch.parent_session_id,
  ].join(':')
}

function assertLeasedBinding(
  leased: Readonly<LeasedSubprocessOwnerDelivery>,
  result: ResultRow,
  dispatch: DispatchRow
): void {
  const expectedIdentity = expectedBusinessDeliveryIdentity(result, dispatch)
  if (
    leased.result.id !== result.id ||
    leased.result.tenantId !== result.tenant_id ||
    leased.result.subprocessId !== result.subprocess_id ||
    leased.target.tenantId !== dispatch.tenant_id ||
    leased.target.ownerEmployeeId !== dispatch.owner_employee_id ||
    leased.target.parentSessionId !== dispatch.parent_session_id ||
    leased.businessDeliveryIdentity !== expectedIdentity
  ) {
    throw new SubprocessResultConflictError(
      'leased result no longer matches its immutable owner-parent delivery binding'
    )
  }
}

function subprocessTerminalEventDraft(
  result: ResultRow,
  dispatch: DispatchRow,
  now: Date
): AnyRuntimeEventDraft | null {
  const base = {
    event_id: runtimeEventDedupId(
      'subprocess-result',
      result.id,
      result.terminal_status,
      'owner-available'
    ),
    tenant_id: result.tenant_id,
    session_id: dispatch.parent_session_id,
    run_id: dispatch.parent_run_id,
    step_id: dispatch.parent_step_id,
    occurred_at: now.toISOString(),
  }
  const refs = {
    subject_ref: subprocessRef(result.subprocess_id),
    result_ref: resultRef(result.id),
  }

  if (result.terminal_status === 'completed' || result.terminal_status === 'needs_input') {
    return {
      ...base,
      type: 'subprocess.completed',
      payload_json: {
        status_key: result.terminal_status === 'needs_input' ? 'needs_input' : 'completed',
        state: result.terminal_status,
        ...refs,
      },
    }
  }
  if (result.terminal_status === 'cancelled') {
    // P12 owns the cancellation producer. P11 delivers the durable ref but never fabricates the
    // subprocess.cancelled lifecycle event.
    return null
  }

  const errorCode =
    result.terminal_status === 'budget_exhausted'
      ? 'SUBPROCESS_BUDGET_EXHAUSTED'
      : result.terminal_status === 'deadline_exceeded'
        ? 'SUBPROCESS_DEADLINE_EXCEEDED'
        : 'SUBPROCESS_FAILED'
  return {
    ...base,
    type: 'subprocess.failed',
    payload_json: {
      status_key: 'failed',
      state: result.terminal_status,
      retryable: false,
      error_code: errorCode,
      ...refs,
    },
  }
}

function deliveryBlockedEventDraft(
  result: ResultRow,
  dispatch: DispatchRow,
  now: Date
): RuntimeEventDraft<'subprocess.delivery_blocked'> {
  return {
    event_id: runtimeEventDedupId('subprocess-result', result.id, 'delivery-blocked'),
    tenant_id: result.tenant_id,
    session_id: dispatch.parent_session_id,
    run_id: dispatch.parent_run_id,
    step_id: dispatch.parent_step_id,
    occurred_at: now.toISOString(),
    type: 'subprocess.delivery_blocked',
    payload_json: {
      status_key: 'blocked',
      state: 'delivery_blocked',
      retryable: false,
      error_code: 'SUBPROCESS_DELIVERY_BLOCKED',
      subject_ref: subprocessRef(result.subprocess_id),
      result_ref: resultRef(result.id),
    },
  }
}

async function loadFencedContext(
  trx: Transaction<Database>,
  leased: Readonly<LeasedSubprocessOwnerDelivery>,
  now: Date
): Promise<{ result: ResultRow; dispatch: DispatchRow }> {
  const result = await trx
    .selectFrom('agent_subprocess_result')
    .selectAll()
    .where('tenant_id', '=', leased.result.tenantId)
    .where('id', '=', leased.result.id)
    .where('outbox_state', '=', 'delivering')
    .where('lease_owner', '=', leased.lease.owner)
    .where('lease_generation', '=', leased.lease.generation)
    .where('lease_until', '>', sql<Date>`statement_timestamp()`)
    .forUpdate()
    .executeTakeFirst()
  if (!result) throw new SubprocessDeliveryFenceError()

  const dispatch = await trx
    .selectFrom('agent_subprocess_dispatch')
    .selectAll()
    .where('tenant_id', '=', result.tenant_id)
    .where('id', '=', result.subprocess_id)
    .executeTakeFirst()
  if (!dispatch) {
    throw new SubprocessResultConflictError('subprocess dispatch disappeared during delivery')
  }
  assertLeasedBinding(leased, result, dispatch)
  return { result, dispatch }
}

async function setDeliveryBlocked(
  trx: Transaction<Database>,
  input: {
    leased: Readonly<LeasedSubprocessOwnerDelivery>
    result: ResultRow
    dispatch: DispatchRow
    parent: SessionRow | null
    reason: string
    now: Date
  }
): Promise<DeliveryTransactionResult> {
  await blockSubprocessDeliveryInTransaction(trx, {
    tenantId: input.result.tenant_id,
    resultId: input.result.id,
    leaseOwner: input.leased.lease.owner,
    leaseGeneration: input.leased.lease.generation,
    observedAt: input.now,
    reason: input.reason,
  })

  const events: StoredEvent[] = []
  // A terminal parent must keep its terminal P08 event last. Missing or foreign-owner sessions
  // are not valid targets. The durable blocked row remains the operator-visible authority there.
  if (
    input.parent &&
    input.parent.agent_id === input.dispatch.owner_employee_id &&
    !TERMINAL_PARENT_STATUSES.has(input.parent.status)
  ) {
    events.push(
      await persistRuntimeEventInTransaction(
        trx,
        deliveryBlockedEventDraft(input.result, input.dispatch, input.now)
      )
    )
  }
  return {
    outcome: 'delivery_blocked',
    waitResolved: false,
    sessionWoken: false,
    events,
  }
}

async function appendResultPendingInput(
  trx: Transaction<Database>,
  result: ResultRow,
  dispatch: DispatchRow,
  now: Date
): Promise<void> {
  try {
    await appendSubprocessResultPendingEventInTransaction(trx, {
      tenantId: result.tenant_id,
      sessionId: dispatch.parent_session_id,
      subprocessId: result.subprocess_id,
      resultId: result.id,
      terminalStatus: result.terminal_status,
      now,
    })
  } catch (error) {
    if (error instanceof Error && error.message.startsWith('SUBPROCESS_RESULT_CONFLICT:')) {
      throw new SubprocessResultConflictError(
        'pending-input dedupe identity belongs to a different subprocess result'
      )
    }
    throw error
  }
}

async function loadTerminalChatResearchCandidate(
  trx: Transaction<Database>,
  result: ResultRow,
  dispatch: DispatchRow,
  parent: SessionRow
): Promise<TerminalChatResearchCandidate | null> {
  const deadlineFailure = result.terminal_status === 'deadline_exceeded'
  if (
    (!deadlineFailure && result.terminal_status !== 'completed') ||
    parent.session_type !== 'chat' ||
    parent.source_entity_type !== 'chat_thread' ||
    !parent.source_entity_id
  ) {
    return null
  }

  const brokers = await trx
    .selectFrom('tool_broker_run')
    .selectAll()
    .where('tenant_id', '=', result.tenant_id)
    .where('agent_session_id', '=', dispatch.child_session_id)
    .where('capability_id', '=', EVIDENCE_RESEARCH_CHILD_CAPABILITY_ID)
    .where('capability_version', '=', EVIDENCE_RESEARCH_CHILD_CAPABILITY_VERSION)
    .where(
      sql<boolean>`execution_snapshot_json->'child_binding' @> ${JSON.stringify({ dispatch_id: dispatch.id })}::jsonb`
    )
    .limit(2)
    .execute()
  if (brokers.length === 0) return null
  if (brokers.length !== 1) return null

  const broker = brokers[0]
  const bindingResult = evidenceResearchChildBindingSchema.safeParse(
    asRecord(broker.execution_snapshot_json).child_binding
  )
  if (!bindingResult.success) return null
  const binding = bindingResult.data
  const refs = Array.isArray(dispatch.context_refs_json)
    ? dispatch.context_refs_json.map(asRecord)
    : []
  const sourceRefs = refs.filter(
    (ref) => ref.ref_type === 'source_chat_turn' && ref.ref_id === binding.source_chat_turn_id
  )
  const graphRefs = refs.filter(
    (ref) =>
      ref.ref_type === 'capability_graph_snapshot' &&
      ref.ref_id === binding.capability_graph_snapshot_id
  )
  const dispatchBudget = asRecord(dispatch.budget_reserved_json)
  const dispatchScopes = asRecord(dispatch.write_scope_json).data_scopes
  const boundScopes = [...binding.data_scopes].sort()
  const persistedScopes = Array.isArray(dispatchScopes)
    ? dispatchScopes.filter((scope): scope is string => typeof scope === 'string').sort()
    : []

  if (
    binding.tenant_id !== result.tenant_id ||
    binding.dispatch_id !== dispatch.id ||
    binding.parent_session_id !== dispatch.parent_session_id ||
    binding.parent_run_id !== dispatch.parent_run_id ||
    binding.child_session_id !== dispatch.child_session_id ||
    binding.agent_id !== dispatch.owner_employee_id ||
    binding.capability_id !== broker.capability_id ||
    binding.capability_version !== broker.capability_version ||
    binding.capability_graph_snapshot_id !== broker.capability_graph_snapshot_id ||
    broker.agent_session_run_id !== binding.child_run_id ||
    broker.requested_by !== binding.requested_by_user_id ||
    parent.id !== binding.parent_session_id ||
    parent.agent_id !== binding.agent_id ||
    binding.deadline_at !== dispatch.deadline_at.toISOString() ||
    dispatchBudget.input_tokens !== binding.budget_reserved.input_tokens ||
    dispatchBudget.output_tokens !== binding.budget_reserved.output_tokens ||
    dispatchBudget.tool_calls !== binding.budget_reserved.tool_calls ||
    dispatchBudget.cost_micros !== binding.budget_reserved.cost_micros ||
    boundScopes.length !== persistedScopes.length ||
    boundScopes.some((scope, index) => scope !== persistedScopes[index]) ||
    sourceRefs.length !== 1 ||
    graphRefs.length !== 1
  ) {
    return null
  }

  const [parentRun, parentTurn, childSession, childRun] = await Promise.all([
    getSubprocessDeliveryParentRun(agentSessionScope(result.tenant_id, trx), { sessionId: binding.parent_session_id, runId: binding.parent_run_id }),
    trx
      .selectFrom('chat_turn')
      .select([
        'id',
        'tenant_id',
        'thread_id',
        'requested_by_user_id',
        'agent_id',
        'agent_session_id',
        'active_run_id',
        'status',
      ])
      .where('tenant_id', '=', result.tenant_id)
      .where('id', '=', binding.source_chat_turn_id)
      .executeTakeFirst(),
    getSubprocessDeliveryChildSession(agentSessionScope(result.tenant_id, trx), { sessionId: binding.child_session_id }),
    getSubprocessDeliveryChildRun(agentSessionScope(result.tenant_id, trx), { sessionId: binding.child_session_id, runId: binding.child_run_id }),
  ])
  if (
    !parentRun?.finished_at ||
    (parentRun.chat_turn_id !== null && parentRun.chat_turn_id !== binding.source_chat_turn_id) ||
    (parentTurn &&
      (parentTurn.thread_id !== parent.source_entity_id ||
        parentTurn.requested_by_user_id !== binding.requested_by_user_id ||
        parentTurn.agent_id !== binding.agent_id ||
        parentTurn.agent_session_id !== binding.parent_session_id ||
        (parentTurn.active_run_id !== null && parentTurn.active_run_id !== binding.parent_run_id) ||
        parentTurn.status !== 'completed')) ||
    !childSession ||
    childSession.source_entity_type !== 'agent_subprocess_dispatch' ||
    childSession.source_entity_id !== dispatch.id ||
    childSession.agent_id !== binding.agent_id ||
    childSession.active_run_id !== binding.child_run_id ||
    childSession.status !== (deadlineFailure ? 'failed' : 'completed') ||
    !childRun?.finished_at ||
    childRun.chat_turn_id !== null ||
    !(deadlineFailure
      ? ['deadline_exceeded', 'wait_for_dependency'].includes(childRun.stop_reason ?? '')
      : ['completed', 'wait_for_dependency'].includes(childRun.stop_reason ?? ''))
  ) {
    return null
  }

  const handoffInternals = await import('../../../workplanner/WorkPlannerChatHandoffService').then(
    (module) => module.workPlannerChatHandoffInternals
  )
  const workPlannerRunId = handoffInternals.terminalHandoffWorkPlannerRunId(broker)
  if (
    !workPlannerRunId ||
    (deadlineFailure
      ? broker.status !== 'timed_out'
      : !['partial', 'completed'].includes(broker.status))
  ) {
    return null
  }
  const pack = asRecord(result.result_json)
  const researchRef = pack.research_run_ref
  const researchRefId =
    typeof researchRef === 'string' && researchRef.startsWith('evidence_research_run:')
      ? researchRef.slice('evidence_research_run:'.length)
      : null
  if (!deadlineFailure && !researchRefId) return null
  const researchRowsQuery = trx
    .selectFrom('evidence_research_run')
    .select([
      'id',
      'tenant_id',
      'user_id',
      'thread_id',
      'tool_broker_run_id',
      'workplanner_run_id',
      'execution_strategy',
      'status',
    ])
    .where('tenant_id', '=', result.tenant_id)
    .where('tool_broker_run_id', '=', broker.id)
    .where('workplanner_run_id', '=', workPlannerRunId)
    .where('execution_strategy', '=', 'workplanner_v2')
  const researchRuns = researchRefId
    ? await researchRowsQuery.where('id', '=', researchRefId).limit(2).execute()
    : await researchRowsQuery.limit(2).execute()
  if (researchRuns.length !== 1) return null
  const researchRun = researchRuns[0]
  const evidenceResearchRunId = researchRun.id
  if (researchRefId && researchRefId !== evidenceResearchRunId) return null
  const planner = await trx
    .selectFrom('workplanner_run')
    .select([
      'id',
      'tenant_id',
      'parent_broker_run_id',
      'capability_id',
      'capability_version',
      'operation_deadline_at',
      'status',
      'plan_json',
      'partial_result_json',
      'final_result_json',
      'coverage_json',
    ])
    .where('tenant_id', '=', result.tenant_id)
    .where('id', '=', workPlannerRunId)
    .executeTakeFirst()
  if (
    !researchRun ||
    (researchRun.user_id !== null && researchRun.user_id !== binding.requested_by_user_id) ||
    (researchRun.thread_id !== null && researchRun.thread_id !== parent.source_entity_id) ||
    researchRun.tool_broker_run_id !== broker.id ||
    researchRun.workplanner_run_id !== workPlannerRunId ||
    researchRun.execution_strategy !== 'workplanner_v2' ||
    (deadlineFailure
      ? researchRun.status !== 'failed'
      : !['completed', 'completed_with_warnings'].includes(researchRun.status)) ||
    !planner ||
    planner.parent_broker_run_id !== broker.id ||
    planner.capability_id !== EVIDENCE_RESEARCH_CHILD_CAPABILITY_ID ||
    planner.capability_version !== EVIDENCE_RESEARCH_CHILD_CAPABILITY_VERSION ||
    (deadlineFailure
      ? planner.status !== 'timed_out'
      : !['completed', 'partial'].includes(planner.status))
  ) {
    return null
  }

  if (deadlineFailure || childRun.stop_reason === 'wait_for_dependency') {
    const matchingWaits = await trx
      .selectFrom('agent_session_wait')
      .selectAll()
      .where('tenant_id', '=', result.tenant_id)
      .where('session_id', '=', binding.child_session_id)
      .where('run_id', '=', binding.child_run_id)
      .where('kind', '=', 'dependency')
      .where('status', 'in', ['open', 'resolved'])
      .execute()
    const boundWaits = matchingWaits.filter((wait) => {
      const dependency = handoffInternals.workPlannerDependencyFromWait(wait.payload_json)
      return Boolean(
        dependency &&
        dependency.workplanner_run_id === workPlannerRunId &&
        dependency.broker_run_id === broker.id &&
        dependency.evidence_research_run_id === researchRun.id &&
        dependency.dispatch_id === dispatch.id &&
        dependency.child_session_id === binding.child_session_id &&
        dependency.child_run_id === binding.child_run_id
      )
    })
    if (matchingWaits.length !== boundWaits.length || boundWaits.length !== 1) return null

    const resolution = asRecord(boundWaits[0]?.resolution_json)
    if (
      boundWaits[0]?.status !== 'resolved' ||
      resolution.schema !== handoffInternals.WORKPLANNER_DEPENDENCY_WAIT_SCHEMA ||
      resolution.dispatch_id !== dispatch.id ||
      resolution.result_id !== result.id ||
      resolution.terminal_status !== result.terminal_status
    ) {
      return null
    }
  }

  const persistedNodes = await trx
    .selectFrom('workplanner_node')
    .select(['node_type', 'status', 'input_json', 'output_json'])
    .where('tenant_id', '=', result.tenant_id)
    .where('run_id', '=', workPlannerRunId)
    .orderBy('created_at', 'asc')
    .execute()
  const planNodes = Array.isArray(asRecord(planner.plan_json).nodes)
    ? (asRecord(planner.plan_json).nodes as unknown[])
    : []
  if (
    planNodes.length === 0 ||
    !planNodes.every((node) =>
      handoffInternals.exactChildBindingMatches(
        asRecord(asRecord(node).input).child_binding,
        binding
      )
    ) ||
    persistedNodes.length === 0 ||
    !persistedNodes.every((node) =>
      handoffInternals.exactChildBindingMatches(asRecord(node.input_json).child_binding, binding)
    )
  ) {
    return null
  }
  const finalNodes = persistedNodes.filter((node) => node.node_type === 'final_pack')
  if (deadlineFailure) {
    const allowedFailureKeys = ['reason_code', 'schema', 'status']
    if (Object.hasOwn(pack, 'research_run_ref')) allowedFailureKeys.push('research_run_ref')
    if (
      result.terminal_status !== 'deadline_exceeded' ||
      pack.schema !== 'sara.evidence-research.child-terminal-failure.v1' ||
      pack.status !== 'deadline_exceeded' ||
      pack.reason_code !== 'dispatch_deadline_exceeded' ||
      Object.keys(pack).sort().join('\0') !== allowedFailureKeys.sort().join('\0') ||
      (Object.hasOwn(pack, 'research_run_ref') &&
        pack.research_run_ref !== `evidence_research_run:${evidenceResearchRunId}`) ||
      !['deadline_exceeded', 'wait_for_dependency'].includes(childRun.stop_reason ?? '') ||
      finalNodes.length > 1
    ) {
      return null
    }

    const partial = asRecord(planner.final_result_json ?? planner.partial_result_json)
    if (
      partial.schema !== 'sara.workplanner.result.v1' ||
      partial.status !== 'timed_out' ||
      !Array.isArray(partial.completed_nodes) ||
      partial.completed_nodes.some((node) => typeof node !== 'string') ||
      !Array.isArray(partial.usable_evidence) ||
      !Array.isArray(partial.coverage_gaps) ||
      partial.coverage_gaps.some((gap) => typeof gap !== 'string')
    ) {
      return null
    }
    const usableEvidence = partial.usable_evidence.map(asRecord)
    if (
      usableEvidence.some(
        (entry) =>
          !Array.isArray(entry.refs) || entry.refs.some((ref: unknown) => typeof ref !== 'string')
      )
    ) {
      return null
    }
    const refs = uniqueRefs(usableEvidence.flatMap((entry) => entry.refs as unknown[]))
    const gaps = partial.coverage_gaps
      .map((gap) =>
        (gap as string)
          .replace(/\p{Cc}+/gu, ' ')
          .replace(/\s+/g, ' ')
          .trim()
          .slice(0, 256)
      )
      .filter(Boolean)
    const gapSummary = gaps.length
      ? ` Coverage gaps recorded: ${gaps.slice(0, 6).join('; ')}${gaps.length > 6 ? `; and ${gaps.length - 6} more` : ''}.`
      : ' No coverage gaps were recorded.'
    const completedCount = partial.completed_nodes.length
    const content =
      `This research hit its deadline before a final report was produced. ` +
      `${completedCount} work steps completed and ${refs.length} usable evidence references were preserved.` +
      gapSummary +
      ' The research is incomplete; review its Research run before drawing conclusions.'
    const reviewedResultIdentity = subprocessReviewedResultIdentity(result.result_json)
    return {
      terminalStatus: 'deadline_exceeded',
      threadId: parent.source_entity_id,
      requesterUserId: binding.requested_by_user_id,
      childSessionId: binding.child_session_id,
      childRunId: binding.child_run_id,
      brokerRunId: broker.id,
      evidenceResearchRunId,
      workPlannerRunId,
      resultKind: reviewedResultIdentity.result_kind,
      reviewRevisionHash: reviewedResultIdentity.review_revision_hash,
      content,
      sources: handoffInternals.messageSourcesFromEvidenceRefs(refs),
    }
  }

  if (
    finalNodes.length !== 1 ||
    finalNodes[0]?.status !== 'completed' ||
    !isDeepStrictEqual(finalNodes[0]?.output_json, result.result_json)
  ) {
    return null
  }
  const validFinalPack = handoffInternals.validateEvidenceResearchFinalPack({
    output: result.result_json,
    researchRunId: evidenceResearchRunId,
    expectedOutputSchema: dispatch.expected_output_schema_json,
  })
  if (!validFinalPack || typeof pack.answer !== 'string' || !pack.answer.trim()) return null
  const reviewedResultIdentity = subprocessReviewedResultIdentity(result.result_json)
  const deliveryText = (
    await import('../../../services/evidence-research/ResearchSynthesisSelection')
  ).normalizeEvidenceResearchDeliveryText(pack.answer)
  if (!deliveryText) return null
  const finalRefs = uniqueRefs(pack.evidence_refs)
  const persistedRefs = uniqueRefs(
    Array.isArray(result.evidence_refs_json)
      ? result.evidence_refs_json.map((item) => asRecord(item).evidence_ref)
      : []
  )
  if (
    finalRefs.length !== persistedRefs.length ||
    finalRefs.some((ref, index) => ref !== persistedRefs[index])
  ) {
    return null
  }

  return {
    terminalStatus: 'completed',
    threadId: parent.source_entity_id,
    requesterUserId: binding.requested_by_user_id,
    childSessionId: binding.child_session_id,
    childRunId: binding.child_run_id,
    brokerRunId: broker.id,
    evidenceResearchRunId,
    workPlannerRunId,
    resultKind: reviewedResultIdentity.result_kind,
    reviewRevisionHash: reviewedResultIdentity.review_revision_hash,
    content: deliveryText,
    sources: handoffInternals.messageSourcesFromEvidenceRefs(pack.evidence_refs),
  }
}

async function scheduleParentIfUnparked(
  trx: Transaction<Database>,
  parent: SessionRow,
  now: Date
): Promise<boolean> {
  if (
    parent.lock_status === 'processing' ||
    parent.status === 'paused' ||
    (parent.next_recheck_at !== null && parent.next_recheck_at.getTime() <= now.getTime())
  ) {
    return false
  }
  const openWait = await trx
    .selectFrom('agent_session_wait')
    .select('request_id')
    .where('tenant_id', '=', parent.tenant_id)
    .where('session_id', '=', parent.id)
    .where('status', '=', 'open')
    .executeTakeFirst()
  if (openWait) return false

  const updated = await wakeSubprocessDeliveryParentSession(agentSessionScope(parent.tenant_id, trx), { sessionId: parent.id, sessionVersion: parent.session_version, now: now })
  return Boolean(updated)
}

/**
 * One business delivery. Wait transition, pending input, P08 events, session wake and outbox ACK
 * commit or roll back together. Queue scheduling and legacy fanout are deliberately outside.
 */
export async function deliverLeasedSubprocessResult(
  db: Kysely<Database>,
  leased: Readonly<LeasedSubprocessOwnerDelivery>,
  input: {
    now: Date
    killBoundary?: SubprocessDeliveryKillBoundaryHarness
  }
): Promise<DeliveryTransactionResult> {
  return db.transaction().execute(async (trx) => {
    const { result, dispatch } = await loadFencedContext(trx, leased, input.now)
    const parent = (await lockSubprocessDeliveryParentSession(agentSessionScope(result.tenant_id, trx), { sessionId: dispatch.parent_session_id })) as SessionRow | undefined

    if (!parent) {
      return setDeliveryBlocked(trx, {
        leased,
        result,
        dispatch,
        parent: null,
        reason: 'parent_session_missing',
        now: input.now,
      })
    }
    if (parent.agent_id !== dispatch.owner_employee_id) {
      return setDeliveryBlocked(trx, {
        leased,
        result,
        dispatch,
        parent,
        reason: 'parent_owner_mismatch',
        now: input.now,
      })
    }

    const terminalChatCandidate = await loadTerminalChatResearchCandidate(
      trx,
      result,
      dispatch,
      parent
    )
    if (terminalChatCandidate) {
      const { ChatTurnLifecycleService } =
        await import('../../../services/chat/ChatTurnLifecycleService')
      const terminalDelivery = await new ChatTurnLifecycleService(
        trx as any
      ).deliverTerminalSubprocessResultInTransaction({
        tenantId: result.tenant_id,
        threadId: terminalChatCandidate.threadId,
        requesterUserId: terminalChatCandidate.requesterUserId,
        sessionId: parent.id,
        parentRunId: dispatch.parent_run_id,
        parentSessionVersion: Number(parent.session_version),
        expectedParentActiveRunId: parent.active_run_id,
        decisionStateBefore: parent.decision_state,
        dispatchId: dispatch.id,
        subprocessId: result.subprocess_id,
        resultId: result.id,
        terminalStatus: terminalChatCandidate.terminalStatus,
        businessDeliveryIdentity: leased.businessDeliveryIdentity,
        deliveryLeaseOwner: leased.lease.owner,
        deliveryLeaseGeneration: leased.lease.generation,
        childSessionId: terminalChatCandidate.childSessionId,
        childRunId: terminalChatCandidate.childRunId,
        brokerRunId: terminalChatCandidate.brokerRunId,
        evidenceResearchRunId: terminalChatCandidate.evidenceResearchRunId,
        workPlannerRunId: terminalChatCandidate.workPlannerRunId,
        resultKind: terminalChatCandidate.resultKind,
        reviewRevisionHash: terminalChatCandidate.reviewRevisionHash,
        content: terminalChatCandidate.content,
        sources: terminalChatCandidate.sources,
        now: input.now,
        beforeAck: async () => {
          await input.killBoundary?.checkpoint({
            checkpoint: 'after_business_delivery_before_outbox_ack',
            resultId: result.id,
            businessDeliveryIdentity: leased.businessDeliveryIdentity,
            leaseGeneration: leased.lease.generation,
          })
        },
      })

      if (terminalDelivery.kind === 'busy') {
        await deferBusyChatSubprocessDeliveryInTransaction(trx, {
          tenantId: result.tenant_id,
          resultId: result.id,
          leaseOwner: leased.lease.owner,
          leaseGeneration: leased.lease.generation,
          observedAt: input.now,
        })
        await trx
          .updateTable('workplanner_run')
          .set({ status_message: 'waiting_for_chat_thread', updated_at: input.now })
          .where('tenant_id', '=', result.tenant_id)
          .where('id', '=', terminalChatCandidate.workPlannerRunId)
          .where('parent_broker_run_id', '=', terminalChatCandidate.brokerRunId)
          .executeTakeFirst()
        return {
          outcome: 'deferred',
          waitResolved: false,
          sessionWoken: false,
          events: [],
        }
      }

      const statusMessage =
        terminalDelivery.kind === 'assistant_message'
          ? 'chat_result_delivered'
          : terminalDelivery.receipt.reason === 'thread_unavailable'
            ? 'chat_result_inbox_only_thread_unavailable'
            : 'chat_result_inbox_only_requester_access_unavailable'
      const updatedPlanner = await trx
        .updateTable('workplanner_run')
        .set({ status_message: statusMessage, updated_at: input.now })
        .where('tenant_id', '=', result.tenant_id)
        .where('id', '=', terminalChatCandidate.workPlannerRunId)
        .where('parent_broker_run_id', '=', terminalChatCandidate.brokerRunId)
        .returning('id')
        .executeTakeFirst()
      if (!updatedPlanner) {
        throw new SubprocessResultConflictError(
          'terminal Chat delivery lost its exact WorkPlanner status projection'
        )
      }
      return {
        outcome: 'delivered',
        waitResolved: false,
        sessionWoken: false,
        events: [],
      }
    }

    if (TERMINAL_PARENT_STATUSES.has(parent.status)) {
      return setDeliveryBlocked(trx, {
        leased,
        result,
        dispatch,
        parent,
        reason: 'parent_session_terminal',
        now: input.now,
      })
    }

    const waits = new WaitRequestService(trx)
    const matchingWaits = await waits.listSubprocessWaits({
      tenantId: result.tenant_id,
      sessionId: parent.id,
      subprocessId: result.subprocess_id,
      dispatchId: dispatch.id,
      statuses: ['open'],
      limit: 2,
    })
    if (matchingWaits.length > 1) {
      return setDeliveryBlocked(trx, {
        leased,
        result,
        dispatch,
        parent,
        reason: 'ambiguous_subprocess_wait',
        now: input.now,
      })
    }

    let resolvedWait: WaitRequest | null = null
    if (matchingWaits[0]) {
      const resolution = await waits.resolveWaitAsSystem({
        requestId: matchingWaits[0].requestId,
        tenantId: result.tenant_id,
        mechanic: 'result',
        resolution: {
          outcome: 'subprocess_result_available',
          subprocess_id: result.subprocess_id,
          dispatch_id: dispatch.id,
          result_id: result.id,
        },
        now: input.now,
      })
      if (resolution.outcome !== 'resolved') {
        return setDeliveryBlocked(trx, {
          leased,
          result,
          dispatch,
          parent,
          reason: `subprocess_wait_${resolution.outcome}`,
          now: input.now,
        })
      }
      resolvedWait = resolution.wait
    }

    await appendResultPendingInput(trx, result, dispatch, input.now)
    const events: StoredEvent[] = []
    let sessionWoken = false
    if (resolvedWait) {
      sessionWoken = await wakeSessionForWaitInTransaction({
        db: trx,
        wait: resolvedWait,
        eventType: 'wait.resolved',
        payload: {
          outcome: 'subprocess_result_available',
          subprocess_id: result.subprocess_id,
          dispatch_id: dispatch.id,
          result_id: result.id,
        },
        now: input.now,
      })
      events.push(
        await persistRuntimeEventInTransaction(
          trx,
          runtimeEventDraftForWaitTransition(resolvedWait, 'wait.resolved', input.now)
        )
      )
    } else {
      sessionWoken = await scheduleParentIfUnparked(trx, parent, input.now)
    }

    const terminalEvent = subprocessTerminalEventDraft(result, dispatch, input.now)
    if (terminalEvent) {
      events.push(await persistRuntimeEventInTransaction(trx, terminalEvent))
    }

    await input.killBoundary?.checkpoint({
      checkpoint: 'after_business_delivery_before_outbox_ack',
      resultId: result.id,
      businessDeliveryIdentity: leased.businessDeliveryIdentity,
      leaseGeneration: leased.lease.generation,
    })

    await acknowledgeSubprocessDeliveryInTransaction(trx, {
      tenantId: result.tenant_id,
      resultId: result.id,
      leaseOwner: leased.lease.owner,
      leaseGeneration: leased.lease.generation,
      businessDeliveryIdentity: leased.businessDeliveryIdentity,
      deliveredAt: input.now,
    })

    return {
      outcome: 'delivered',
      waitResolved: Boolean(resolvedWait),
      sessionWoken,
      events,
    }
  })
}

async function rescheduleAfterFailure(
  db: Kysely<Database>,
  leased: Readonly<LeasedSubprocessOwnerDelivery>,
  now: Date
): Promise<{ blocked: boolean; events: StoredEvent[] }> {
  return db.transaction().execute(async (trx) => {
    const { result, dispatch } = await loadFencedContext(trx, leased, now)
    const updated = await recordSubprocessDeliveryFailureInTransaction(trx, {
      tenantId: result.tenant_id,
      resultId: result.id,
      leaseOwner: leased.lease.owner,
      leaseGeneration: leased.lease.generation,
      observedAt: now,
      retryPolicy: DEFAULT_RETRY_POLICY,
    })
    if (updated.outboxState === 'pending') {
      return { blocked: false, events: [] }
    }

    const parent = (await lockBlockedSubprocessDeliveryParentSession(agentSessionScope(result.tenant_id, trx), { sessionId: dispatch.parent_session_id })) as SessionRow | undefined
    const events: StoredEvent[] = []
    if (
      parent &&
      parent.agent_id === dispatch.owner_employee_id &&
      !TERMINAL_PARENT_STATUSES.has(parent.status)
    ) {
      events.push(
        await persistRuntimeEventInTransaction(
          trx,
          deliveryBlockedEventDraft(result, dispatch, now)
        )
      )
    }
    return { blocked: true, events }
  })
}

async function fanoutNewEvents(
  events: readonly StoredEvent[],
  input: Pick<SubprocessResultDeliverySweepInput, 'eventFanout' | 'onEventFanoutError'>
): Promise<number> {
  let persisted = 0
  for (const stored of events) {
    if (stored.deduplicated) continue
    persisted += 1
    await fanoutRuntimeEvent(stored.event, {
      fanout: input.eventFanout,
      onFanoutError: input.onEventFanoutError,
    })
  }
  return persisted
}

type BlockedParentTerminalResearchRow = {
  resultId: string
  tenantId: string
  brokerRunId: string
  brokerResultRunId: string | null
  brokerMetricsRunId: string | null
  workPlannerRunId: string
}

type BlockedParentTerminalResearchLineage = {
  tenantId: string
  brokerRunId: string
  brokerAgentSessionId: string | null
  dispatchId: string
  brokerResultRunId: string | null
  brokerMetricsRunId: string | null
  childBinding: unknown
  workPlannerRunId: string
}

async function selectBlockedParentTerminalResearchRows(
  db: Kysely<Database>,
  input: {
    tenantId: string
    resultId?: string
    limit: number
    now: Date
  },
  lineage?: Pick<
    BlockedParentTerminalResearchLineage,
    'brokerRunId' | 'dispatchId' | 'workPlannerRunId'
  >
): Promise<BlockedParentTerminalResearchRow[]> {
  let candidatesQuery = db
    .selectFrom('agent_subprocess_result as result')
    .innerJoin('agent_subprocess_dispatch as dispatch', (join) =>
      join
        .onRef('dispatch.tenant_id', '=', 'result.tenant_id')
        .onRef('dispatch.id', '=', 'result.subprocess_id')
    )
    .innerJoin('tool_broker_run as broker', (join) =>
      join
        .onRef('broker.tenant_id', '=', 'result.tenant_id')
        .onRef('broker.agent_session_id', '=', 'dispatch.child_session_id')
        .on('broker.capability_id', '=', EVIDENCE_RESEARCH_CHILD_CAPABILITY_ID)
        .on('broker.capability_version', '=', EVIDENCE_RESEARCH_CHILD_CAPABILITY_VERSION)
        .on(
          sql<boolean>`broker.execution_snapshot_json->'child_binding'->>'dispatch_id' = dispatch.id::text`
        )
    )
    .innerJoin('workplanner_run as planner', (join) =>
      join
        .onRef('planner.tenant_id', '=', 'result.tenant_id')
        .onRef('planner.parent_broker_run_id', '=', 'broker.id')
        .on(sql<boolean>`planner.id::text = COALESCE(
          broker.metrics_json->>'terminal_workplanner_run_id',
          broker.result_json->>'workplanner_run_id'
        )`)
    )
    .select([
      'result.id as resultId',
      'result.tenant_id as tenantId',
      'broker.id as brokerRunId',
      sql<string | null>`broker.result_json->>'workplanner_run_id'`.as('brokerResultRunId'),
      sql<string | null>`broker.metrics_json->>'terminal_workplanner_run_id'`.as(
        'brokerMetricsRunId'
      ),
      'planner.id as workPlannerRunId',
    ])
    .where('result.terminal_status', '=', 'deadline_exceeded')
    .where('result.outbox_state', '=', 'delivery_blocked')
    .where('result.blocked_reason', '=', 'parent_session_terminal')
    .where('result.lease_owner', 'is', null)
    .where('result.lease_until', 'is', null)
    .where('result.delivered_at', 'is', null)
    .where('result.next_attempt_at', '<=', input.now)
    .where('broker.status', '=', 'timed_out')
    .where('planner.status', '=', 'timed_out')
    .orderBy('result.next_attempt_at', 'asc')
    .orderBy('result.created_at', 'asc')
    .orderBy('result.id', 'asc')
    .limit(input.limit)

  candidatesQuery = candidatesQuery.where('result.tenant_id', '=', input.tenantId)
  if (input.resultId) {
    candidatesQuery = candidatesQuery.where('result.id', '=', input.resultId)
  }
  if (lineage) {
    candidatesQuery = candidatesQuery
      .where('broker.id', '=', lineage.brokerRunId)
      .where('dispatch.id', '=', lineage.dispatchId)
      .where('planner.id', '=', lineage.workPlannerRunId)
  }

  return candidatesQuery.execute() as Promise<BlockedParentTerminalResearchRow[]>
}

async function discoverPlatformVisibleTerminalResearchLineages(
  db: Kysely<Database>,
  input: { tenantId?: string | null; limit: number }
): Promise<BlockedParentTerminalResearchLineage[]> {
  let query = db
    .selectFrom('tool_broker_run as broker')
    .innerJoin('workplanner_run as planner', (join) =>
      join
        .onRef('planner.tenant_id', '=', 'broker.tenant_id')
        .onRef('planner.parent_broker_run_id', '=', 'broker.id')
        .on(
          sql<boolean>`planner.id::text = COALESCE(
            broker.metrics_json->>'terminal_workplanner_run_id',
            broker.result_json->>'workplanner_run_id'
          )`
        )
    )
    .select([
      'broker.tenant_id as tenantId',
      'broker.id as brokerRunId',
      'broker.agent_session_id as brokerAgentSessionId',
      sql<string | null>`broker.result_json->>'workplanner_run_id'`.as('brokerResultRunId'),
      sql<string | null>`broker.metrics_json->>'terminal_workplanner_run_id'`.as(
        'brokerMetricsRunId'
      ),
      sql<unknown>`broker.execution_snapshot_json->'child_binding'`.as('childBinding'),
      'planner.id as workPlannerRunId',
    ])
    .where('broker.surface', '=', 'chat')
    .where('broker.status', '=', 'timed_out')
    .where('broker.capability_id', '=', EVIDENCE_RESEARCH_CHILD_CAPABILITY_ID)
    .where('broker.capability_version', '=', EVIDENCE_RESEARCH_CHILD_CAPABILITY_VERSION)
    .where('planner.status', '=', 'timed_out')
    .where(
      sql<boolean>`broker.execution_snapshot_json->'child_binding'->>'schema' = 'sara.evidence-research.child-binding.v1'`
    )
    .where(
      sql<boolean>`broker.execution_snapshot_json->'child_binding'->>'dispatch_id' IS NOT NULL`
    )
    // One bounded page per sweep: unfinished projections precede delivered history. This is
    // ordering, not exclusion, so a projection-committed / outbox-unacknowledged row is reachable.
    .orderBy(
      sql<number>`CASE WHEN planner.status_message = 'chat_result_delivered' THEN 1 ELSE 0 END`
    )
    .orderBy('planner.updated_at', 'asc')
    .orderBy('broker.id', 'asc')
    .limit(input.limit)

  if (input.tenantId) {
    query = query.where('broker.tenant_id', '=', input.tenantId)
  }

  const rows = await query.execute()
  const { workPlannerChatHandoffInternals } =
    await import('../../../workplanner/WorkPlannerChatHandoffService')
  const matching: BlockedParentTerminalResearchLineage[] = []
  const lineageCounts = new Map<string, number>()
  for (const row of rows) {
    const binding = evidenceResearchChildBindingSchema.safeParse(row.childBinding)
    const workPlannerRunId = workPlannerChatHandoffInternals.terminalHandoffWorkPlannerRunId({
      result_json: { workplanner_run_id: row.brokerResultRunId },
      metrics_json: { terminal_workplanner_run_id: row.brokerMetricsRunId },
    })
    if (
      !binding.success ||
      binding.data.tenant_id !== row.tenantId ||
      binding.data.child_session_id !== row.brokerAgentSessionId ||
      !workPlannerRunId ||
      workPlannerRunId !== row.workPlannerRunId
    ) {
      continue
    }
    const key = `${row.tenantId}:${row.brokerRunId}:${binding.data.dispatch_id}:${row.workPlannerRunId}`
    lineageCounts.set(key, (lineageCounts.get(key) ?? 0) + 1)
    matching.push({
      ...row,
      dispatchId: binding.data.dispatch_id,
    })
  }
  return matching.filter((candidate) => {
    const key = `${candidate.tenantId}:${candidate.brokerRunId}:${candidate.dispatchId}:${candidate.workPlannerRunId}`
    return lineageCounts.get(key) === 1
  })
}

async function deliverBlockedParentTerminalResearchRows(
  db: Kysely<Database>,
  rows: readonly BlockedParentTerminalResearchRow[]
): Promise<{ delivered: number; errors: number }> {
  const rowsByResult = new Map<string, (typeof rows)[number][]>()
  for (const row of rows) {
    const matching = rowsByResult.get(row.resultId) ?? []
    matching.push(row)
    rowsByResult.set(row.resultId, matching)
  }
  const uniqueCandidates = [...rowsByResult.values()].filter((matching) => matching.length === 1)
  if (uniqueCandidates.length === 0) {
    return { delivered: 0, errors: 0 }
  }

  const { WorkPlannerChatHandoffService, workPlannerChatHandoffInternals } =
    await import('../../../workplanner/WorkPlannerChatHandoffService')
  const handoff = new WorkPlannerChatHandoffService(db as any)
  let delivered = 0
  let errors = 0
  for (const matching of uniqueCandidates) {
    const [candidate] = matching
    const workPlannerRunId = workPlannerChatHandoffInternals.terminalHandoffWorkPlannerRunId({
      result_json: { workplanner_run_id: candidate.brokerResultRunId },
      metrics_json: { terminal_workplanner_run_id: candidate.brokerMetricsRunId },
    })
    if (!workPlannerRunId || workPlannerRunId !== candidate.workPlannerRunId) continue

    try {
      const outcome = await handoff.deliverForRun({
        tenantId: candidate.tenantId,
        runId: workPlannerRunId,
      })
      if (
        outcome.kind === 'delivered' ||
        outcome.kind === 'owner_inbox_only' ||
        outcome.kind === 'already_delivered'
      ) {
        delivered += 1
      }
    } catch {
      errors += 1
    }
  }
  return { delivered, errors }
}

async function reselectBlockedParentTerminalResearchResults(
  db: Kysely<Database>,
  input: {
    tenantId?: string | null
    resultId?: string
    limit: number
    now: Date
  }
): Promise<{ scanned: number; delivered: number; errors: number }> {
  const context = getDatabaseTenantContext()
  const contextTenantId = context?.tenantId?.trim() || null
  const tenantId = contextTenantId ?? input.tenantId?.trim() ?? null

  if (contextTenantId || !context?.isPlatformAdmin) {
    if (!tenantId) return { scanned: 0, delivered: 0, errors: 0 }
    const rows = await selectBlockedParentTerminalResearchRows(db, {
      tenantId,
      resultId: input.resultId,
      limit: input.limit,
      now: input.now,
    })
    const delivered = await deliverBlockedParentTerminalResearchRows(db, rows)
    return { scanned: rows.length, ...delivered }
  }

  // Heartbeat discovers terminal Research lineages as a platform worker, but subprocess
  // dispatch/result rows are intentionally tenant-only under RLS. Discover only from the
  // platform-visible Broker/WorkPlanner linkage, then enter that row's tenant context before
  // inspecting result state or invoking the canonical handoff owner.
  if (!context?.isPlatformAdmin) return { scanned: 0, delivered: 0, errors: 0 }

  const lineages = await discoverPlatformVisibleTerminalResearchLineages(db, {
    tenantId: input.tenantId,
    limit: input.limit,
  })
  let scanned = 0
  let delivered = 0
  let errors = 0
  for (const lineage of lineages) {
    if (scanned >= input.limit) break
    const scoped = await runWithDatabaseTenantContext(
      {
        tenantId: lineage.tenantId,
        userId: null,
        tenantRole: 'worker',
        isPlatformAdmin: false,
      },
      async () => {
        const rows = await selectBlockedParentTerminalResearchRows(
          db,
          {
            tenantId: lineage.tenantId,
            resultId: input.resultId,
            limit: input.limit - scanned,
            now: input.now,
          },
          lineage
        )
        const delivery = await deliverBlockedParentTerminalResearchRows(db, rows)
        return { scanned: rows.length, ...delivery }
      }
    )
    scanned += scoped.scanned
    delivered += scoped.delivered
    errors += scoped.errors
  }

  return { scanned, delivered, errors }
}

/** Canonical Heartbeat consumer. It contains no model call and makes no business decision. */
export async function processDueSubprocessResultDeliveries(
  db: Kysely<Database>,
  input: SubprocessResultDeliverySweepInput = {}
): Promise<SubprocessResultDeliverySweepResult> {
  const clock = input.clock ?? (() => new Date())
  const scanNow = input.now ?? clock()
  const limit = input.limit ?? 50
  const leaseOwner = input.leaseOwner ?? `subprocess-delivery:${process.pid}:${randomUUID()}`
  const leaseDurationMs = input.leaseDurationMs ?? DEFAULT_LEASE_DURATION_MS
  const result: SubprocessResultDeliverySweepResult = {
    scanned: 0,
    leased: 0,
    delivered: 0,
    deliveryBlocked: 0,
    retried: 0,
    deferred: 0,
    waitsResolved: 0,
    sessionsWoken: 0,
    eventsPersisted: 0,
    errors: 0,
  }

  // A terminal-parent block is not eligible for ordinary leasing. Re-evaluate only the exact
  // deadline/Research lineage through its existing WorkPlanner handoff owner; that owner alone
  // may terminalize the Research projection and requeue the fenced result. Nested exact-result
  // sweeps cannot select another blocked row because this query also honors resultId.
  const parentTerminalRecovery = await reselectBlockedParentTerminalResearchResults(db, {
    tenantId: input.tenantId,
    resultId: input.resultId,
    limit,
    now: scanNow,
  })
  result.scanned += parentTerminalRecovery.scanned
  result.delivered += parentTerminalRecovery.delivered
  result.errors += parentTerminalRecovery.errors

  let candidatesQuery = db
    .selectFrom('agent_subprocess_result')
    .select(['id', 'tenant_id'])
    .where((expression) =>
      expression.or([
        expression.and([
          expression('outbox_state', '=', 'pending'),
          expression('next_attempt_at', '<=', scanNow),
        ]),
        expression.and([
          expression('outbox_state', '=', 'delivering'),
          expression('lease_until', '<=', scanNow),
        ]),
      ])
    )
    .orderBy('next_attempt_at', 'asc')
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .limit(limit)
  if (input.tenantId) {
    candidatesQuery = candidatesQuery.where('tenant_id', '=', input.tenantId)
  }
  if (input.resultId) {
    candidatesQuery = candidatesQuery.where('id', '=', input.resultId)
  }
  const candidates = await candidatesQuery.execute()
  result.scanned += candidates.length

  for (const candidate of candidates) {
    const leaseNow = input.now ?? clock()
    const leased = await leaseNextSubprocessDelivery(db, {
      tenantId: candidate.tenant_id,
      resultId: candidate.id,
      leaseOwner,
      now: leaseNow,
      leaseDurationMs,
    })
    if (!leased) continue
    result.leased += 1

    try {
      // Never let a sweep-start observation authorize a later commit. Production re-observes time
      // after leasing, while fixed-time tests retain a stable deterministic fence.
      const deliveryNow = input.now ?? clock()
      const delivered = await deliverLeasedSubprocessResult(db, leased, {
        now: deliveryNow,
        killBoundary: input.killBoundary,
      })
      result.eventsPersisted += await fanoutNewEvents(delivered.events, input)
      if (delivered.outcome === 'delivery_blocked') {
        result.deliveryBlocked += 1
      } else if (delivered.outcome === 'deferred') {
        result.deferred += 1
      } else {
        result.delivered += 1
        if (delivered.waitResolved) result.waitsResolved += 1
        if (delivered.sessionWoken) result.sessionsWoken += 1
      }
    } catch {
      result.errors += 1
      try {
        const failureNow = input.now ?? clock()
        const retry = await rescheduleAfterFailure(db, leased, failureNow)
        result.eventsPersisted += await fanoutNewEvents(retry.events, input)
        if (retry.blocked) result.deliveryBlocked += 1
        else result.retried += 1
      } catch {
        // A stale fence means another worker already reclaimed or settled it. That worker owns the
        // outcome; this sweep must not overwrite it or create an unfenced retry path.
      }
    }
  }
  return result
}
