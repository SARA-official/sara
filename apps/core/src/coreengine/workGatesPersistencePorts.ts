import type { HandoverRequest } from '../coordination/delegation/handover'
import {
  listWorkGateSubprocessBindingsPage,
  lockAgentSession,
  lockWorkGateAgentRun,
  lockWorkGateAgentStep,
  listWorkGateRecipientSessionsPage,
  lockWorkGateAgentSessionsPage,
  getWorkGateSourceSession,
  getWorkGateCompletionSession,
  getWorkGateCompletionRun,
  getWorkGateSourceRun,
  getWorkGateSourceStep,
  getWorkGateCurrentRuntime,
  retainWorkGateAgentSessionWake,
} from '../db/repositories/agentSession'
import { createHash, randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import { sql, type Kysely, type Selectable, type Transaction, type Updateable } from 'kysely'
import { z } from 'zod'

import { contentHash } from '../ai-employees/canonical/tools/executor/agentContentProof'
import { subprocessReviewedResultIdentity } from '../ai-employees/canonical/subprocess/result'
import { getDatabase, type Database } from '../config/database'
import {
  DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY,
  parseDelegatedRootResultBindingMetadata,
} from '../coordination/delegation/reporting'
import {
  COREENGINE_WORK_GATE_INTENTS,
  type CoreEngineWorkGateAction,
  type CoreEngineWorkGateIntent,
  type CoreEngineWorkGateSnapshot,
  type CoreEngineWorkGateTransaction,
  type CoreEngineWorkGateTransactionPort,
  type PersistedCoreEngineWorkGateAction,
  exactResultContentHashes,
  WorkGateDeliveryTargetUnavailableError,
} from './workGatesAuthority'
import {
  retainPendingSessionWakeCauseInStatePatch,
  SESSION_WAKE_CAUSE_PAYLOAD_KEY,
  SESSION_WAKE_CAUSE_SCHEMA,
  withSessionWakeCause,
} from '../ai-employees/canonical/runtime/SessionWakeInbox'
import type {
  RuntimeEventType,
  TeamReviewAcceptedPayload,
  TeamReviewRejectedPayload,
  TeamReviewRequestedPayload,
  TeamReviewRevisionRequestedPayload,
  TeamReviewRecipientRole,
  TeamWorkCompletedPayload,
} from '../ai-employees/canonical/runtime/runtimeEvents'
import { TaskContextService } from '../services/TaskContextService'
import { TaskService, type Task } from '../services/TaskService'
import type { RequestActorContext } from '../services/logging/types'
import {
  evaluateCompletionPreconditions,
  type ChildResultBinding,
  type CompletionGateResult,
  type CompletionPreconditionInput,
  type DelegationDodAssessment,
  type RequiredChildInput,
  type ReviewSnapshot,
  type SubprocessResultBinding,
  type WorkGateRef,
} from '../coordination/work-gates'

const uuid = z.string().uuid()
const workGateRef = z.string().regex(/^[a-z][a-z0-9_]*:\S+$/)
const uniqueWorkGateRefs = z
  .array(workGateRef)
  .max(128)
  .superRefine((refs, context) => {
    if (new Set(refs).size !== refs.length) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'refs must be unique' })
    }
  })
const contentHashSchema = z.string().regex(/^[a-f0-9]{64}$/)
const resultContentHashSchema = z
  .object({ resultRef: workGateRef, contentHash: contentHashSchema })
  .strict()
const dodAssessmentSchema = z
  .object({
    criterionRef: workGateRef,
    outcome: z.literal('satisfied'),
    evidenceRefs: uniqueWorkGateRefs.min(1),
  })
  .strict()
const childResultBindingSchema = z
  .object({
    delegationRef: workGateRef,
    childTaskRef: workGateRef,
    resultRef: workGateRef,
    contentHash: contentHashSchema,
  })
  .strict()
const subprocessResultBindingSchema = z
  .object({
    subprocessRef: z
      .string()
      .regex(/^subprocess:[0-9a-f-]{36}$/)
      .refine((value) => uuid.safeParse(value.slice('subprocess:'.length)).success),
    resultRef: z
      .string()
      .regex(/^subprocess_result:[0-9a-f-]{36}$/)
      .refine((value) => uuid.safeParse(value.slice('subprocess_result:'.length)).success),
    contentHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  })
  .strict()
const uniqueSubprocessResultBindings = z
  .array(subprocessResultBindingSchema)
  .superRefine((bindings, context) => {
    if (
      new Set(bindings.map(({ subprocessRef }) => subprocessRef)).size !== bindings.length ||
      new Set(bindings.map(({ resultRef }) => resultRef)).size !== bindings.length
    ) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: 'subprocess pins must be unique' })
    }
  })
interface VerifiedSubprocessBindingSnapshot {
  rows: readonly any[]
  bindings: readonly SubprocessResultBinding[]
  current: boolean
}

async function readWorkGateSessionRepository<T>(
  db: Kysely<Database> | Transaction<Database>, tenantId: string,
  read: (scope: import('../db/base').TenantScope) => Promise<T>,
): Promise<T> {
  if (db.isTransaction) return read({ tenantId, trx: db as Transaction<Database> })
  return db.transaction().execute(trx => read({ tenantId, trx }))
}

async function loadVerifiedSubprocessBindingSnapshot(
  database: Kysely<Database> | Transaction<Database>,
  input: {
    tenantId: string
    taskId: string
    sourceSessionId: string
    ownerEmployeeId: string
    taskResult: any | undefined
  }
): Promise<VerifiedSubprocessBindingSnapshot> {
  if (!uuid.safeParse(input.sourceSessionId).success) {
    return { rows: [], bindings: [], current: false }
  }
  const sourceSession = await readWorkGateSessionRepository(database, input.tenantId,
    scope => getWorkGateSourceSession(scope, input.sourceSessionId))
  if (
    !sourceSession ||
    sourceSession.agent_id !== input.ownerEmployeeId ||
    sourceSession.source_entity_type !== 'task' ||
    sourceSession.source_entity_id !== input.taskId
  ) {
    return { rows: [], bindings: [], current: false }
  }
  const rows = await readWorkGateSessionRepository(database, input.tenantId, async scope => {
    const rows: Awaited<ReturnType<typeof listWorkGateSubprocessBindingsPage>>['rows'] = []
    let after: string | null = null
    do {
      const page = await listWorkGateSubprocessBindingsPage(scope, input.sourceSessionId, { after })
      rows.push(...page.rows)
      after = page.next
    } while (after !== null)
    return rows
  })

  const taskResult = input.taskResult
  const metadata = record(taskResult?.metadata_json)
  const hasEnvelope = Boolean(
    metadata && Object.hasOwn(metadata, DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY)
  )
  if (!hasEnvelope) {
    return {
      rows,
      bindings: [],
      current: rows.length === 0 || taskResult?.status !== 'final',
    }
  }
  let envelope: ReturnType<typeof parseDelegatedRootResultBindingMetadata>
  try {
    envelope = parseDelegatedRootResultBindingMetadata(
      metadata?.[DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY]
    )
  } catch {
    return { rows, bindings: [], current: false }
  }
  if (
    !taskResult ||
    taskResult.status !== 'final' ||
    taskResult.deleted_at !== null ||
    taskResult.tenant_id !== input.tenantId ||
    taskResult.task_id !== input.taskId ||
    taskResult.created_by_agent_id !== input.ownerEmployeeId ||
    taskResult.agent_session_id !== input.sourceSessionId ||
    taskResult.agent_session_run_id !== envelope.parent_run_id ||
    taskResult.agent_session_step_id !== envelope.parent_step_id ||
    envelope.tenant_id !== input.tenantId ||
    envelope.parent_task_id !== input.taskId ||
    envelope.parent_session_id !== input.sourceSessionId ||
    envelope.actor_employee_id !== input.ownerEmployeeId ||
    envelope.subprocess_results.length !== rows.length
  ) {
    return { rows, bindings: [], current: false }
  }

  const bindings: SubprocessResultBinding[] = []
  for (const row of rows) {
    if (
      row.dispatch_tenant_id !== input.tenantId ||
      row.parent_session_id !== input.sourceSessionId ||
      row.owner_employee_id !== input.ownerEmployeeId ||
      row.source_step_id !== row.parent_step_id ||
      row.source_tool_call_id !== row.parent_tool_call_id ||
      !row.result_id ||
      row.result_tenant_id !== input.tenantId ||
      row.result_subprocess_id !== row.dispatch_id ||
      row.terminal_status !== 'completed' ||
      row.schema_valid !== true ||
      row.outbox_state !== 'delivered' ||
      row.delivered_at === null
    ) {
      return { rows, bindings: [], current: false }
    }
    let revisionHash: string
    try {
      revisionHash = subprocessReviewedResultIdentity(row.result_json).review_revision_hash
    } catch {
      return { rows, bindings: [], current: false }
    }
    const envelopeBinding = envelope.subprocess_results.find(
      (binding) => binding.dispatch_id === row.dispatch_id
    )
    if (
      !envelopeBinding ||
      envelopeBinding.result_id !== row.result_id ||
      envelopeBinding.content_hash !== revisionHash
    ) {
      return { rows, bindings: [], current: false }
    }
    bindings.push({
      subprocessRef: `subprocess:${row.dispatch_id}`,
      resultRef: `subprocess_result:${row.result_id}`,
      contentHash: revisionHash,
    })
  }
  if (
    envelope.subprocess_results.some(
      (binding) => !rows.some((row: any) => row.dispatch_id === binding.dispatch_id)
    )
  ) {
    return { rows, bindings: [], current: false }
  }
  return { rows, bindings, current: true }
}
const persistedActionSchema = z
  .object({
    type: z.enum([
      'review.request',
      'review.accept',
      'review.reject',
      'review.request_revision',
      'work.complete',
      'work.reopen',
    ]),
    intentType: z.enum(COREENGINE_WORK_GATE_INTENTS),
    actionLogId: uuid,
    idempotencyKey: contentHashSchema,
    correlationId: z.string().min(1).max(1_024),
    commandFingerprint: contentHashSchema,
    executionFence: z
      .object({
        tenantId: uuid,
        actorEmployeeId: uuid,
        activeHatId: uuid,
        sessionId: uuid,
        sessionVersion: z.number().int().nonnegative(),
        runId: uuid,
        runLeaseOwner: z.string().min(1).max(256),
        runLeaseGeneration: z.number().int().positive(),
        stepId: uuid,
        toolCallId: z.string().min(1).max(256),
        workRef: workGateRef,
        workVersion: z.number().int().nonnegative(),
      })
      .strict(),
    plan: z.record(z.string(), z.unknown()),
    resultContentHashes: z.array(resultContentHashSchema).max(256),
    reviewDefinitionOfDone: z.array(z.string().min(1).max(2_048)).max(128),
    policyEvidence: z
      .object({
        decision: z.literal('allow'),
        policy_key: z.literal('core.agent_coordination.work_gate.v1'),
        authority: z.literal('coreengine'),
        actor_employee_id: uuid,
        responsible_employee_id: uuid,
      })
      .strict(),
  })
  .strict()

const reviewJournalResultSchema = z
  .object({
    work_gate_authority: z.object({ action: persistedActionSchema }).strict(),
  })
  .strict()

const delegationRefsSchema = z
  .array(
    z
      .object({
        ref_type: z.string().trim().min(1).max(96),
        ref_id: z.string().trim().min(1).max(512),
        version_ref: z.string().trim().min(1).max(512).nullable(),
      })
      .strict()
  )
  .max(128)

const definitionOfDoneSchema = z.array(z.string().trim().min(1).max(2_048)).max(128)

type WorkGateWakeEventType =
  | Extract<RuntimeEventType, `team.review.${string}`>
  | 'team.work.completed'

const workGateWakeEventTypes: Partial<
  Record<CoreEngineWorkGateIntent['type'], WorkGateWakeEventType>
> = {
  'agent_coordination.review.request': 'team.review.requested',
  'agent_coordination.review.accept': 'team.review.accepted',
  'agent_coordination.review.reject': 'team.review.rejected',
  'agent_coordination.review.request_revision': 'team.review.revision_requested',
  'agent_coordination.work.complete': 'team.work.completed',
}

const reviewWakePayloadSchema = z
  .object({
    schema: z.literal('sara.team-review-action.v1'),
    status_key: z.enum(['review', 'in_progress']),
    action_log_id: uuid,
    request_action_log_id: uuid,
    work_ref: z.object({ ref_kind: z.literal('task'), ref_id: uuid }).strict(),
    review_ref: z.object({ ref_kind: z.literal('team_review'), ref_id: uuid }).strict(),
    review_version: z.number().int().positive(),
    review_state: z.enum(['requested', 'accepted', 'rejected', 'revision_requested']),
    review_snapshot_hash: contentHashSchema,
    result_content_hashes: z.array(
      z
        .object({
          result_ref: z.object({ ref_kind: z.literal('task_result'), ref_id: uuid }).strict(),
          content_hash: contentHashSchema,
        })
        .strict()
    ),
    recipient_roles: z
      .array(z.enum(['reviewer', 'responsible', 'response_owner']))
      .min(1)
      .max(3),
  })
  .strict()

const workCompletedWakePayloadSchema = z
  .object({
    schema: z.literal('sara.team-work-completed.v1'),
    status_key: z.literal('done'),
    action_log_id: uuid,
    recipient_role: z.literal('response_owner'),
    delegation_ref: z.object({ ref_kind: z.literal('work_delegation'), ref_id: uuid }).strict(),
    work_ref: z.object({ ref_kind: z.literal('task'), ref_id: uuid }).strict(),
    parent_work_ref: z.object({ ref_kind: z.literal('task'), ref_id: uuid }).strict(),
    result_ref: z.object({ ref_kind: z.literal('task_result'), ref_id: uuid }).strict(),
    result_content_hash: contentHashSchema,
    review_binding: z
      .object({
        review_ref: z.object({ ref_kind: z.literal('team_review'), ref_id: uuid }).strict(),
        review_version: z.number().int().positive(),
        review_state: z.literal('accepted'),
        review_snapshot_hash: contentHashSchema,
      })
      .strict()
      .nullable(),
  })
  .strict()

const sessionWakeMarkerSchema = z
  .object({
    schema: z.literal(SESSION_WAKE_CAUSE_SCHEMA),
    cause_id: uuid,
    tenant_id: uuid,
    session_id: uuid,
    source_run_id: uuid.nullable(),
    reason: z.string().min(1).max(200),
    available_at: z.string().datetime(),
  })
  .strict()

type ReviewWakePayload =
  | TeamReviewRequestedPayload
  | TeamReviewAcceptedPayload
  | TeamReviewRejectedPayload
  | TeamReviewRevisionRequestedPayload

type WorkGateWakePayload = ReviewWakePayload | TeamWorkCompletedPayload

type WorkGateWakeSession = Pick<
  Selectable<Database['agent_session']>,
  'active_run_id' | 'lock_status' | 'next_recheck_at' | 'status'
>

interface WorkGateWakeRecipient {
  sessionId: string
  employeeId: string
  sourceTaskId: string
  roles: TeamReviewRecipientRole[]
  session: WorkGateWakeSession
}

interface WorkGateWakeRoute {
  eventType: WorkGateWakeEventType
  recipients: WorkGateWakeRecipient[]
  delegationId: string
  parentTaskId: string
  delegatedTaskId: string
  responseOwnerEmployeeId: string
}

const delegatedTaskResultEventSchema = z
  .object({
    schema: z.literal('sara.employee-delegation-task-result.v1'),
    source_label: z.literal('task_result.final'),
    tenant_id: uuid,
    delegation_id: uuid,
    parent_task_id: uuid,
    parent_session_id: uuid,
    delegated_task_id: uuid,
    requester_employee_id: uuid,
    response_owner_employee_id: uuid,
    reviewer_employee_id: uuid.nullable(),
    task_result: z
      .object({
        id: uuid,
        task_id: uuid,
        tenant_id: uuid,
        title: z.string(),
        content: z.string().nullable(),
        content_json: z.unknown(),
        status: z.literal('final'),
        deleted_at: z.null(),
      })
      .passthrough(),
  })
  .passthrough()

type DelegationRow = {
  handover?: HandoverRequest['handover']
  id: string
  tenant_id: string
  parent_work_type: string
  parent_work_id: string
  delegated_work_type: string
  delegated_work_id: string
  requester_employee_id: string
  responsible_employee_id: string
  response_owner_employee_id: string
  reviewer_employee_id: string | null
  definition_of_done_json: unknown
  context_refs_json: unknown
  evidence_refs_json: unknown
  expected_output_schema_json: unknown
  origin_hat_id: string
  origin_session_id: string
}

type RuntimeRows = {
  session: any
  run: any
  step: any
  agent: any
  subprocessId: string | null
}

type WorkGateTaskUpdate = {
  task: Task
  previousStatus: string
  actorContext: RequestActorContext
  sourceRunId: string
}

function workGateWakeEventType(intent: CoreEngineWorkGateIntent): WorkGateWakeEventType | null {
  return workGateWakeEventTypes[intent.type] ?? null
}

function unavailableWorkGateDelivery(): never {
  throw new WorkGateDeliveryTargetUnavailableError()
}

function workGateWakeDelegationBindingMatches(
  before: DelegationRow,
  current: DelegationRow
): boolean {
  return (
    before.id === current.id &&
    before.tenant_id === current.tenant_id &&
    before.parent_work_type === current.parent_work_type &&
    before.parent_work_id === current.parent_work_id &&
    before.delegated_work_type === current.delegated_work_type &&
    before.delegated_work_id === current.delegated_work_id &&
    before.requester_employee_id === current.requester_employee_id &&
    before.responsible_employee_id === current.responsible_employee_id &&
    before.reviewer_employee_id === current.reviewer_employee_id &&
    before.response_owner_employee_id === current.response_owner_employee_id &&
    before.origin_session_id === current.origin_session_id
  )
}

async function resolveWorkGateWakeRouteInTransaction(
  trx: Transaction<Database>,
  intent: CoreEngineWorkGateIntent,
  delegation: DelegationRow
): Promise<WorkGateWakeRoute | null> {
  const eventType = workGateWakeEventType(intent)
  if (!eventType) return null

  const taskId = intent.command.workRef.slice('task:'.length)
  if (
    delegation.tenant_id !== intent.command.tenantId ||
    delegation.parent_work_type !== 'task' ||
    delegation.delegated_work_type !== 'task' ||
    delegation.delegated_work_id !== taskId ||
    delegation.requester_employee_id !== delegation.response_owner_employee_id ||
    !uuid.safeParse(delegation.parent_work_id).success ||
    !uuid.safeParse(delegation.delegated_work_id).success ||
    !uuid.safeParse(delegation.origin_session_id).success
  ) {
    return unavailableWorkGateDelivery()
  }

  const targetSpecs: Array<{
    employeeId: string
    sourceTaskId: string
    role: TeamReviewRecipientRole
    preferredSessionId?: string
  }> = []
  switch (intent.type) {
    case 'agent_coordination.review.request': {
      if (!delegation.reviewer_employee_id) return unavailableWorkGateDelivery()
      targetSpecs.push({
        employeeId: delegation.reviewer_employee_id,
        sourceTaskId: delegation.parent_work_id,
        role: 'reviewer',
        ...(delegation.reviewer_employee_id === delegation.response_owner_employee_id
          ? { preferredSessionId: delegation.origin_session_id }
          : {}),
      })
      break
    }
    case 'agent_coordination.review.accept':
      targetSpecs.push(
        {
          employeeId: delegation.response_owner_employee_id,
          sourceTaskId: delegation.parent_work_id,
          role: 'response_owner',
          preferredSessionId: delegation.origin_session_id,
        },
        {
          employeeId: delegation.responsible_employee_id,
          sourceTaskId: delegation.delegated_work_id,
          role: 'responsible',
        }
      )
      break
    case 'agent_coordination.review.reject':
    case 'agent_coordination.review.request_revision':
      targetSpecs.push({
        employeeId: delegation.responsible_employee_id,
        sourceTaskId: delegation.delegated_work_id,
        role: 'responsible',
      })
      break
    case 'agent_coordination.work.complete':
      targetSpecs.push({
        employeeId: delegation.response_owner_employee_id,
        sourceTaskId: delegation.parent_work_id,
        role: 'response_owner',
        preferredSessionId: delegation.origin_session_id,
      })
      break
    default:
      return null
  }

  const resolvedTargets: Array<{
    sessionId: string
    employeeId: string
    sourceTaskId: string
    role: TeamReviewRecipientRole
  }> = []
  for (const spec of targetSpecs) {
    if (!uuid.safeParse(spec.employeeId).success || !uuid.safeParse(spec.sourceTaskId).success) {
      return unavailableWorkGateDelivery()
    }
    const matchingPage = await listWorkGateRecipientSessionsPage(
      { tenantId: intent.command.tenantId, trx },
      { taskId: spec.sourceTaskId, employeeId: spec.employeeId, preferredSessionId: spec.preferredSessionId },
    )
    if (matchingPage.rows.length !== 1 || matchingPage.next !== null) return unavailableWorkGateDelivery()
    const matches = matchingPage.rows
    const session = matches[0]!
    resolvedTargets.push({
      sessionId: session.id,
      employeeId: spec.employeeId,
      sourceTaskId: spec.sourceTaskId,
      role: spec.role,
    })
  }

  const lockIds = [
    ...new Set([intent.command.sessionId, ...resolvedTargets.map((target) => target.sessionId)]),
  ].sort()
  const lockedSessions: Awaited<ReturnType<typeof lockWorkGateAgentSessionsPage>>['rows'] = []
  let sessionAfter: string | null = null
  do {
    const page = await lockWorkGateAgentSessionsPage(
      { tenantId: intent.command.tenantId, trx }, lockIds, { after: sessionAfter },
    )
    lockedSessions.push(...page.rows)
    sessionAfter = page.next
  } while (sessionAfter !== null)
  const sessionById = new Map(lockedSessions.map((session) => [session.id, session]))
  const groupedTargets = new Map<string, WorkGateWakeRecipient>()
  for (const target of resolvedTargets) {
    const session = sessionById.get(target.sessionId)
    if (
      !session ||
      session.tenant_id !== intent.command.tenantId ||
      session.status === 'cancelled' ||
      session.status === 'paused' ||
      session.session_type !== 'task' ||
      session.source_entity_type !== 'task' ||
      session.source_entity_id !== target.sourceTaskId ||
      session.agent_id !== target.employeeId ||
      session.agent_loop_version !== 'canonical'
    ) {
      return unavailableWorkGateDelivery()
    }
    const existing = groupedTargets.get(target.sessionId)
    if (existing) {
      if (
        existing.employeeId !== target.employeeId ||
        existing.sourceTaskId !== target.sourceTaskId
      ) {
        return unavailableWorkGateDelivery()
      }
      if (!existing.roles.includes(target.role)) existing.roles.push(target.role)
    } else {
      groupedTargets.set(target.sessionId, {
        sessionId: target.sessionId,
        employeeId: target.employeeId,
        sourceTaskId: target.sourceTaskId,
        roles: [target.role],
        session,
      })
    }
  }

  const recipients = [...groupedTargets.values()]
    .map((target) => ({ ...target, roles: target.roles.sort() }))
    .sort((left, right) => left.sessionId.localeCompare(right.sessionId))
  return {
    eventType,
    recipients,
    delegationId: delegation.id,
    parentTaskId: delegation.parent_work_id,
    delegatedTaskId: delegation.delegated_work_id,
    responseOwnerEmployeeId: delegation.response_owner_employee_id,
  }
}

function stableReviewSnapshotHash(value: unknown): string {
  const canonical = (candidate: unknown): unknown => {
    if (Array.isArray(candidate)) return candidate.map(canonical)
    if (candidate && typeof candidate === 'object') {
      return Object.fromEntries(
        Object.keys(candidate as Record<string, unknown>)
          .sort()
          .map((key) => [key, canonical((candidate as Record<string, unknown>)[key])])
      )
    }
    return candidate
  }
  const serialized = JSON.stringify(canonical(value))
  if (serialized === undefined) throw new Error('Review snapshot cannot be serialized canonically.')
  return createHash('sha256').update(serialized).digest('hex')
}

function workCompletedWakePayloadForRecipient(input: {
  action: CoreEngineWorkGateAction
  snapshot: CoreEngineWorkGateSnapshot
  route: WorkGateWakeRoute
  recipient: WorkGateWakeRecipient
}): TeamWorkCompletedPayload {
  const { action, snapshot, route, recipient } = input
  if (
    action.plan.action !== 'work.complete' ||
    action.intentType !== 'agent_coordination.work.complete' ||
    action.plan.completion.outcome !== 'allowed' ||
    action.plan.completion.requestedTransition !== 'done' ||
    action.executionFence.tenantId !== snapshot.tenantId ||
    action.executionFence.actorEmployeeId !== snapshot.responsibleEmployeeId ||
    action.executionFence.sessionId !== snapshot.sessionId ||
    action.executionFence.runId !== snapshot.runId ||
    action.executionFence.workRef !== snapshot.workRef ||
    action.executionFence.workVersion !== snapshot.workVersion ||
    action.plan.workRef !== snapshot.workRef ||
    action.plan.expectedWorkVersion !== snapshot.workVersion ||
    route.eventType !== 'team.work.completed' ||
    route.delegatedTaskId !== snapshot.workRef.slice('task:'.length) ||
    snapshot.responseOwnerEmployeeId !== route.responseOwnerEmployeeId ||
    snapshot.requesterEmployeeId !== route.responseOwnerEmployeeId ||
    recipient.employeeId !== route.responseOwnerEmployeeId ||
    recipient.sourceTaskId !== route.parentTaskId ||
    recipient.roles.length !== 1 ||
    recipient.roles[0] !== 'response_owner'
  ) {
    throw new Error('WorkGate completion wake does not match its canonical response-owner route.')
  }

  const completion = snapshot.completionInput
  const resultRef = completion?.finalResultRef
  if (
    !completion ||
    completion.workRef !== snapshot.workRef ||
    completion.requestedTransition !== 'done' ||
    !resultRef?.startsWith('result:') ||
    !snapshot.validatedResultRefs.includes(resultRef)
  ) {
    throw new Error('Allowed WorkGate completion has no exact final TaskResult identity.')
  }
  const resultContentHash = snapshot.validatedResultContentHashes.find(
    (entry) => entry.resultRef === resultRef
  )?.contentHash
  if (!resultContentHash) {
    throw new Error('Allowed WorkGate completion has no exact final TaskResult content hash.')
  }

  let reviewBinding: TeamWorkCompletedPayload['review_binding'] = null
  if (snapshot.review) {
    const review = snapshot.review
    if (
      !review.reviewRef.startsWith('review:') ||
      review.workRef !== snapshot.workRef ||
      review.state !== 'accepted'
    ) {
      throw new Error('WorkGate completion Review binding is not the current accepted snapshot.')
    }
    reviewBinding = {
      review_ref: {
        ref_kind: 'team_review',
        ref_id: review.reviewRef.slice('review:'.length),
      },
      review_version: review.version,
      review_state: review.state,
      review_snapshot_hash: stableReviewSnapshotHash({
        review,
        resultContentHashes: snapshot.reviewResultContentHashes,
        definitionOfDone: snapshot.reviewDefinitionOfDone,
      }),
    }
  } else if (snapshot.reviewRequired) {
    throw new Error('WorkGate completion requires a persisted accepted Review snapshot.')
  }

  return workCompletedWakePayloadSchema.parse({
    schema: 'sara.team-work-completed.v1',
    status_key: 'done',
    action_log_id: action.actionLogId,
    recipient_role: 'response_owner',
    delegation_ref: { ref_kind: 'work_delegation', ref_id: route.delegationId },
    work_ref: { ref_kind: 'task', ref_id: route.delegatedTaskId },
    parent_work_ref: { ref_kind: 'task', ref_id: route.parentTaskId },
    result_ref: { ref_kind: 'task_result', ref_id: resultRef.slice('result:'.length) },
    result_content_hash: resultContentHash,
    review_binding: reviewBinding,
  })
}

function workGateWakePayloadForRecipient(input: {
  action: CoreEngineWorkGateAction
  snapshot: CoreEngineWorkGateSnapshot
  route: WorkGateWakeRoute
  recipient: WorkGateWakeRecipient
}): WorkGateWakePayload {
  const plan = input.action.plan
  if (plan.action === 'work.complete') {
    return workCompletedWakePayloadForRecipient(input)
  }
  if (plan.action === 'work.reopen') {
    throw new Error('Work reopen cannot produce a WorkGate wake.')
  }
  const review = plan.action === 'review.request' ? plan.snapshot : input.snapshot.review
  if (!review || !review.reviewRef.startsWith('review:')) {
    throw new Error('Persisted WorkGate action has no exact Review snapshot for wake delivery.')
  }
  const requestActionLogId = review.reviewRef.slice('review:'.length)
  const reviewState = plan.nextState
  const reviewForHash =
    plan.action === 'review.request'
      ? review
      : reviewAfterDecision({
          base: review,
          nextState: plan.nextState,
          expectedVersion: plan.expectedReviewVersion,
          deficiencyRefs: plan.action === 'review.request_revision' ? plan.deficiencyRefs : [],
        })
  if (!reviewForHash) {
    throw new Error('Persisted Review action does not match its expected current version.')
  }
  const resultHashes =
    plan.action === 'review.request'
      ? input.action.resultContentHashes
      : input.snapshot.reviewResultContentHashes
  const reviewSnapshotHash = stableReviewSnapshotHash({
    review: reviewForHash,
    resultContentHashes: resultHashes,
    definitionOfDone:
      plan.action === 'review.request'
        ? input.action.reviewDefinitionOfDone
        : input.snapshot.reviewDefinitionOfDone,
  })
  const payload = reviewWakePayloadSchema.parse({
    schema: 'sara.team-review-action.v1',
    status_key:
      reviewState === 'requested' || reviewState === 'accepted' ? 'review' : 'in_progress',
    action_log_id: input.action.actionLogId,
    request_action_log_id: requestActionLogId,
    work_ref: { ref_kind: 'task', ref_id: review.workRef.slice('task:'.length) },
    review_ref: { ref_kind: 'team_review', ref_id: requestActionLogId },
    review_version: reviewForHash.version,
    review_state: reviewState,
    review_snapshot_hash: reviewSnapshotHash,
    result_content_hashes: resultHashes.map(({ resultRef, contentHash }) => {
      if (!resultRef.startsWith('result:')) {
        throw new Error('Review wake result identity is not a canonical TaskResult ref.')
      }
      return {
        result_ref: { ref_kind: 'task_result', ref_id: resultRef.slice('result:'.length) },
        content_hash: contentHash,
      }
    }),
    recipient_roles: input.recipient.roles,
  })
  if (
    (reviewState === 'requested' &&
      (payload.recipient_roles.length !== 1 || payload.recipient_roles[0] !== 'reviewer')) ||
    ((reviewState === 'rejected' || reviewState === 'revision_requested') &&
      (payload.recipient_roles.length !== 1 || payload.recipient_roles[0] !== 'responsible')) ||
    (reviewState === 'accepted' &&
      !payload.recipient_roles.some((role) => role === 'responsible' || role === 'response_owner'))
  ) {
    throw new Error('Persisted Review action has an inconsistent canonical wake recipient role.')
  }
  return payload as ReviewWakePayload
}

async function persistWorkGateWakeCausesInTransaction(input: {
  trx: Transaction<Database>
  route: WorkGateWakeRoute | null
  intent: CoreEngineWorkGateIntent
  action: CoreEngineWorkGateAction
  snapshot: CoreEngineWorkGateSnapshot
}): Promise<void> {
  const { route } = input
  if (!route) return
  if (workGateWakeEventType(input.intent) !== route.eventType) {
    throw new Error('WorkGate wake route does not match the persisted action.')
  }
  const now = new Date()
  for (const recipient of route.recipients) {
    const payload = workGateWakePayloadForRecipient({
      action: input.action,
      snapshot: input.snapshot,
      route,
      recipient,
    })
    const dedupeKey =
      route.eventType === 'team.work.completed'
        ? `coreengine.work-gate-complete:${input.action.actionLogId}:${recipient.sessionId}`
        : `coreengine.work-gate-review:${input.action.actionLogId}:${recipient.sessionId}`
    const existing = await input.trx
      .selectFrom('agent_session_pending_event')
      .select(['id', 'session_id', 'event_type', 'event_payload'])
      .where('tenant_id', '=', input.intent.command.tenantId)
      .where('dedupe_key', '=', dedupeKey)
      .limit(1)
      .executeTakeFirst()
    if (existing) {
      const existingPayload = record(existing.event_payload)
      if (!existingPayload) throw new Error('Persisted WorkGate wake payload is malformed.')
      const marker = sessionWakeMarkerSchema.safeParse(
        existingPayload[SESSION_WAKE_CAUSE_PAYLOAD_KEY]
      )
      const { [SESSION_WAKE_CAUSE_PAYLOAD_KEY]: _marker, ...domainPayload } = existingPayload
      const parsed =
        route.eventType === 'team.work.completed'
          ? workCompletedWakePayloadSchema.safeParse(domainPayload)
          : reviewWakePayloadSchema.safeParse(domainPayload)
      if (
        existing.session_id !== recipient.sessionId ||
        existing.event_type !== route.eventType ||
        !marker.success ||
        marker.data.cause_id !== existing.id ||
        marker.data.tenant_id !== input.intent.command.tenantId ||
        marker.data.session_id !== recipient.sessionId ||
        marker.data.source_run_id !== input.action.executionFence.runId ||
        marker.data.reason !== `coreengine.work_gate.${route.eventType}` ||
        !parsed.success ||
        !isDeepStrictEqual(parsed.data, payload)
      ) {
        throw new Error('Existing WorkGate wake cause conflicts with its persisted action.')
      }
      continue
    }

    const causeId = randomUUID()
    await input.trx
      .insertInto('agent_session_pending_event')
      .values({
        id: causeId,
        tenant_id: input.intent.command.tenantId,
        session_id: recipient.sessionId,
        event_type: route.eventType,
        dedupe_key: dedupeKey,
        merge_key: route.eventType,
        event_payload: withSessionWakeCause(
          { ...payload },
          {
            causeId,
            tenantId: input.intent.command.tenantId,
            sessionId: recipient.sessionId,
            sourceRunId: input.action.executionFence.runId,
            reason: `coreengine.work_gate.${route.eventType}`,
            availableAt: now,
          }
        ),
        created_at: now,
        processed_at: null,
      })
      .execute()

    const sessionPatch = retainPendingSessionWakeCauseInStatePatch(
      {
        lock_status: recipient.session.active_run_id ? recipient.session.lock_status : 'idle',
        updated_at: now,
      },
      {
        targetStatus: recipient.session.status,
        currentNextRecheckAt: recipient.session.next_recheck_at,
        requestedNextRecheckAt: null,
        pendingWakeAt: now,
      }
    )
    await retainWorkGateAgentSessionWake(
      { tenantId: input.intent.command.tenantId, trx: input.trx }, recipient.sessionId, sessionPatch as Updateable<Database['agent_session']>,
    )
  }
}

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  return value as Record<string, unknown>
}

function refsFromDelegationEvidence(delegation: DelegationRow): WorkGateRef[] | null {
  const parsed = delegationRefsSchema.safeParse(delegation.evidence_refs_json)
  if (!parsed.success) return null
  return parsed.data.map(
    (_ref, index) => `delegation_evidence:${delegation.id}:${index}` as WorkGateRef
  )
}

function definitionOfDoneRefs(
  delegation: DelegationRow
): { items: string[]; refs: WorkGateRef[] } | null {
  const parsed = definitionOfDoneSchema.safeParse(delegation.definition_of_done_json)
  if (!parsed.success) return null
  return {
    items: parsed.data,
    refs: parsed.data.map(
      (_item, index) => `delegation_dod:${delegation.id}:${index}` as WorkGateRef
    ),
  }
}

function taskWorkState(status: unknown): CoreEngineWorkGateSnapshot['workState'] | null {
  if (status === 'in_progress') return 'in_progress'
  if (status === 'review') return 'in_review'
  if (status === 'done') return 'done'
  return null
}

function parsePersistedAction(row: {
  id: string
  result_json: unknown
}): CoreEngineWorkGateAction | null {
  const parsed = reviewJournalResultSchema.safeParse(row.result_json)
  if (!parsed.success || parsed.data.work_gate_authority.action.actionLogId !== row.id) return null
  return parsed.data.work_gate_authority.action as unknown as CoreEngineWorkGateAction
}

function invalidPersistedAction(id: string): CoreEngineWorkGateAction {
  return {
    type: 'work.complete',
    intentType: 'agent_coordination.work.complete',
    actionLogId: id,
    idempotencyKey: '',
    correlationId: '',
    commandFingerprint: '',
    executionFence: {
      tenantId: '',
      actorEmployeeId: '',
      activeHatId: '',
      sessionId: '',
      sessionVersion: -1,
      runId: '',
      runLeaseOwner: '',
      runLeaseGeneration: -1,
      stepId: '',
      toolCallId: '',
      workRef: 'task:invalid',
      workVersion: -1,
    },
    plan: { action: 'invalid' } as CoreEngineWorkGateAction['plan'],
    resultContentHashes: [],
    reviewDefinitionOfDone: [],
    policyEvidence: {
      decision: 'allow',
      policy_key: 'core.agent_coordination.work_gate.v1',
      authority: 'coreengine',
      actor_employee_id: '',
      responsible_employee_id: '',
    },
  }
}

function parseIntentFromActionLog(value: unknown): {
  intent: string
  command: Record<string, unknown>
} | null {
  const parsed = z
    .object({ intent: z.string(), command: z.record(z.string(), z.unknown()) })
    .passthrough()
    .safeParse(value)
  return parsed.success ? parsed.data : null
}

export function actionLogIntentMatchesAction(
  persistedIntent: { intent: string; command: Record<string, unknown> },
  action: CoreEngineWorkGateAction,
  row: { id: string; agent_id: string; status: string }
): boolean {
  const command = persistedIntent.command
  const fence = action.executionFence
  const plan = action.plan as unknown as Record<string, unknown>
  const planSnapshot = record(plan.snapshot)
  const planWorkRef = action.type === 'review.request' ? planSnapshot?.workRef : plan.workRef
  const reviewDecision =
    action.type === 'review.accept' ||
    action.type === 'review.reject' ||
    action.type === 'review.request_revision'
  return (
    row.id === action.actionLogId &&
    row.status === 'success' &&
    row.agent_id === fence.actorEmployeeId &&
    persistedIntent.intent === action.intentType &&
    action.intentType.startsWith('agent_coordination.') &&
    action.intentType.slice('agent_coordination.'.length) === action.type &&
    action.plan.action === action.type &&
    planWorkRef === fence.workRef &&
    (reviewDecision || plan.expectedWorkVersion === fence.workVersion) &&
    action.policyEvidence.actor_employee_id === fence.actorEmployeeId &&
    command.tenantId === fence.tenantId &&
    command.actorEmployeeId === fence.actorEmployeeId &&
    command.activeHatId === fence.activeHatId &&
    command.sessionId === fence.sessionId &&
    command.expectedSessionVersion === fence.sessionVersion &&
    command.runId === fence.runId &&
    command.runLeaseOwner === fence.runLeaseOwner &&
    command.runLeaseGeneration === fence.runLeaseGeneration &&
    command.stepId === fence.stepId &&
    command.toolCallId === fence.toolCallId &&
    command.subprocessId === null &&
    command.workRef === fence.workRef &&
    command.expectedWorkVersion === fence.workVersion
  )
}

function sameStoredRefs(value: unknown, expected: readonly WorkGateRef[]): boolean {
  const parsed = z.array(workGateRef).max(256).safeParse(value)
  return (
    parsed.success &&
    parsed.data.length === expected.length &&
    parsed.data.every((ref, index) => ref === expected[index])
  )
}

function normalizedDodAssessments(
  assessments: readonly DelegationDodAssessment[]
): DelegationDodAssessment[] {
  return assessments
    .map((assessment) => ({
      ...assessment,
      evidenceRefs: [...assessment.evidenceRefs].sort(),
    }))
    .sort((left, right) =>
      left.criterionRef < right.criterionRef ? -1 : left.criterionRef > right.criterionRef ? 1 : 0
    )
}

function sameStoredDodAssessments(
  value: unknown,
  expected: readonly DelegationDodAssessment[]
): boolean {
  const parsed = z.array(dodAssessmentSchema).max(128).safeParse(value)
  return (
    parsed.success &&
    JSON.stringify(normalizedDodAssessments(parsed.data)) ===
      JSON.stringify(normalizedDodAssessments(expected))
  )
}

function childResultBindingsMatchHashes(
  bindings: readonly ChildResultBinding[],
  hashes: CoreEngineWorkGateAction['resultContentHashes']
): boolean {
  return bindings.every((binding) =>
    hashes.some(
      ({ resultRef, contentHash }) =>
        resultRef === binding.resultRef && contentHash === binding.contentHash
    )
  )
}

function persistedReviewPinsAreWellFormed(
  snapshot: NonNullable<CoreEngineWorkGateSnapshot['review']>,
  action: CoreEngineWorkGateAction
): boolean {
  const resultRefs = new Set([...snapshot.resultRefs, ...snapshot.evidenceRefs])
  const criterionRefs = new Set<WorkGateRef>()
  const childDelegationRefs = new Set<WorkGateRef>()
  const childTaskRefs = new Set<WorkGateRef>()
  const childResultRefs = new Set<WorkGateRef>()
  const subprocessRefs = new Set<WorkGateRef>()
  const subprocessResultRefs = new Set<WorkGateRef>()
  for (const assessment of snapshot.dodAssessments) {
    if (
      criterionRefs.has(assessment.criterionRef) ||
      assessment.evidenceRefs.some((ref) => !resultRefs.has(ref))
    ) {
      return false
    }
    criterionRefs.add(assessment.criterionRef)
  }
  for (const binding of snapshot.childResultBindings) {
    if (
      !resultRefs.has(binding.resultRef) ||
      childDelegationRefs.has(binding.delegationRef) ||
      childTaskRefs.has(binding.childTaskRef) ||
      childResultRefs.has(binding.resultRef)
    ) {
      return false
    }
    childDelegationRefs.add(binding.delegationRef)
    childTaskRefs.add(binding.childTaskRef)
    childResultRefs.add(binding.resultRef)
  }
  for (const binding of snapshot.subprocessResultBindings ?? []) {
    if (
      !uuid.safeParse(snapshot.subprocessParentSessionId).success ||
      subprocessRefs.has(binding.subprocessRef) ||
      subprocessResultRefs.has(binding.resultRef) ||
      !subprocessResultBindingSchema.safeParse(binding).success
    ) {
      return false
    }
    subprocessRefs.add(binding.subprocessRef)
    subprocessResultRefs.add(binding.resultRef)
  }
  return (
    action.reviewDefinitionOfDone.length === snapshot.dodAssessments.length &&
    childResultBindingsMatchHashes(snapshot.childResultBindings, action.resultContentHashes)
  )
}

function reviewRequestIntentMatchesAction(
  persistedIntent: { intent: string; command: Record<string, unknown> },
  action: CoreEngineWorkGateAction,
  row: { id: string; agent_id: string; status: string }
): boolean {
  if (!actionLogIntentMatchesAction(persistedIntent, action, row)) return false
  const snapshot = requestReviewSnapshot(action, row.id)
  const plan = action.plan as Record<string, unknown>
  return Boolean(
    snapshot &&
    persistedIntent.intent === 'agent_coordination.review.request' &&
    snapshot.responsibleEmployeeId === action.executionFence.actorEmployeeId &&
    action.policyEvidence.responsible_employee_id === snapshot.responsibleEmployeeId &&
    snapshot.reviewerEmployeeId === persistedIntent.command.reviewerEmployeeId &&
    sameStoredRefs(persistedIntent.command.resultRefs, snapshot.resultRefs) &&
    sameStoredRefs(persistedIntent.command.evidenceRefs, snapshot.evidenceRefs) &&
    sameStoredDodAssessments(persistedIntent.command.dodAssessments, snapshot.dodAssessments) &&
    persistedReviewPinsAreWellFormed(snapshot, action) &&
    plan.expectedWorkVersion === action.executionFence.workVersion &&
    exactResultContentHashes(snapshot.resultRefs, action.resultContentHashes) &&
    action.reviewDefinitionOfDone.every((item) => typeof item === 'string' && item.length > 0)
  )
}

function reviewDecisionIntentMatchesAction(
  persistedIntent: { intent: string; command: Record<string, unknown> },
  action: CoreEngineWorkGateAction,
  row: { id: string; agent_id: string; status: string },
  review: NonNullable<CoreEngineWorkGateSnapshot['review']>
): boolean {
  if (!actionLogIntentMatchesAction(persistedIntent, action, row)) return false
  const command = persistedIntent.command
  const plan = action.plan as Record<string, unknown>
  if (
    command.workRef !== review.workRef ||
    command.reviewRef !== review.reviewRef ||
    command.expectedReviewVersion !== plan.expectedReviewVersion ||
    action.executionFence.actorEmployeeId !== review.reviewerEmployeeId ||
    action.policyEvidence.responsible_employee_id !== review.responsibleEmployeeId ||
    plan.workRef !== review.workRef ||
    plan.reviewRef !== review.reviewRef ||
    action.resultContentHashes.length !== 0 ||
    action.reviewDefinitionOfDone.length !== 0
  ) {
    return false
  }
  if (persistedIntent.intent === 'agent_coordination.review.accept') {
    return plan.nextState === 'accepted'
  }
  if (persistedIntent.intent === 'agent_coordination.review.reject') {
    return (
      plan.nextState === 'rejected' &&
      sameStoredRefs(command.reasonRefs, plan.reasonRefs as WorkGateRef[])
    )
  }
  if (persistedIntent.intent === 'agent_coordination.review.request_revision') {
    return (
      plan.nextState === 'revision_requested' &&
      sameStoredRefs(command.deficiencyRefs, plan.deficiencyRefs as WorkGateRef[])
    )
  }
  return false
}

function requestReviewSnapshot(
  action: CoreEngineWorkGateAction,
  rowId: string
): CoreEngineWorkGateSnapshot['review'] | null {
  if (
    action.intentType !== 'agent_coordination.review.request' ||
    action.plan.action !== 'review.request'
  ) {
    return null
  }
  const plan = action.plan as Record<string, unknown>
  const snapshot = record(plan.snapshot)
  if (!snapshot || snapshot.reviewRef !== `review:${rowId}`) return null
  const parsed = z
    .object({
      reviewRef: workGateRef,
      workRef: workGateRef,
      responsibleEmployeeId: uuid,
      reviewerEmployeeId: uuid,
      responseOwnerEmployeeId: uuid,
      state: z.literal('requested'),
      version: z.literal(1),
      resultRefs: z.array(workGateRef).max(256),
      evidenceRefs: z.array(workGateRef).max(128),
      dodAssessments: z.array(dodAssessmentSchema).max(128),
      childResultBindings: z.array(childResultBindingSchema).max(128),
      subprocessParentSessionId: uuid.optional(),
      subprocessResultBindings: uniqueSubprocessResultBindings.optional(),
      deficiencyRefs: z.array(workGateRef).max(128),
    })
    .strict()
    .safeParse(snapshot)
  return parsed.success
    ? {
        ...parsed.data,
        subprocessParentSessionId:
          parsed.data.subprocessParentSessionId ?? action.executionFence.sessionId,
        subprocessResultBindings: parsed.data.subprocessResultBindings ?? [],
      }
    : null
}

function reviewAfterDecision(input: {
  base: NonNullable<CoreEngineWorkGateSnapshot['review']>
  nextState: 'accepted' | 'rejected' | 'revision_requested'
  expectedVersion: number
  deficiencyRefs?: readonly WorkGateRef[]
}): NonNullable<CoreEngineWorkGateSnapshot['review']> | null {
  if (input.expectedVersion !== input.base.version) return null
  return {
    ...input.base,
    state: input.nextState,
    version: input.base.version + 1,
    deficiencyRefs:
      input.nextState === 'revision_requested' ? [...(input.deficiencyRefs ?? [])] : [],
  }
}

function currentReviewFromActions(input: {
  requestAction: CoreEngineWorkGateAction
  requestRowId: string
  decisionAction: CoreEngineWorkGateAction | null
  taskWorkRef: WorkGateRef
}): {
  review: NonNullable<CoreEngineWorkGateSnapshot['review']>
  resultContentHashes: CoreEngineWorkGateSnapshot['reviewResultContentHashes']
  definitionOfDone: string[]
} | null {
  const base = requestReviewSnapshot(input.requestAction, input.requestRowId)
  if (!base || base.workRef !== input.taskWorkRef) return null

  const baseHashes = input.requestAction.resultContentHashes
  const baseDefinition = input.requestAction.reviewDefinitionOfDone
  if (baseHashes.length !== base.resultRefs.length) return null

  if (!input.decisionAction) {
    return {
      review: base,
      resultContentHashes: baseHashes,
      definitionOfDone: [...baseDefinition],
    }
  }

  const action = input.decisionAction
  if (
    action.executionFence.workRef !== input.taskWorkRef ||
    !action.intentType.startsWith('agent_coordination.review.')
  ) {
    return null
  }
  const plan = action.plan as Record<string, unknown>
  if (plan.workRef !== input.taskWorkRef || plan.reviewRef !== base.reviewRef) return null
  const expectedVersion = plan.expectedReviewVersion
  if (expectedVersion !== base.version) return null
  const nextState = plan.nextState
  if (nextState !== 'accepted' && nextState !== 'rejected' && nextState !== 'revision_requested') {
    return null
  }
  const review = reviewAfterDecision({
    base,
    nextState,
    expectedVersion,
    deficiencyRefs: Array.isArray(plan.deficiencyRefs)
      ? (plan.deficiencyRefs as WorkGateRef[])
      : [],
  })
  if (!review) return null
  return {
    review,
    resultContentHashes: baseHashes,
    definitionOfDone: [...baseDefinition],
  }
}

async function loadRuntimeRows(
  trx: Transaction<Database>,
  intent: CoreEngineWorkGateIntent
): Promise<RuntimeRows | null> {
  const command = intent.command
  const session = await lockAgentSession({ tenantId: command.tenantId, trx }, command.sessionId)
  if (
    !session ||
    session.agent_id !== command.actorEmployeeId ||
    session.active_run_id !== command.runId ||
    Number(session.session_version) !== command.expectedSessionVersion
  ) {
    return null
  }

  const run = await lockWorkGateAgentRun({ tenantId: command.tenantId, trx }, command.sessionId, command.runId)
  if (
    !run ||
    run.finished_at !== null ||
    run.lease_current !== true ||
    run.lease_owner !== command.runLeaseOwner ||
    !Number.isSafeInteger(Number(run.lease_generation)) ||
    Number(run.lease_generation) !== command.runLeaseGeneration ||
    run.agent_loop_version !== 'canonical' ||
    !run.lease_expires_at
  ) {
    return null
  }

  const step = await lockWorkGateAgentStep({ tenantId: command.tenantId, trx }, {
    sessionId: command.sessionId, runId: command.runId, stepId: command.stepId, toolCallId: command.toolCallId,
  })
  if (!step || step.status !== 'running' || step.completed_at !== null) return null

  const agent = await trx
    .selectFrom('agent')
    .select(['id', 'hat_id', 'status'])
    .where('tenant_id', '=', command.tenantId)
    .where('id', '=', command.actorEmployeeId)
    .executeTakeFirst()
  if (!agent || agent.status !== 'active') return null

  const lineage = await trx
    .selectFrom('agent_subprocess_dispatch' as any)
    .select(['id'])
    .where('tenant_id', '=', command.tenantId)
    .where('child_session_id', '=', command.sessionId)
    .executeTakeFirst()
  if ((lineage?.id ?? null) !== command.subprocessId) return null

  return { session, run, step, agent, subprocessId: lineage?.id ?? null }
}

async function loadPersistedReview(
  database: Kysely<Database>,
  input: { tenantId: string; workRef: WorkGateRef },
  lockActionRows = true
): Promise<{
  review: CoreEngineWorkGateSnapshot['review']
  resultContentHashes: CoreEngineWorkGateSnapshot['reviewResultContentHashes']
  definitionOfDone: string[]
} | null> {
  const requestRow = await database
    .selectFrom('action_log')
    .select(['id', 'agent_id', 'status', 'intent_json', 'result_json'])
    .where('tenant_id', '=', input.tenantId)
    .where('source', '=', 'agent')
    .where('status', '=', 'success')
    .where(sql<boolean>`intent_json ->> 'intent' = 'agent_coordination.review.request'`)
    .where(sql<boolean>`intent_json #>> '{command,workRef}' = ${input.workRef}`)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst()
  if (!requestRow) return { review: null, resultContentHashes: [], definitionOfDone: [] }

  const requestIntent = parseIntentFromActionLog(requestRow.intent_json)
  const requestAction = parsePersistedAction(requestRow)
  if (
    !requestIntent ||
    requestIntent.intent !== 'agent_coordination.review.request' ||
    !requestAction
  ) {
    return null
  }
  const base = requestReviewSnapshot(requestAction, requestRow.id)
  if (
    !base ||
    base.workRef !== input.workRef ||
    !reviewRequestIntentMatchesAction(requestIntent, requestAction, requestRow)
  ) {
    return null
  }

  const decisionRow = await database
    .selectFrom('action_log')
    .select(['id', 'agent_id', 'status', 'intent_json', 'result_json'])
    .where('tenant_id', '=', input.tenantId)
    .where('source', '=', 'agent')
    .where('status', '=', 'success')
    .where(
      sql<boolean>`intent_json ->> 'intent' in (
        'agent_coordination.review.accept',
        'agent_coordination.review.reject',
        'agent_coordination.review.request_revision'
      )`
    )
    .where(sql<boolean>`intent_json #>> '{command,workRef}' = ${input.workRef}`)
    .where(sql<boolean>`intent_json #>> '{command,reviewRef}' = ${base.reviewRef}`)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .executeTakeFirst()

  const lockIds = [requestRow.id, ...(decisionRow ? [decisionRow.id] : [])].sort()
  const lockedRows = lockActionRows
    ? await database
        .selectFrom('action_log')
        .select(['id', 'agent_id', 'status', 'intent_json', 'result_json'])
        .where('tenant_id', '=', input.tenantId)
        .where('id', 'in', lockIds)
        .orderBy('id', 'asc')
        .forUpdate()
        .execute()
    : [requestRow, ...(decisionRow ? [decisionRow] : [])]
  const lockedById = new Map(lockedRows.map((row) => [row.id, row]))
  const lockedRequest = lockedById.get(requestRow.id)
  if (!lockedRequest) return null
  const lockedRequestIntent = parseIntentFromActionLog(lockedRequest.intent_json)
  const lockedRequestAction = parsePersistedAction(lockedRequest)
  if (
    !lockedRequestIntent ||
    !lockedRequestAction ||
    !reviewRequestIntentMatchesAction(lockedRequestIntent, lockedRequestAction, lockedRequest)
  ) {
    return null
  }

  let lockedDecisionAction: CoreEngineWorkGateAction | null = null
  if (decisionRow) {
    const lockedDecision = lockedById.get(decisionRow.id)
    if (!lockedDecision) return null
    const decisionIntent = parseIntentFromActionLog(lockedDecision.intent_json)
    lockedDecisionAction = parsePersistedAction(lockedDecision)
    if (
      !decisionIntent ||
      !lockedDecisionAction ||
      !reviewDecisionIntentMatchesAction(decisionIntent, lockedDecisionAction, lockedDecision, base)
    ) {
      return null
    }
  }

  const current = currentReviewFromActions({
    requestAction: lockedRequestAction,
    requestRowId: requestRow.id,
    decisionAction: lockedDecisionAction,
    taskWorkRef: input.workRef,
  })
  return current
    ? {
        review: current.review,
        resultContentHashes: current.resultContentHashes,
        definitionOfDone: current.definitionOfDone,
      }
    : null
}

/**
 * Read-only projection for the canonical Task context. It uses the same action-log parser and
 * transition reconstruction as the WorkGate transaction, but does not lock rows while rendering
 * context. A malformed journal returns unavailable; it is never presented as an absent review.
 */
export async function loadCoreEngineWorkGateReviewProjection(
  database: Kysely<Database>,
  input: { tenantId: string; taskId: string }
): Promise<{
  available: boolean
  review: CoreEngineWorkGateSnapshot['review']
  resultContentHashes: CoreEngineWorkGateSnapshot['reviewResultContentHashes']
  definitionOfDone: string[]
  current: boolean
}> {
  const projection = await loadPersistedReview(
    database,
    { tenantId: input.tenantId, workRef: `task:${input.taskId}` as WorkGateRef },
    false
  )
  if (!projection) {
    return {
      available: false,
      review: null,
      resultContentHashes: [],
      definitionOfDone: [],
      current: false,
    }
  }
  if (!projection.review) return { available: true, ...projection, current: true }

  const currentResultSnapshot = await loadCurrentWorkResultPins(database, input)
  const currentPins = currentResultSnapshot?.resultContentHashes ?? null
  const subprocessSnapshot = currentResultSnapshot
    ? await loadVerifiedSubprocessBindingSnapshot(database, {
        tenantId: input.tenantId,
        taskId: input.taskId,
        sourceSessionId: projection.review.subprocessParentSessionId ?? '',
        ownerEmployeeId: projection.review.responsibleEmployeeId,
        taskResult: currentResultSnapshot.rootTaskResult,
      })
    : null
  const incomingDelegations = await (database as any)
    .selectFrom('agent_work_delegation')
    .selectAll()
    .where('tenant_id', '=', input.tenantId)
    .where('delegated_work_type', '=', 'task')
    .where('delegated_work_id', '=', input.taskId)
    .orderBy('id', 'asc')
    .execute()
  const incoming =
    incomingDelegations.length === 1 ? (incomingDelegations[0] as DelegationRow) : null
  const currentDefinition = incoming ? definitionOfDoneRefs(incoming) : null
  const currentEvidenceRefs = incoming ? refsFromDelegationEvidence(incoming) : null
  const rootTask = currentResultSnapshot?.rootTask
  const delegatedReviewSourceCurrent = Boolean(
    incoming &&
    validDelegationContextRow(incoming) &&
    incoming.parent_work_type === 'task' &&
    incoming.parent_work_id === rootTask?.parent_task_id &&
    incoming.responsible_employee_id === rootTask?.assigned_agent_id &&
    incoming.responsible_employee_id === projection.review.responsibleEmployeeId &&
    incoming.reviewer_employee_id === projection.review.reviewerEmployeeId &&
    incoming.response_owner_employee_id === projection.review.responseOwnerEmployeeId &&
    currentDefinition &&
    currentEvidenceRefs &&
    currentDefinition.items.length === projection.definitionOfDone.length &&
    currentDefinition.items.every((item, index) => item === projection.definitionOfDone[index]) &&
    currentDefinition.refs.length === projection.review.dodAssessments.length &&
    sameWorkGateRefs(
      currentDefinition.refs,
      projection.review.dodAssessments.map(({ criterionRef }) => criterionRef)
    ) &&
    sameWorkGateRefs(currentEvidenceRefs, projection.review.evidenceRefs) &&
    currentResultSnapshot.childDelegations.length ===
      projection.review.childResultBindings.length &&
    sameChildResultBindingSnapshots(
      currentResultSnapshot.childResultBindings,
      projection.review.childResultBindings
    )
  )
  const legacyNoSubprocessReviewSourceCurrent = Boolean(
    incomingDelegations.length === 0 &&
      currentResultSnapshot &&
      currentResultSnapshot.childDelegations.length === 0 &&
      currentResultSnapshot.childResultBindings.length === 0 &&
      subprocessSnapshot?.current &&
      subprocessSnapshot.rows.length === 0 &&
      sameSubprocessResultBindings(projection.review.subprocessResultBindings, [])
  )
  const reviewSourceCurrent =
    delegatedReviewSourceCurrent || legacyNoSubprocessReviewSourceCurrent
  const expectedStatuses =
    projection.review.state === 'accepted'
      ? ['review', 'done']
      : projection.review.state === 'requested'
        ? ['review']
        : ['in_progress']
  const task = await database
    .selectFrom('task')
    .select(['status'])
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.taskId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()
  const current = Boolean(
    currentPins &&
    reviewSourceCurrent &&
    subprocessSnapshot?.current &&
    sameSubprocessResultBindings(
      projection.review.subprocessResultBindings,
      subprocessSnapshot.bindings
    ) &&
    task?.status !== undefined &&
    expectedStatuses.includes(task.status) &&
    sameResultContentHashes(projection.resultContentHashes, currentPins)
  )
  return { available: true, ...projection, current }
}

export interface CoreEngineTaskSessionWorkGateReadinessInput {
  tenantId: string
  taskId: string
  sessionId: string
  actorEmployeeId: string
  sessionVersion: number
  runId: string
  runLeaseOwner: string
  runLeaseGeneration: number
}

export type CoreEngineTaskSessionWorkGateReadiness =
  | { status: 'not_applicable'; scope: 'task_session' }
  | { status: 'unavailable'; scope: 'task_session' }
  | {
      status: 'available'
      scope: 'task_session'
      completionInput: CompletionPreconditionInput
      completion: CompletionGateResult
      taskStatus: Task['status']
      review: {
        required: boolean
        current: boolean
        state: ReviewSnapshot['state'] | null
      }
    }

/**
 * Read-only task-session projection for the no-step runtime finalizer. Unlike the transactional
 * WorkGate action loader, this has no tool step or mutation authority; the caller still applies
 * its existing pending-input and run-lease terminal fence when writing session state.
 */
export async function loadCoreEngineTaskSessionWorkGateReadiness(
  database: Kysely<Database>,
  input: CoreEngineTaskSessionWorkGateReadinessInput
): Promise<CoreEngineTaskSessionWorkGateReadiness> {
  const unavailable = (): CoreEngineTaskSessionWorkGateReadiness => ({
    status: 'unavailable',
    scope: 'task_session',
  })
  if (
    !uuid.safeParse(input.tenantId).success ||
    !uuid.safeParse(input.taskId).success ||
    !uuid.safeParse(input.sessionId).success ||
    !uuid.safeParse(input.actorEmployeeId).success ||
    !uuid.safeParse(input.runId).success ||
    !Number.isSafeInteger(input.sessionVersion) ||
    input.sessionVersion < 0 ||
    !Number.isSafeInteger(input.runLeaseGeneration) ||
    input.runLeaseGeneration < 1 ||
    typeof input.runLeaseOwner !== 'string' ||
    input.runLeaseOwner.length === 0
  ) {
    return unavailable()
  }

  try {
    const [session, run, agent, task] = await Promise.all([
      readWorkGateSessionRepository(database, input.tenantId,
        scope => getWorkGateCompletionSession(scope, input.sessionId)),
      readWorkGateSessionRepository(database, input.tenantId,
        scope => getWorkGateCompletionRun(scope, input.sessionId, input.runId)),
      database
        .selectFrom('agent')
        .select(['id', 'status'])
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.actorEmployeeId)
        .executeTakeFirst(),
      database
        .selectFrom('task')
        .select(['id', 'tenant_id', 'parent_task_id', 'assigned_agent_id', 'status'])
        .where('tenant_id', '=', input.tenantId)
        .where('id', '=', input.taskId)
        .where('deleted_at', 'is', null)
        .executeTakeFirst(),
    ])
    if (
      !session ||
      session.source_entity_type !== 'task' ||
      session.source_entity_id !== input.taskId ||
      session.agent_id !== input.actorEmployeeId ||
      session.agent_loop_version !== 'canonical' ||
      session.status !== 'active' ||
      Number(session.session_version) !== input.sessionVersion ||
      session.active_run_id !== input.runId ||
      !run ||
      run.agent_loop_version !== 'canonical' ||
      run.finished_at !== null ||
      run.lease_current !== true ||
      run.lease_owner !== input.runLeaseOwner ||
      Number(run.lease_generation) !== input.runLeaseGeneration ||
      !agent ||
      agent.status !== 'active' ||
      !task ||
      task.assigned_agent_id !== input.actorEmployeeId
    ) {
      return unavailable()
    }

    const workSnapshot = await loadCurrentWorkResultPins(database, input)
    if (!workSnapshot || !workSnapshot.rootTask) return unavailable()
    const currentTask = workSnapshot.rootTask
    if (currentTask.assigned_agent_id !== input.actorEmployeeId) return unavailable()
    const delegationDb = database as unknown as Kysely<
      Database & { agent_work_delegation: DelegationRow }
    >
    const incomingRows = (await delegationDb
      .selectFrom('agent_work_delegation')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('delegated_work_type', '=', 'task')
      .where('delegated_work_id', '=', input.taskId)
      .orderBy('id', 'asc')
      .execute()) as DelegationRow[]
    if (incomingRows.length > 1) return unavailable()
    const incoming = incomingRows[0] ?? null
    if (
      incoming &&
      (!validDelegationContextRow(incoming) ||
        incoming.parent_work_type !== 'task' ||
        incoming.parent_work_id !== currentTask.parent_task_id ||
        incoming.responsible_employee_id !== currentTask.assigned_agent_id)
    ) {
      return unavailable()
    }
    const outgoing = workSnapshot.childDelegations
    const outgoingResponseOwners = new Set(outgoing.map((row) => row.response_owner_employee_id))
    if (
      outgoing.some(
        (row) =>
          !validDelegationContextRow(row) ||
          row.parent_work_type !== 'task' ||
          row.parent_work_id !== input.taskId ||
          row.delegated_work_type !== 'task' ||
          row.origin_session_id !== input.sessionId ||
          row.requester_employee_id !== row.response_owner_employee_id ||
          row.response_owner_employee_id !== input.actorEmployeeId
      ) ||
      (outgoing.length > 0 &&
        (outgoingResponseOwners.size !== 1 ||
          currentTask.assigned_agent_id !== input.actorEmployeeId))
    ) {
      return unavailable()
    }

    const subprocessSnapshot = await loadVerifiedSubprocessBindingSnapshot(database, {
      tenantId: input.tenantId,
      taskId: input.taskId,
      sourceSessionId: input.sessionId,
      ownerEmployeeId: input.actorEmployeeId,
      taskResult: workSnapshot.rootTaskResult,
    })
    if (!subprocessSnapshot.current) return unavailable()

    const waitRows = await database
      .selectFrom('agent_session_wait')
      .select(['request_id', 'kind', 'status'])
      .where('tenant_id', '=', input.tenantId)
      .where('session_id', '=', input.sessionId)
      .orderBy('request_id', 'asc')
      .execute()
    const validWaitKinds = new Set([
      'human_question',
      'human_approval',
      'oauth_authorization',
      'timer',
      'dependency',
      'subprocess',
      'message_reply',
      'external_event',
      'rate_limit',
    ])
    const businessDependencies: CompletionPreconditionInput['businessDependencies'][number][] = []
    const humanInputs: CompletionPreconditionInput['humanInputs'][number][] = []
    for (const wait of waitRows) {
      if (!validWaitKinds.has(wait.kind)) return unavailable()
      const condition = {
        ref: `wait:${wait.request_id}` as WorkGateRef,
        required: true,
        resolved: wait.status === 'resolved' || wait.status === 'cancelled',
      }
      if (
        wait.kind === 'human_question' ||
        wait.kind === 'human_approval' ||
        wait.kind === 'message_reply' ||
        wait.kind === 'oauth_authorization'
      ) {
        humanInputs.push(condition)
      } else {
        businessDependencies.push(condition)
      }
    }

    const repairRows = await database
      .selectFrom('agent_tool_mutation_repair' as any)
      .select(['id', 'status'])
      .where('tenant_id', '=', input.tenantId)
      .where((eb: any) =>
        eb.or([eb('parent_task_id', '=', input.taskId), eb('target_task_id', '=', input.taskId)])
      )
      .where('status', 'in', ['pending', 'retrying', 'failed', 'blocked'])
      .orderBy('id', 'asc')
      .execute()
    const taskContext = new TaskContextService(database, new TaskService(database))
    const closeReadiness = await taskContext.getTaskCloseReadiness(
      input.tenantId,
      input.taskId,
      input.actorEmployeeId
    )
    if (!closeReadiness) return unavailable()

    const hasOpenWait = waitRows.some(
      (wait) => wait.status !== 'resolved' && wait.status !== 'cancelled'
    )
    if (
      !incoming &&
      outgoing.length === 0 &&
      subprocessSnapshot.rows.length === 0 &&
      !hasOpenWait &&
      repairRows.length === 0 &&
      closeReadiness.can_finalize
    ) {
      return { status: 'not_applicable', scope: 'task_session' }
    }

    const reviewProjection = await loadCoreEngineWorkGateReviewProjection(database, input)
    if (!reviewProjection.available) return unavailable()
    const reviewRequired = incoming !== null && incoming.reviewer_employee_id !== null
    const reviewCurrent = reviewProjection.review
      ? reviewProjection.current
      : !reviewRequired
    const acceptedReview =
      reviewProjection.review?.state === 'accepted' && reviewProjection.current
        ? reviewProjection.review
        : null
    const evidenceRefs = acceptedReview
      ? new Set(acceptedReview.dodAssessments.flatMap(({ evidenceRefs }) => evidenceRefs))
      : new Set<WorkGateRef>()
    const finalResultRef = taskResultRef(workSnapshot.rootTaskResult)
    const rootResultCanIncorporate = Boolean(
      finalResultRef &&
        subprocessSnapshot.current &&
        (outgoing.length === 0 ||
          (await loadVerifiedRootTaskChildBindings(database, {
            tenantId: input.tenantId,
            taskId: input.taskId,
            sessionId: input.sessionId,
            actorEmployeeId: input.actorEmployeeId,
            outgoing,
            workSnapshot,
          })))
    )
    const childResultBindingByDelegation = new Map(
      workSnapshot.childResultBindings.map((binding) => [binding.delegationRef, binding])
    )
    const taskById = new Map(workSnapshot.taskRows.map((row) => [row.id, row]))
    const delegatedChildren: RequiredChildInput[] = []
    for (const child of outgoing) {
      const result = workSnapshot.latestResultsByTask.get(child.delegated_work_id)
      const resultRef = taskResultRef(result)
      const childResultBinding = childResultBindingByDelegation.get(
        `delegation:${child.id}` as WorkGateRef
      )
      const boundResultCurrent = Boolean(
        resultRef && childResultBinding?.resultRef === resultRef
      )
      delegatedChildren.push({
        kind: 'delegation',
        ref: `delegation:${child.id}` as WorkGateRef,
        required: true,
        terminal: taskById.get(child.delegated_work_id)?.status === 'done',
        resultRequired: true,
        resultRef,
        resultDelivered: await delegatedTaskResultDelivered(database, {
          tenantId: input.tenantId,
          parentTaskId: input.taskId,
          delegation: child,
          result,
        }),
        incorporationEvidenceRefs:
          boundResultCurrent &&
          resultRef &&
          rootResultCanIncorporate &&
          (!reviewRequired || evidenceRefs.has(resultRef))
            ? [finalResultRef!]
            : [],
      })
    }
    const subprocessChildren: RequiredChildInput[] = subprocessSnapshot.rows.map((row: any) => {
      const ref = `subprocess:${row.dispatch_id}` as WorkGateRef
      const resultRef = row.result_id
        ? (`subprocess_result:${row.result_id}` as WorkGateRef)
        : null
      const binding = subprocessSnapshot.bindings.find((item) => item.subprocessRef === ref)
      return {
        kind: 'subprocess',
        ref,
        required: true,
        terminal: row.terminal_status === 'completed' && row.schema_valid === true,
        resultRequired: true,
        resultRef,
        resultDelivered: row.outbox_state === 'delivered' && row.delivered_at !== null,
        incorporationEvidenceRefs:
          binding &&
          resultRef &&
          resultRef === binding.resultRef &&
          finalResultRef &&
          rootResultCanIncorporate &&
          (!reviewRequired || evidenceRefs.has(finalResultRef))
            ? [finalResultRef]
            : [],
      }
    })

    const definition = incoming ? definitionOfDoneRefs(incoming) : { items: [], refs: [] }
    const currentEvidenceRefs = incoming ? refsFromDelegationEvidence(incoming) : []
    if (!definition || !currentEvidenceRefs) return unavailable()
    const assessmentByRef = new Map(
      (acceptedReview?.dodAssessments ?? []).map((assessment) => [
        assessment.criterionRef,
        assessment.evidenceRefs,
      ])
    )
    const requesterEmployeeId = incoming?.requester_employee_id ?? input.actorEmployeeId
    const responsibleEmployeeId = incoming?.responsible_employee_id ?? input.actorEmployeeId
    const reviewerEmployeeId = incoming?.reviewer_employee_id ?? null
    const unresolvedFailureRefs = repairRows.map((repair: any) => ({
      ref: `task_mutation_repair:${repair.id}` as WorkGateRef,
      kind:
        repair.status === 'pending' || repair.status === 'retrying'
          ? ('side_effect_unknown' as const)
          : ('permanent_failure' as const),
    }))
    const completionInput: CompletionPreconditionInput = {
      workRef: `task:${input.taskId}` as WorkGateRef,
      requestedTransition: 'done',
      modelDeclaredDone: false,
      endTurnRequested: false,
      children: [...delegatedChildren, ...subprocessChildren],
      businessDependencies,
      humanInputs,
      finalResultRef,
      definitionOfDone: definition.items.map((_, index) => ({
        ref: definition.refs[index]!,
        required: true,
        persistedEvidenceRefs: assessmentByRef.get(definition.refs[index]!) ?? [],
      })),
      requiredOutputSlots: [],
      closeReadinessPassed: closeReadiness.can_finalize,
      reviewerSeparationRequired: reviewRequired,
      requesterEmployeeId,
      responsibleEmployeeId,
      reviewerEmployeeId,
      unresolvedFailureRefs,
      // This read-only projection has no caller-supplied task version to compare. It is not
      // mutation authority; the Task/session owners retain their write-time fences.
      occAnchorsCurrent: true,
    }
    return {
      status: 'available',
      scope: 'task_session',
      completionInput,
      completion: evaluateCompletionPreconditions(completionInput),
      taskStatus: workSnapshot.rootTask.status,
      review: {
        required: reviewRequired,
        current: reviewCurrent,
        state: reviewProjection.review?.state ?? null,
      },
    }
  } catch {
    return unavailable()
  }
}

export interface CoreEngineDelegationContextItem {
  brief?: { id: string; requester: string; request: HandoverRequest }
  resultVersion?: string
  delegationRef: WorkGateRef
  taskRef: WorkGateRef
  expectedUpdatedAtExact: string | null
  roles: readonly ('requester' | 'responsible' | 'reviewer' | 'response_owner')[]
  definitionOfDone: readonly { ref: WorkGateRef; text: string }[]
  evidenceRefs: readonly WorkGateRef[]
  currentResult: { ref: WorkGateRef; contentHash: string } | null
  subprocessResultBindings?:
    | { status: 'available'; items: readonly SubprocessResultBinding[] }
    | { status: 'none' }
    | { status: 'unavailable' }
    | { status: 'not_authorized' }
  review:
    | { status: 'none' }
    | { status: 'current'; ref: WorkGateRef; version: number; state: string }
    | { status: 'stale' }
    | { status: 'unavailable' }
}

export type CoreEngineDelegationContextProjection =
  | { status: 'not_applicable' }
  | {
      status: 'available'
      incoming: CoreEngineDelegationContextItem | null
      related: readonly CoreEngineDelegationContextItem[]
    }
  | { status: 'unavailable'; reason: 'delegation_context_unavailable' }

/**
 * Authorized, content-free projection of real delegation criteria, current result identities and
 * current WorkGate review state for the canonical Task prompt. All lookups are tenant-scoped and
 * require a canonical `agent_work_delegation` binding; `parent_task_id` alone is not authority.
 */
export async function loadCoreEngineDelegationContextProjection(
  database: Kysely<Database>,
  input: {
    tenantId: string
    taskId: string
    parentTaskId: string | null
    assignedAgentId: string | null
    agentId: string | null
    updatedAtExact: string | null
  }
): Promise<CoreEngineDelegationContextProjection> {
  if (!input.agentId) return { status: 'not_applicable' }
  try {
    const delegationDb = database as unknown as Kysely<
      Database & { agent_work_delegation: DelegationRow }
    >
    const [incomingRows, outgoingRows] = await Promise.all([
      delegationDb
        .selectFrom('agent_work_delegation')
        .select([
          'id',
          'tenant_id',
          'parent_work_type',
          'parent_work_id',
          'delegated_work_type',
          'delegated_work_id',
          'requester_employee_id',
          'responsible_employee_id',
          'response_owner_employee_id',
          'reviewer_employee_id',
          'context_refs_json',
          sql<HandoverRequest['handover']>`(
            select log.intent_json #> '{command,request,handover}' from action_log log
            where log.tenant_id = agent_work_delegation.tenant_id
              and log.id = agent_work_delegation.action_log_id
              and log.agent_id = agent_work_delegation.requester_employee_id
          )`.as('handover'),
          'definition_of_done_json',
          'evidence_refs_json',
        ])
        .where('tenant_id', '=', input.tenantId)
        .where('delegated_work_type', '=', 'task')
        .where('delegated_work_id', '=', input.taskId)
        .orderBy('id', 'asc')
        .execute(),
      delegationDb
        .selectFrom('agent_work_delegation')
        .select([
          'id',
          'tenant_id',
          'parent_work_type',
          'parent_work_id',
          'delegated_work_type',
          'delegated_work_id',
          'requester_employee_id',
          'responsible_employee_id',
          'response_owner_employee_id',
          'reviewer_employee_id',
          'definition_of_done_json',
          'evidence_refs_json',
        ])
        .where('tenant_id', '=', input.tenantId)
        .where('parent_work_type', '=', 'task')
        .where('parent_work_id', '=', input.taskId)
        .where('delegated_work_type', '=', 'task')
        .orderBy('delegated_work_id', 'asc')
        .orderBy('id', 'asc')
        .execute(),
    ])
    const incoming = incomingRows as unknown as DelegationRow[]
    const outgoing = outgoingRows as unknown as DelegationRow[]
    if (incoming.length > 1) {
      return { status: 'unavailable', reason: 'delegation_context_unavailable' }
    }

    const authorizedIncoming = incoming[0] ? delegationContextRoles(incoming[0], input.agentId) : []
    const relevantOutgoing = outgoing.filter(
      (delegation) => delegationContextRoles(delegation, input.agentId).length > 0
    )
    if (incoming[0] && !validDelegationContextRow(incoming[0])) {
      return { status: 'unavailable', reason: 'delegation_context_unavailable' }
    }
    if (relevantOutgoing.some((delegation) => !validDelegationContextRow(delegation))) {
      return { status: 'unavailable', reason: 'delegation_context_unavailable' }
    }

    const includeIncoming = Boolean(
      incoming[0] &&
      authorizedIncoming.length > 0 &&
      incoming[0].parent_work_id === input.parentTaskId &&
      incoming[0].responsible_employee_id === input.assignedAgentId
    )
    if (
      incoming[0] &&
      authorizedIncoming.length > 0 &&
      (incoming[0].parent_work_id !== input.parentTaskId ||
        incoming[0].responsible_employee_id !== input.assignedAgentId)
    ) {
      return { status: 'unavailable', reason: 'delegation_context_unavailable' }
    }

    const relatedTaskIds = [...new Set(relevantOutgoing.map((row) => row.delegated_work_id))]
    if (relatedTaskIds.length !== relevantOutgoing.length) {
      return { status: 'unavailable', reason: 'delegation_context_unavailable' }
    }
    const relatedTaskRows = relatedTaskIds.length
      ? await database
          .selectFrom('task')
          .select(['id', 'parent_task_id', 'assigned_agent_id', 'status'])
          .select(
            sql<string>`to_char(updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
              'updated_at_exact'
            )
          )
          .where('tenant_id', '=', input.tenantId)
          .where('id', 'in', relatedTaskIds)
          .where('deleted_at', 'is', null)
          .execute()
      : []
    if (relatedTaskRows.length !== relatedTaskIds.length) {
      return { status: 'unavailable', reason: 'delegation_context_unavailable' }
    }
    const relatedTaskById = new Map(relatedTaskRows.map((task) => [task.id, task]))
    for (const delegation of relevantOutgoing) {
      const child = relatedTaskById.get(delegation.delegated_work_id)
      if (
        delegation.parent_work_id !== input.taskId ||
        !child ||
        child.parent_task_id !== input.taskId ||
        child.assigned_agent_id !== delegation.responsible_employee_id
      ) {
        return { status: 'unavailable', reason: 'delegation_context_unavailable' }
      }
    }

    const resultTaskIds = [...(includeIncoming ? [input.taskId] : []), ...relatedTaskIds]
    const resultRows = resultTaskIds.length
      ? await (database as any)
          .selectFrom('task_result')
          .selectAll()
          .select(sql<string>`created_at::text`.as('created_at_exact'))
          .where('tenant_id', '=', input.tenantId)
          .where('task_id', 'in', resultTaskIds)
          .where('deleted_at', 'is', null)
          .orderBy('id', 'asc')
          .execute()
      : []
    const latestResults = latestResultByTask(resultRows)
    const toItem = async (
      delegation: DelegationRow,
      taskId: string,
      roles: readonly ('requester' | 'responsible' | 'reviewer' | 'response_owner')[]
    ): Promise<CoreEngineDelegationContextItem | null> => {
      const done = definitionOfDoneRefs(delegation)
      const evidenceRefs = refsFromDelegationEvidence(delegation)
      if (!done || !evidenceRefs) return null
      const result = latestResults.get(taskId)
      const resultRef = taskResultRef(result)
      const resultPin = resultRef
        ? {
            ref: resultRef,
            contentHash: contentHash('task_result', result as Record<string, unknown>),
          }
        : null
      let subprocessResultBindings: NonNullable<
        CoreEngineDelegationContextItem['subprocessResultBindings']
      >
      if (!roles.includes('responsible') && !roles.includes('reviewer')) {
        subprocessResultBindings = { status: 'not_authorized' }
      } else if (!result || typeof result.agent_session_id !== 'string') {
        subprocessResultBindings = { status: 'unavailable' }
      } else {
        const subprocessSnapshot = await loadVerifiedSubprocessBindingSnapshot(database, {
          tenantId: input.tenantId,
          taskId,
          sourceSessionId: result.agent_session_id,
          ownerEmployeeId: delegation.responsible_employee_id,
          taskResult: result,
        })
        subprocessResultBindings =
          !subprocessSnapshot.current
            ? { status: 'unavailable' }
            : subprocessSnapshot.bindings.length > 0
              ? { status: 'available', items: subprocessSnapshot.bindings }
              : subprocessSnapshot.rows.length > 0
                ? { status: 'unavailable' }
                : { status: 'none' }
      }
      const expectedUpdatedAtExact =
        taskId === input.taskId
          ? input.updatedAtExact
          : (relatedTaskById.get(taskId)?.updated_at_exact ?? null)
      const reviewProjection = await loadCoreEngineWorkGateReviewProjection(database, {
        tenantId: input.tenantId,
        taskId,
      })
      let review: CoreEngineDelegationContextItem['review']
      if (!reviewProjection.available) review = { status: 'unavailable' }
      else if (!reviewProjection.review) review = { status: 'none' }
      else if (!reviewProjection.current) review = { status: 'stale' }
      else {
        review = {
          status: 'current',
          ref: reviewProjection.review.reviewRef,
          version: reviewProjection.review.version,
          state: reviewProjection.review.state,
        }
      }
      const returned = result?.created_by_agent_id === delegation.responsible_employee_id
        ? result.metadata_json?.delegation_handover : undefined
      return {
        ...(roles.includes('responsible') && taskId === input.taskId ? {
          brief: { id: delegation.id, requester: delegation.requester_employee_id, request: {
            handover: delegation.handover ?? undefined,
            context_refs: delegation.context_refs_json as HandoverRequest['context_refs'],
            evidence_refs: delegation.evidence_refs_json as HandoverRequest['evidence_refs'],
          } },
        } : {}),
        ...(returned?.delegation_id === delegation.id && returned.delegated_task_id === taskId &&
          typeof returned.task_version === 'string' && /^[0-9a-f]{64}$/.test(returned.task_version)
          ? { resultVersion: returned.task_version } : {}),
        delegationRef: `delegation:${delegation.id}` as WorkGateRef,
        taskRef: `task:${taskId}` as WorkGateRef,
        expectedUpdatedAtExact,
        roles,
        definitionOfDone: done.items.map((text, index) => ({ ref: done.refs[index]!, text })),
        evidenceRefs,
        currentResult: resultPin,
        subprocessResultBindings,
        review,
      }
    }

    const incomingItem = includeIncoming
      ? await toItem(incoming[0]!, input.taskId, authorizedIncoming)
      : null
    if (includeIncoming && !incomingItem) {
      return { status: 'unavailable', reason: 'delegation_context_unavailable' }
    }
    const relatedItems: CoreEngineDelegationContextItem[] = []
    for (const delegation of relevantOutgoing) {
      const item = await toItem(
        delegation,
        delegation.delegated_work_id,
        delegationContextRoles(delegation, input.agentId)
      )
      if (!item) return { status: 'unavailable', reason: 'delegation_context_unavailable' }
      relatedItems.push(item)
    }
    if (!incomingItem && relatedItems.length === 0) return { status: 'not_applicable' }
    return { status: 'available', incoming: incomingItem, related: relatedItems }
  } catch {
    // Query/contract failure must not be rendered as an empty DOD or absent delegation.
    return { status: 'unavailable', reason: 'delegation_context_unavailable' }
  }
}

function validDelegationContextRow(row: DelegationRow): boolean {
  return (
    uuid.safeParse(row.id).success &&
    row.parent_work_type === 'task' &&
    uuid.safeParse(row.parent_work_id).success &&
    row.delegated_work_type === 'task' &&
    uuid.safeParse(row.delegated_work_id).success &&
    uuid.safeParse(row.requester_employee_id).success &&
    uuid.safeParse(row.responsible_employee_id).success &&
    uuid.safeParse(row.response_owner_employee_id).success &&
    (row.reviewer_employee_id === null || uuid.safeParse(row.reviewer_employee_id).success)
  )
}

function delegationContextRoles(
  row: DelegationRow,
  agentId: string
): ('requester' | 'responsible' | 'reviewer' | 'response_owner')[] {
  const roles: ('requester' | 'responsible' | 'reviewer' | 'response_owner')[] = []
  if (row.requester_employee_id === agentId) roles.push('requester')
  if (row.responsible_employee_id === agentId) roles.push('responsible')
  if (row.reviewer_employee_id === agentId) roles.push('reviewer')
  if (row.response_owner_employee_id === agentId) roles.push('response_owner')
  return roles
}

async function loadCurrentWorkResultPins(
  database: Kysely<Database>,
  input: { tenantId: string; taskId: string }
): Promise<{
  resultContentHashes: CoreEngineWorkGateSnapshot['validatedResultContentHashes']
  rootTaskResult: any | undefined
  rootTask: { id: string; parent_task_id: string | null; assigned_agent_id: string | null; status: string } | undefined
  taskRows: readonly {
    id: string
    parent_task_id: string | null
    assigned_agent_id: string | null
    status: string
  }[]
  childDelegations: readonly DelegationRow[]
  childResultBindings: readonly ChildResultBinding[]
  latestResultsByTask: ReadonlyMap<string, any>
} | null> {
  const delegationDb = database as unknown as Kysely<
    Database & { agent_work_delegation: DelegationRow }
  >
  const children = (await delegationDb
    .selectFrom('agent_work_delegation')
    .select([
      'id',
      'tenant_id',
      'parent_work_type',
      'parent_work_id',
      'delegated_work_type',
      'delegated_work_id',
      'requester_employee_id',
      'responsible_employee_id',
      'response_owner_employee_id',
      'reviewer_employee_id',
      'definition_of_done_json',
      'context_refs_json',
      'evidence_refs_json',
      'expected_output_schema_json',
      'origin_hat_id',
      'origin_session_id',
    ])
    .where('tenant_id', '=', input.tenantId)
    .where('parent_work_type', '=', 'task')
    .where('parent_work_id', '=', input.taskId)
    .where('delegated_work_type', '=', 'task')
    .orderBy('delegated_work_id', 'asc')
    .orderBy('id', 'asc')
    .execute()) as DelegationRow[]
  if (new Set(children.map((row) => row.delegated_work_id)).size !== children.length) return null
  const taskIds = [input.taskId, ...children.map((row) => row.delegated_work_id)].sort()
  const tasks = await database
    .selectFrom('task')
    .select(['id', 'parent_task_id', 'assigned_agent_id', 'status'])
    .where('tenant_id', '=', input.tenantId)
    .where('id', 'in', taskIds)
    .where('deleted_at', 'is', null)
    .execute()
  if (tasks.length !== taskIds.length) return null
  const taskById = new Map(tasks.map((task) => [task.id, task]))
  for (const child of children) {
    const childTask = taskById.get(child.delegated_work_id)
    if (
      child.parent_work_type !== 'task' ||
      child.parent_work_id !== input.taskId ||
      child.delegated_work_type !== 'task' ||
      !childTask ||
      childTask.parent_task_id !== input.taskId ||
      childTask.assigned_agent_id !== child.responsible_employee_id
    ) {
      return null
    }
  }
  const resultRows = await (database as any)
    .selectFrom('task_result')
    .selectAll()
    .select(sql<string>`created_at::text`.as('created_at_exact'))
    .where('tenant_id', '=', input.tenantId)
    .where('task_id', 'in', taskIds)
    .where('deleted_at', 'is', null)
    .orderBy('id', 'asc')
    .execute()
  const latest = latestResultByTask(resultRows)
  const rootTaskResult = latest.get(input.taskId)
  const resultContentHashes = taskIds
    .map((taskId) => {
      const result = latest.get(taskId)
      const resultRef = taskResultRef(result)
      return resultRef
        ? { resultRef, contentHash: contentHash('task_result', result as Record<string, unknown>) }
        : null
    })
    .filter((pin): pin is NonNullable<typeof pin> => pin !== null)
    .sort((left, right) => (left.resultRef < right.resultRef ? -1 : 1))
  const resultHashByRef = new Map(
    resultContentHashes.map(({ resultRef, contentHash }) => [resultRef, contentHash])
  )
  const childResultBindings = children
    .flatMap((child) => {
      const resultRef = taskResultRef(latest.get(child.delegated_work_id))
      const childTaskRef = `task:${child.delegated_work_id}` as WorkGateRef
      const contentHash = resultRef ? resultHashByRef.get(resultRef) : undefined
      return resultRef && contentHash
        ? [
            {
              delegationRef: `delegation:${child.id}` as WorkGateRef,
              childTaskRef,
              resultRef,
              contentHash,
            },
          ]
        : []
    })
    .sort((left, right) =>
      left.delegationRef < right.delegationRef
        ? -1
        : left.delegationRef > right.delegationRef
          ? 1
          : 0
    )
  return {
    resultContentHashes,
    rootTaskResult,
    rootTask: taskById.get(input.taskId),
    taskRows: tasks,
    childDelegations: children,
    childResultBindings,
    latestResultsByTask: latest,
  }
}

async function loadVerifiedRootTaskChildBindings(
  database: Kysely<Database>,
  input: {
    tenantId: string
    taskId: string
    sessionId: string
    actorEmployeeId: string
    outgoing: readonly DelegationRow[]
    workSnapshot: NonNullable<Awaited<ReturnType<typeof loadCurrentWorkResultPins>>>
  }
): Promise<boolean> {
  const result = input.workSnapshot.rootTaskResult
  if (!taskResultRef(result) || input.outgoing.length === 0) return false
  const metadata = record(result.metadata_json)
  if (!metadata || !Object.hasOwn(metadata, DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY)) {
    return false
  }
  let envelope: ReturnType<typeof parseDelegatedRootResultBindingMetadata>
  try {
    envelope = parseDelegatedRootResultBindingMetadata(
      metadata[DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY]
    )
  } catch {
    return false
  }
  const [sourceRun, sourceStep] = await Promise.all([
    readWorkGateSessionRepository(database, input.tenantId,
      scope => getWorkGateSourceRun(scope, envelope.parent_run_id)),
    readWorkGateSessionRepository(database, input.tenantId,
      scope => getWorkGateSourceStep(scope, envelope.parent_step_id)),
  ])
  if (
    result.tenant_id !== input.tenantId ||
    result.task_id !== input.taskId ||
    result.created_by_agent_id !== input.actorEmployeeId ||
    result.agent_session_id !== input.sessionId ||
    result.agent_session_run_id !== envelope.parent_run_id ||
    result.agent_session_step_id !== envelope.parent_step_id ||
    envelope.tenant_id !== input.tenantId ||
    envelope.parent_task_id !== input.taskId ||
    envelope.parent_session_id !== input.sessionId ||
    envelope.actor_employee_id !== input.actorEmployeeId ||
    !sourceRun ||
    sourceRun.session_id !== input.sessionId ||
    sourceRun.agent_loop_version !== 'canonical' ||
    sourceRun.lease_owner !== envelope.run_lease_owner ||
    Number(sourceRun.lease_generation) !== envelope.run_lease_generation ||
    !sourceStep ||
    sourceStep.session_id !== input.sessionId ||
    sourceStep.run_id !== envelope.parent_run_id ||
    sourceStep.tool_call_id !== envelope.parent_tool_call_id ||
    envelope.child_results.length !== input.outgoing.length
  ) {
    return false
  }

  const envelopeByDelegation = new Map(
    envelope.child_results.map((binding) => [binding.delegation_id, binding])
  )
  if (
    envelopeByDelegation.size !== envelope.child_results.length ||
    new Set(envelope.child_results.map((binding) => binding.child_task_id)).size !==
      envelope.child_results.length ||
    new Set(envelope.child_results.map((binding) => binding.result_id)).size !==
      envelope.child_results.length
  ) {
    return false
  }
  const resultBindingByDelegation = new Map(
    input.workSnapshot.childResultBindings.map((binding) => [binding.delegationRef, binding])
  )
  const taskById = new Map(input.workSnapshot.taskRows.map((task) => [task.id, task]))

  for (const delegation of input.outgoing) {
    const task = taskById.get(delegation.delegated_work_id)
    const result = input.workSnapshot.latestResultsByTask.get(delegation.delegated_work_id)
    const resultRef = taskResultRef(result)
    const currentBinding = resultBindingByDelegation.get(
      `delegation:${delegation.id}` as WorkGateRef
    )
    const envelopeBinding = envelopeByDelegation.get(delegation.id)
    if (
      !task ||
      task.status !== 'done' ||
      !resultRef ||
      result.tenant_id !== input.tenantId ||
      result.task_id !== delegation.delegated_work_id ||
      !currentBinding ||
      currentBinding.resultRef !== resultRef ||
      !envelopeBinding ||
      envelopeBinding.child_task_id !== delegation.delegated_work_id ||
      envelopeBinding.result_id !== result.id ||
      envelopeBinding.content_hash !== contentHash('task_result', result as Record<string, unknown>) ||
      currentBinding.contentHash !== envelopeBinding.content_hash
    ) {
      return false
    }

    if (delegation.reviewer_employee_id !== null) {
      const review = await loadCoreEngineWorkGateReviewProjection(database, {
        tenantId: input.tenantId,
        taskId: delegation.delegated_work_id,
      })
      const reviewedHash = review.resultContentHashes.find((entry) => entry.resultRef === resultRef)
      if (
        !review.available ||
        !review.current ||
        review.review?.state !== 'accepted' ||
        review.review.reviewerEmployeeId !== delegation.reviewer_employee_id ||
        review.review.responsibleEmployeeId !== delegation.responsible_employee_id ||
        review.review.responseOwnerEmployeeId !== delegation.response_owner_employee_id ||
        review.review.workRef !== (`task:${delegation.delegated_work_id}` as WorkGateRef) ||
        !review.review.resultRefs.includes(resultRef) ||
        reviewedHash?.contentHash !== currentBinding.contentHash
      ) {
        return false
      }
    }
  }

  return true
}

function sameSubprocessResultBindings(
  left: readonly SubprocessResultBinding[] | undefined,
  right: readonly SubprocessResultBinding[]
): boolean {
  const canonical = (bindings: readonly SubprocessResultBinding[] | undefined) =>
    [...(bindings ?? [])]
      .map(({ subprocessRef, resultRef, contentHash }) => ({
        subprocessRef,
        resultRef,
        contentHash,
      }))
      .sort((a, b) =>
        a.subprocessRef < b.subprocessRef ? -1 : a.subprocessRef > b.subprocessRef ? 1 : 0
      )
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right))
}

function sameWorkGateRefs(left: readonly WorkGateRef[], right: readonly WorkGateRef[]): boolean {
  const canonical = (refs: readonly WorkGateRef[]) => [...refs].sort()
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right))
}

function sameChildResultBindingSnapshots(
  left: readonly ChildResultBinding[],
  right: readonly ChildResultBinding[]
): boolean {
  const canonical = (bindings: readonly ChildResultBinding[]) =>
    [...bindings]
      .map(({ delegationRef, childTaskRef, resultRef, contentHash }) => ({
        delegationRef,
        childTaskRef,
        resultRef,
        contentHash,
      }))
      .sort((a, b) =>
        a.delegationRef < b.delegationRef ? -1 : a.delegationRef > b.delegationRef ? 1 : 0
      )
  return JSON.stringify(canonical(left)) === JSON.stringify(canonical(right))
}

function latestResultByTask(rows: readonly any[]): Map<string, any> {
  const latest = new Map<string, any>()
  const sorted = [...rows].sort((left, right) => {
    if (left.task_id !== right.task_id) return left.task_id < right.task_id ? -1 : 1
    const leftTime = String(left.created_at_exact ?? left.created_at?.toISOString?.() ?? '')
    const rightTime = String(right.created_at_exact ?? right.created_at?.toISOString?.() ?? '')
    if (leftTime !== rightTime) return leftTime > rightTime ? -1 : 1
    return left.id < right.id ? 1 : left.id > right.id ? -1 : 0
  })
  for (const row of sorted) if (!latest.has(row.task_id)) latest.set(row.task_id, row)
  return latest
}

function taskResultRef(row: any | undefined): WorkGateRef | null {
  return row && row.status === 'final' && row.deleted_at === null
    ? (`result:${row.id}` as WorkGateRef)
    : null
}

async function delegatedTaskResultDelivered(
  trx: Kysely<Database> | Transaction<Database>,
  input: { tenantId: string; parentTaskId: string; delegation: DelegationRow; result: any }
): Promise<boolean> {
  if (!input.result || input.result.status !== 'final' || input.result.deleted_at !== null)
    return false
  const dedupeKey = `employee-delegation.task-result:${input.delegation.id}:${input.result.id}`
  const event = await trx
    .selectFrom('agent_session_pending_event')
    .select(['session_id', 'event_type', 'event_payload'])
    .where('tenant_id', '=', input.tenantId)
    .where('dedupe_key', '=', dedupeKey)
    .limit(1)
    .executeTakeFirst()
  const payload = record(event?.event_payload)
  const parsed = delegatedTaskResultEventSchema.safeParse(payload)
  if (!event || !parsed.success) return false
  const resultRow = parsed.data.task_result
  return (
    event.session_id === input.delegation.origin_session_id &&
    event.event_type === 'employee_delegation.task_result_available' &&
    parsed.data.tenant_id === input.tenantId &&
    parsed.data.delegation_id === input.delegation.id &&
    parsed.data.parent_task_id === input.parentTaskId &&
    parsed.data.parent_session_id === input.delegation.origin_session_id &&
    parsed.data.delegated_task_id === input.delegation.delegated_work_id &&
    parsed.data.requester_employee_id === input.delegation.requester_employee_id &&
    parsed.data.response_owner_employee_id === input.delegation.response_owner_employee_id &&
    parsed.data.reviewer_employee_id === input.delegation.reviewer_employee_id &&
    resultRow.id === input.result.id &&
    resultRow.task_id === input.result.task_id &&
    resultRow.tenant_id === input.result.tenant_id &&
    contentHash('task_result', resultRow as Record<string, unknown>) ===
      contentHash('task_result', input.result as Record<string, unknown>)
  )
}

async function loadSnapshotInTransaction(
  trx: Transaction<Database>,
  intent: CoreEngineWorkGateIntent,
  tasks: TaskService,
  captureWorkGateWakeRoute: (route: WorkGateWakeRoute | null, unavailable: boolean) => void
): Promise<CoreEngineWorkGateSnapshot | null> {
  const command = intent.command
  const taskId = command.workRef.startsWith('task:') ? command.workRef.slice(5) : ''
  if (!uuid.safeParse(taskId).success) return null

  const delegationDb = trx as unknown as Transaction<
    Database & { agent_work_delegation: DelegationRow }
  >
  const preLockRootDelegations = await delegationDb
    .selectFrom('agent_work_delegation')
    .selectAll()
    .where('tenant_id', '=', command.tenantId)
    .where('delegated_work_type', '=', 'task')
    .where('delegated_work_id', '=', taskId)
    .execute()
  if (preLockRootDelegations.length !== 1) return null
  const preLockRootDelegation = preLockRootDelegations[0] as DelegationRow
  if (preLockRootDelegation.parent_work_type !== 'task') return null

  let workGateWakeRoute: WorkGateWakeRoute | null = null
  let workGateWakeUnavailable = false
  try {
    workGateWakeRoute = await resolveWorkGateWakeRouteInTransaction(
      trx,
      intent,
      preLockRootDelegation
    )
  } catch (error) {
    if (!(error instanceof WorkGateDeliveryTargetUnavailableError)) throw error
    workGateWakeUnavailable = true
  }
  captureWorkGateWakeRoute(workGateWakeRoute, workGateWakeUnavailable)

  const runtime = await loadRuntimeRows(trx, intent)
  if (!runtime) return null

  const rootDelegations = await delegationDb
    .selectFrom('agent_work_delegation')
    .selectAll()
    .where('tenant_id', '=', command.tenantId)
    .where('delegated_work_type', '=', 'task')
    .where('delegated_work_id', '=', taskId)
    .execute()
  if (rootDelegations.length !== 1) return null
  const rootDelegation = rootDelegations[0] as DelegationRow
  if (
    rootDelegation.parent_work_type !== 'task' ||
    !workGateWakeDelegationBindingMatches(preLockRootDelegation, rootDelegation)
  ) {
    return null
  }

  const childDelegations = (await delegationDb
    .selectFrom('agent_work_delegation')
    .selectAll()
    .where('tenant_id', '=', command.tenantId)
    .where('parent_work_type', '=', 'task')
    .where('parent_work_id', '=', taskId)
    .where('delegated_work_type', '=', 'task')
    .orderBy('delegated_work_id', 'asc')
    .orderBy('id', 'asc')
    .execute()) as DelegationRow[]
  if (
    new Set(childDelegations.map((row) => row.delegated_work_id)).size !== childDelegations.length
  ) {
    return null
  }

  const taskIds = [taskId, ...childDelegations.map((row) => row.delegated_work_id)].sort()
  const taskRows = await trx
    .selectFrom('task')
    .selectAll()
    .select(sql<string>`updated_at::text`.as('updated_at_exact'))
    .where('tenant_id', '=', command.tenantId)
    .where('id', 'in', taskIds)
    .where('deleted_at', 'is', null)
    .orderBy('id', 'asc')
    .forUpdate()
    .execute()
  if (taskRows.length !== taskIds.length) return null
  const taskById = new Map(taskRows.map((row) => [row.id, row as any]))
  const task = taskById.get(taskId)
  if (
    !task ||
    task.assigned_agent_id !== rootDelegation.responsible_employee_id ||
    task.parent_task_id !== rootDelegation.parent_work_id
  ) {
    return null
  }
  for (const child of childDelegations) {
    const childTask = taskById.get(child.delegated_work_id)
    if (
      child.parent_work_type !== 'task' ||
      child.parent_work_id !== taskId ||
      !childTask ||
      childTask.parent_task_id !== taskId ||
      childTask.assigned_agent_id !== child.responsible_employee_id
    ) {
      return null
    }
  }

  const activeHatId = runtime.agent.hat_id ?? task.hat_id
  if (activeHatId !== command.activeHatId) return null

  const latestTaskResultRows = await trx
    .selectFrom('task_result' as any)
    .selectAll()
    .select(sql<string>`created_at::text`.as('created_at_exact'))
    .where('tenant_id', '=', command.tenantId)
    .where('task_id', 'in', taskIds)
    .where('deleted_at', 'is', null)
    .orderBy('id', 'asc')
    .forUpdate()
    .execute()
  const latestResultsByTask = latestResultByTask(latestTaskResultRows)
  const currentResultRows = [...taskIds]
    .map((id) => latestResultsByTask.get(id))
    .filter((row): row is NonNullable<typeof row> => Boolean(row))
  const resultRefs = currentResultRows
    .map((row) => taskResultRef(row))
    .filter((ref): ref is WorkGateRef => ref !== null)
    .sort()
  const resultHashes = currentResultRows
    .map((row) => {
      const resultRef = taskResultRef(row)
      return resultRef
        ? { resultRef, contentHash: contentHash('task_result', row as Record<string, unknown>) }
        : null
    })
    .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
    .sort((left, right) => (left.resultRef < right.resultRef ? -1 : 1))
  const resultHashByRef = new Map(
    resultHashes.map(({ resultRef, contentHash }) => [resultRef, contentHash])
  )
  const validatedChildResultBindings = childDelegations
    .flatMap((child) => {
      const resultRef = taskResultRef(latestResultsByTask.get(child.delegated_work_id))
      const contentHash = resultRef ? resultHashByRef.get(resultRef) : undefined
      return resultRef && contentHash
        ? [
            {
              delegationRef: `delegation:${child.id}` as WorkGateRef,
              childTaskRef: `task:${child.delegated_work_id}` as WorkGateRef,
              resultRef,
              contentHash,
            },
          ]
        : []
    })
    .sort((left, right) =>
      left.delegationRef < right.delegationRef
        ? -1
        : left.delegationRef > right.delegationRef
          ? 1
          : 0
    )
  const latestRootResult = latestResultsByTask.get(taskId)
  const finalResultRef = taskResultRef(latestRootResult)
  const reviewState = await loadPersistedReview(trx, {
    tenantId: command.tenantId,
    workRef: command.workRef,
  })
  if (!reviewState) return null
  const usesFrozenReviewSession =
    (intent.type === 'agent_coordination.review.accept' ||
      intent.type === 'agent_coordination.review.reject' ||
      intent.type === 'agent_coordination.review.request_revision') &&
    reviewState.review !== null
  const usesAcceptedReviewSession =
    intent.type === 'agent_coordination.work.complete' &&
    reviewState.review?.state === 'accepted'
  const subprocessParentSessionId =
    usesFrozenReviewSession || usesAcceptedReviewSession
      ? reviewState.review!.subprocessParentSessionId ?? command.sessionId
      : command.sessionId

  const rootEvidenceRefs = refsFromDelegationEvidence(rootDelegation)
  const rootDefinition = definitionOfDoneRefs(rootDelegation)
  if (!rootEvidenceRefs || !rootDefinition) return null

  const taskContext = new TaskContextService(trx as unknown as Kysely<Database>, tasks)
  const closeReadiness = await taskContext.getTaskCloseReadiness(
    command.tenantId,
    taskId,
    rootDelegation.responsible_employee_id
  )
  if (!closeReadiness) return null

  const delegatedChildren: RequiredChildInput[] = []
  for (const child of childDelegations) {
    const result = latestResultsByTask.get(child.delegated_work_id)
    const resultRef = taskResultRef(result)
    delegatedChildren.push({
      kind: 'delegation',
      ref: `delegation:${child.id}` as WorkGateRef,
      required: true,
      terminal: taskById.get(child.delegated_work_id)?.status === 'done',
      resultRequired: true,
      resultRef,
      resultDelivered: await delegatedTaskResultDelivered(trx, {
        tenantId: command.tenantId,
        parentTaskId: taskId,
        delegation: child,
        result,
      }),
      // The snapshot never infers incorporation from state or delivery. A later ReviewRequest may
      // project an exact, persisted per-DOD assessment over this child result into the pure gate.
      incorporationEvidenceRefs: [],
    })
  }

  const subprocessSnapshot = await loadVerifiedSubprocessBindingSnapshot(trx, {
    tenantId: command.tenantId,
    taskId,
    sourceSessionId: subprocessParentSessionId,
    ownerEmployeeId: rootDelegation.responsible_employee_id,
    taskResult: latestRootResult,
  })
  const subprocessRows = subprocessSnapshot.rows
  const subprocessChildren: RequiredChildInput[] = subprocessRows.map((row: any) => ({
    kind: 'subprocess',
    ref: `subprocess:${row.dispatch_id}` as WorkGateRef,
    required: true,
    terminal: row.terminal_status === 'completed' && row.schema_valid === true,
    resultRequired: true,
    resultRef: row.result_id ? (`subprocess_result:${row.result_id}` as WorkGateRef) : null,
    resultDelivered: row.outbox_state === 'delivered' && row.delivered_at !== null,
    incorporationEvidenceRefs: [],
  }))

  const waitRows = await trx
    .selectFrom('agent_session_wait')
    .select(['request_id', 'kind', 'status'])
    .where('tenant_id', '=', command.tenantId)
    .where('session_id', '=', command.sessionId)
    .orderBy('request_id', 'asc')
    .execute()
  const validWaitKinds = new Set([
    'human_question',
    'human_approval',
    'oauth_authorization',
    'timer',
    'dependency',
    'subprocess',
    'message_reply',
    'external_event',
    'rate_limit',
  ])
  const businessDependencies: Array<{
    ref: WorkGateRef
    required: boolean
    resolved: boolean
  }> = []
  const humanInputs: Array<{ ref: WorkGateRef; required: boolean; resolved: boolean }> = []
  for (const wait of waitRows) {
    if (!validWaitKinds.has(wait.kind)) return null
    const condition = {
      ref: `wait:${wait.request_id}` as WorkGateRef,
      required: true,
      resolved: wait.status === 'resolved' || wait.status === 'cancelled',
    }
    if (
      wait.kind === 'human_question' ||
      wait.kind === 'human_approval' ||
      wait.kind === 'message_reply' ||
      wait.kind === 'oauth_authorization'
    ) {
      humanInputs.push(condition)
    } else {
      businessDependencies.push(condition)
    }
  }

  const repairRows = await trx
    .selectFrom('agent_tool_mutation_repair' as any)
    .select(['id', 'status'])
    .where('tenant_id', '=', command.tenantId)
    .where((eb: any) =>
      eb.or([eb('parent_task_id', '=', taskId), eb('target_task_id', '=', taskId)])
    )
    .where('status', 'in', ['pending', 'retrying', 'failed', 'blocked'])
    .orderBy('id', 'asc')
    .execute()
  const unresolvedFailureRefs = repairRows.map((repair: any) => ({
    ref: `task_mutation_repair:${repair.id}` as WorkGateRef,
    kind:
      repair.status === 'pending' || repair.status === 'retrying'
        ? ('side_effect_unknown' as const)
        : ('permanent_failure' as const),
  }))
  for (const child of subprocessRows as any[]) {
    if (child.terminal_status && child.terminal_status !== 'completed') {
      unresolvedFailureRefs.push({
        ref: `subprocess:${child.dispatch_id}` as WorkGateRef,
        kind: 'permanent_failure' as const,
      })
    }
  }

  const workState = taskWorkState(task.status)
  const versionRow = await trx
    .selectFrom('task')
    .select(sql<number>`(extract(epoch from updated_at) * 1000000)::bigint`.as('version'))
    .where('tenant_id', '=', command.tenantId)
    .where('id', '=', taskId)
    .executeTakeFirst()
  const workVersion = Number(versionRow?.version)
  if (
    !workState ||
    !Number.isSafeInteger(workVersion) ||
    workVersion < 0 ||
    typeof task.updated_at_exact !== 'string'
  ) {
    return null
  }

  const currentReviewDefinition = rootDefinition.items
  const review = reviewState.review
  const validatedReasonRefs = [...resultRefs, ...rootEvidenceRefs, ...rootDefinition.refs].sort()
  const completionInput: NonNullable<CoreEngineWorkGateSnapshot['completionInput']> = {
    workRef: command.workRef,
    requestedTransition: intent.type === 'agent_coordination.review.request' ? 'review' : 'done',
    modelDeclaredDone: false,
    endTurnRequested: false,
    children: [...delegatedChildren, ...subprocessChildren],
    businessDependencies,
    humanInputs,
    finalResultRef,
    definitionOfDone: rootDefinition.items.map((item, index) => ({
      ref: rootDefinition.refs[index]!,
      required: true,
      persistedEvidenceRefs: [],
    })),
    requiredOutputSlots: [],
    closeReadinessPassed: closeReadiness.can_finalize,
    reviewerSeparationRequired: rootDelegation.reviewer_employee_id !== null,
    requesterEmployeeId: rootDelegation.requester_employee_id,
    responsibleEmployeeId: rootDelegation.responsible_employee_id,
    reviewerEmployeeId: rootDelegation.reviewer_employee_id,
    unresolvedFailureRefs,
    occAnchorsCurrent: workVersion === command.expectedWorkVersion,
  }

  const expectedResultRefs = resultRefs
  if (
    review &&
    !reviewState.resultContentHashes.every(({ resultRef }) =>
      expectedResultRefs.includes(resultRef)
    )
  ) {
    return null
  }

  return {
    tenantId: runtime.session.tenant_id,
    actorEmployeeId: runtime.session.agent_id,
    activeHatId,
    sessionId: runtime.session.id,
    sessionVersion: runtime.session.session_version,
    runId: runtime.run.id,
    runLeaseOwner: runtime.run.lease_owner,
    runLeaseGeneration: Number(runtime.run.lease_generation),
    runLeaseExpiresAt: runtime.run.lease_expires_at.toISOString(),
    runFinishedAt: runtime.run.finished_at?.toISOString() ?? null,
    stepId: runtime.step.id,
    toolCallId: runtime.step.tool_call_id,
    subprocessId: runtime.subprocessId,
    agentLoopVersion: runtime.run.agent_loop_version,
    workTenantId: task.tenant_id,
    workRef: `task:${task.id}` as WorkGateRef,
    workVersion,
    workUpdatedAt: task.updated_at_exact,
    workState,
    requesterEmployeeId: rootDelegation.requester_employee_id,
    responsibleEmployeeId: rootDelegation.responsible_employee_id,
    reviewerEmployeeId: rootDelegation.reviewer_employee_id,
    responseOwnerEmployeeId: rootDelegation.response_owner_employee_id,
    reviewRequired: rootDelegation.reviewer_employee_id !== null,
    review,
    completionInput,
    selfApprovalPolicy: 'forbid',
    workRisk: 'standard',
    allowedReopenEmployeeIds: [
      ...new Set([
        rootDelegation.requester_employee_id,
        rootDelegation.responsible_employee_id,
        rootDelegation.response_owner_employee_id,
      ]),
    ],
    validatedResultRefs: resultRefs,
    validatedResultContentHashes: resultHashes,
    reviewResultContentHashes: reviewState.resultContentHashes,
    delegationDefinitionOfDone: currentReviewDefinition,
    delegationDefinitionOfDoneRefs: rootDefinition.refs,
    validatedChildResultBindings,
    subprocessParentSessionId,
    validatedSubprocessResultBindings: subprocessSnapshot.bindings,
    subprocessBindingsCurrent: subprocessSnapshot.current,
    reviewDefinitionOfDone: reviewState.definitionOfDone,
    validatedEvidenceRefs: rootEvidenceRefs,
    validatedReasonRefs,
  }
}

export class CoreEngineWorkGatePersistencePort implements CoreEngineWorkGateTransactionPort {
  constructor(private readonly database?: Kysely<Database>) {}

  async transaction<T>(operation: (trx: CoreEngineWorkGateTransaction) => Promise<T>): Promise<T> {
    const database = this.database ?? getDatabase()
    const transactionResult = await database
      .transaction()
      .execute(async (trx) => this.withinTransaction(trx, (port) => port.transaction(operation)))
    await transactionResult.afterCommit()
    return transactionResult.result
  }

  /**
   * Bind the WorkGate port to an existing canonical Task transaction. This lets the Task status
   * caller classify a real delegation and run the fenced authority in one transaction without
   * changing the authority's lock order or opening a nested transaction.
   */
  async withinTransaction<T>(
    trx: Transaction<Database>,
    operation: (port: CoreEngineWorkGateTransactionPort) => Promise<T>
  ): Promise<{ result: T; afterCommit: () => Promise<void> }> {
    const postCommitUpdates: Array<{ taskService: TaskService; update: WorkGateTaskUpdate }> = []
    const tasks = new TaskService(trx as unknown as Kysely<Database>)
    let workGateWakeRoute: WorkGateWakeRoute | null = null
    let workGateWakeUnavailable = false
    const transaction: CoreEngineWorkGateTransaction = {
      findPersistedAction: (input) => this.findPersistedAction(trx, input),
      loadSnapshot: (intent) =>
        loadSnapshotInTransaction(trx, intent, tasks, (route, unavailable) => {
          workGateWakeRoute = route
          workGateWakeUnavailable = unavailable
        }),
      assertWorkGateDeliveryAvailable: async () => {
        if (workGateWakeUnavailable) throw new WorkGateDeliveryTargetUnavailableError()
      },
      persistAction: async (input) => {
        const update = await this.persistAction(trx, tasks, input, workGateWakeRoute)
        if (update) postCommitUpdates.push({ taskService: tasks, update })
      },
    }
    const transactionPort: CoreEngineWorkGateTransactionPort = {
      transaction: (callback) => callback(transaction),
    }
    const result = await operation(transactionPort)
    return {
      result,
      afterCommit: async () => {
        for (const { taskService, update } of postCommitUpdates) {
          await taskService.afterTaskUpdateCommitted(
            update.task,
            update.previousStatus,
            update.actorContext,
            update.sourceRunId
          )
        }
      },
    }
  }

  private async findPersistedAction(
    trx: Transaction<Database>,
    input: Parameters<CoreEngineWorkGateTransaction['findPersistedAction']>[0]
  ): Promise<PersistedCoreEngineWorkGateAction | null> {
    // Serialize the exact idempotency namespace before either this lookup or the later work-graph
    // row locks. A concurrent identical command then observes the committed action here and
    // returns its normal duplicate result instead of failing its now-stale Task snapshot.
    const lockIdentity = `sara:core-engine-work-gate:agent:${input.tenantId}:${input.idempotencyKey}`
    await sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockIdentity}, 0))`.execute(trx)

    const row = await trx
      .selectFrom('action_log')
      .select(['id', 'agent_id', 'status', 'intent_json', 'result_json'])
      .where('tenant_id', '=', input.tenantId)
      .where('source', '=', 'agent')
      .where('agent_id', '=', input.actorEmployeeId)
      .where('idempotency_key', '=', input.idempotencyKey)
      .orderBy('created_at', 'asc')
      .orderBy('id', 'asc')
      .limit(1)
      .executeTakeFirst()
    if (!row) return null
    const action = parsePersistedAction(row)
    const persistedIntent = parseIntentFromActionLog(row.intent_json)
    const validAction =
      action && persistedIntent && actionLogIntentMatchesAction(persistedIntent, action, row)
        ? action
        : invalidPersistedAction(row.id)
    return { actionLogId: row.id, action: validAction }
  }

  private async persistAction(
    trx: Transaction<Database>,
    tasks: TaskService,
    input: Parameters<CoreEngineWorkGateTransaction['persistAction']>[0],
    workGateWakeRoute: WorkGateWakeRoute | null
  ): Promise<WorkGateTaskUpdate | null> {
    const { intent, action, snapshot } = input
    const command = intent.command
    const runtimeCurrent = await getWorkGateCurrentRuntime(
      { tenantId: command.tenantId, trx }, command.sessionId, command.runId,
    )
    if (
      !runtimeCurrent ||
      runtimeCurrent.active_run_id !== command.runId ||
      Number(runtimeCurrent.session_version) !== command.expectedSessionVersion ||
      runtimeCurrent.finished_at !== null ||
      runtimeCurrent.lease_current !== true ||
      runtimeCurrent.lease_owner !== command.runLeaseOwner ||
      Number(runtimeCurrent.lease_generation) !== command.runLeaseGeneration
    ) {
      throw new Error('WORK_GATE_RUNTIME_FENCE_CHANGED_BEFORE_TASK_WRITE')
    }

    let taskUpdate: WorkGateTaskUpdate | null = null
    let nextTaskStatus: 'review' | 'in_progress' | 'done' | null = null
    if (action.plan.action === 'review.request') nextTaskStatus = 'review'
    else if (
      action.plan.action === 'review.reject' ||
      action.plan.action === 'review.request_revision' ||
      action.plan.action === 'work.reopen'
    ) {
      nextTaskStatus = 'in_progress'
    } else if (action.plan.action === 'work.complete') nextTaskStatus = 'done'

    if (nextTaskStatus) {
      const actorContext: RequestActorContext = {
        traceId: action.actionLogId,
        actorType: 'ai_employee',
        actorId: command.actorEmployeeId,
        source: 'coreengine.work_gate',
        tenantId: command.tenantId,
      }
      const updated = await tasks.updateWithinTransaction(
        trx,
        command.workRef.slice('task:'.length),
        {
          status: nextTaskStatus,
          expectedUpdatedAt: snapshot.workUpdatedAt,
        },
        actorContext,
        command.tenantId
      )
      taskUpdate = { ...updated, actorContext, sourceRunId: command.runId }
    }

    await trx
      .insertInto('action_log')
      .values({
        id: action.actionLogId,
        tenant_id: command.tenantId,
        hat_id: snapshot.activeHatId,
        agent_id: command.actorEmployeeId,
        agent_loop_version: 'canonical',
        trace_id: action.actionLogId,
        source: 'agent',
        actor_type: 'agent',
        actor_id: command.actorEmployeeId,
        injection_hash: null,
        tool_schema_hash: null,
        idempotency_key: action.idempotencyKey,
        intent_json: { intent: intent.type, command },
        plan_json: { action: action.type, policy_evidence: action.policyEvidence },
        result_json: { work_gate_authority: { action } },
        status: 'success',
        approval_state: 'none',
        approved_by: null,
        approved_at: null,
        approval_comment: null,
        error: null,
      } as any)
      .execute()

    await persistWorkGateWakeCausesInTransaction({
      trx,
      route: workGateWakeRoute,
      intent,
      action,
      snapshot,
    })

    return taskUpdate
  }
}

export const coreEngineWorkGatePersistencePort = new CoreEngineWorkGatePersistencePort()
