import { agentSessionScope, getDelegationReportRun, getDelegationReportSession, getDelegationReportStep, listDelegationCurrentSubprocessBindingsPage } from '../../db/repositories/agentSession'
import { sql, type Kysely, type Transaction } from 'kysely'
import { z } from 'zod'

import { contentHash } from '../../ai-employees/canonical/tools/executor/agentContentProof'
import { validationError } from '../../ai-employees/canonical/tools/executor/errors'
import {
  subprocessReviewedResultIdentity,
  subprocessTerminalResultCandidateSchema,
} from '../../ai-employees/canonical/subprocess/result'
import {
  SUBPROCESS_RESULT_CONTEXT_BLOCK_TYPE,
  SUBPROCESS_RESULT_PENDING_INPUT_SCHEMA,
} from '../../ai-employees/canonical/subprocess/resultPendingInput'

import type { Database } from '../../config/database'
import { evaluateResponseOwnerGate, type WorkGateRef } from '../work-gates'

type DelegationReportingRecord = {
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
  origin_session_id: string
}

type DelegationReportingDatabase = Database & {
  agent_work_delegation: DelegationReportingRecord
}
type Db = Kysely<Database> | Transaction<Database>

export type DelegatedRootTaskReportAuthorization = 'not_delegated' | 'allowed'

export interface DelegatedRootChildResultBinding {
  delegation_id: string
  child_task_id: string
  result_id: string
  content_hash: string
}

export interface DelegatedRootSubprocessResultBinding {
  dispatch_id: string
  result_id: string
  content_hash: string
}

export interface DelegatedRootResultRuntime {
  sessionId: string
  runId: string
  stepId: string
  toolCallId: string
  expectedSessionVersion: number
  runLeaseOwner: string
  runLeaseGeneration: number
}

const uuidSchema = z.string().uuid()
const childResultBindingSchema = z
  .object({
    delegation_id: uuidSchema,
    child_task_id: uuidSchema,
    result_id: uuidSchema,
    content_hash: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict()

const subprocessResultBindingSchema = z
  .object({
    dispatch_id: uuidSchema,
    result_id: uuidSchema,
    content_hash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  })
  .strict()

export const delegatedRootResultBindingMetadataSchema = z
  .object({
    schema: z.literal('sara.delegated-root-result-bindings.v2'),
    tenant_id: uuidSchema,
    parent_task_id: uuidSchema,
    parent_session_id: uuidSchema,
    parent_run_id: uuidSchema,
    parent_step_id: uuidSchema,
    parent_tool_call_id: z.string().min(1),
    actor_employee_id: uuidSchema,
    expected_session_version: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    run_lease_owner: z.string().min(1),
    run_lease_generation: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    child_results: z.array(childResultBindingSchema),
    subprocess_results: z.array(subprocessResultBindingSchema),
  })
  .strict()

export type DelegatedRootResultBindingMetadata = z.infer<
  typeof delegatedRootResultBindingMetadataSchema
>

export function parseDelegatedRootResultBindingMetadata(
  value: unknown
): DelegatedRootResultBindingMetadata {
  return delegatedRootResultBindingMetadataSchema.parse(value)
}

const subprocessResultContextMetadataSchema = z
  .object({
    schema: z.literal(SUBPROCESS_RESULT_PENDING_INPUT_SCHEMA),
    pending_event_id: uuidSchema,
    subprocess_ref: z.object({ ref_kind: z.literal('subprocess'), ref_id: uuidSchema }).strict(),
    result_ref: z.object({ ref_kind: z.literal('subprocess_result'), ref_id: uuidSchema }).strict(),
    terminal_status: z.string(),
  })
  .strict()

const delegatedResultDeliverySchema = z
  .object({
    schema: z.literal('sara.employee-delegation-task-result.v1'),
    source_label: z.literal('task_result.final'),
    tenant_id: uuidSchema,
    delegation_id: uuidSchema,
    parent_task_id: uuidSchema,
    parent_session_id: uuidSchema,
    delegated_task_id: uuidSchema,
    requester_employee_id: uuidSchema,
    response_owner_employee_id: uuidSchema,
    reviewer_employee_id: uuidSchema.nullable(),
    task_result: z
      .object({
        id: uuidSchema,
        task_id: uuidSchema,
        tenant_id: uuidSchema,
        title: z.string(),
        content: z.string().nullable(),
        content_json: z.unknown(),
        status: z.literal('final'),
        deleted_at: z.null(),
      })
      .passthrough(),
  })
  .passthrough()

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

export const DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY = 'sara_delegated_child_result_bindings'

/**
 * P16 is ready only while task_result_create/update/finalize call this guard in their write
 * transaction and an integration test proves only the persisted response owner can finalize a
 * delegated root. This attestation does not activate delegation by itself; the other composition
 * prerequisites remain independently fail-closed.
 */
export const DELEGATED_ROOT_REPORTING_READY = true

/**
 * Authorizes final output on an existing Task that owns delegated child Tasks.
 *
 * Call from the same transaction as the task_result write. The canonical admission snapshot takes
 * the same parent Task FOR UPDATE lock before creating a child Task and its delegation record, so
 * this check cannot miss an in-flight child admission. In the canonical admission path,
 * loadTaskChainInTransaction locks that Task before persistDelegation writes the polymorphic UUID
 * parent_work_id (which has no Task FK). Delegation records are immutable and read without
 * FOR UPDATE because the app role has no UPDATE grant on that table. Ordinary Tasks without
 * delegated children are unchanged.
 */
export async function authorizeDelegatedRootTaskReportInTransaction(input: {
  db: Db
  tenantId: string
  taskId: string
  actorEmployeeId: string
  subprocessId: string | null
}): Promise<DelegatedRootTaskReportAuthorization> {
  const task = await input.db
    .selectFrom('task')
    .select(['id', 'assigned_agent_id'])
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.taskId)
    .where('deleted_at', 'is', null)
    .forUpdate()
    .executeTakeFirst()

  if (!task) throw new Error('DELEGATED_ROOT_REPORT_TASK_NOT_FOUND')

  const delegationDb = input.db as unknown as
    | Kysely<DelegationReportingDatabase>
    | Transaction<DelegationReportingDatabase>
  const delegations = await delegationDb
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
      'origin_session_id',
    ])
    .where('tenant_id', '=', input.tenantId)
    .where('parent_work_type', '=', 'task')
    .where('parent_work_id', '=', input.taskId)
    .execute()

  if (delegations.length === 0) return 'not_delegated'
  assertDelegatedRootReportAuthority({
    task,
    delegations,
    tenantId: input.tenantId,
    taskId: input.taskId,
    actorEmployeeId: input.actorEmployeeId,
    subprocessId: input.subprocessId,
  })
  return 'allowed'
}

/**
 * Locks and verifies the exact outgoing Task-delegation graph before a delegated root TaskResult
 * becomes final. The caller must persist the returned envelope in that same TaskResult row; the
 * client-provided binding fields are assertions only and are never accepted without matching the
 * current tenant-scoped Tasks, latest final results, delivery receipts, required Review, and exact
 * delivered subprocess results present in the parent session's canonical context blocks.
 *
 * Task rows are locked in stable UUID order. Membership is read on both sides of that lock: the
 * existing delegation admission owner serializes against the root Task, so a changed outgoing set
 * is an OCC refusal, not a partial binding. Child result rows follow Task locks in stable ID order.
 */
export async function authorizeAndBindDelegatedRootTaskResultInTransaction(input: {
  db: Db
  tenantId: string
  taskId: string
  actorEmployeeId: string
  subprocessId: string | null
  runtime: DelegatedRootResultRuntime | null | undefined
  childResultBindings: readonly DelegatedRootChildResultBinding[] | undefined
  subprocessResultBindings: readonly DelegatedRootSubprocessResultBinding[] | undefined
}): Promise<DelegatedRootResultBindingMetadata | null> {
  const delegationDb = input.db as unknown as
    | Kysely<DelegationReportingDatabase>
    | Transaction<DelegationReportingDatabase>
  const loadOutgoing = async () =>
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
        'origin_session_id',
      ])
      .where('tenant_id', '=', input.tenantId)
      .where('parent_work_type', '=', 'task')
      .where('parent_work_id', '=', input.taskId)
      .orderBy('delegated_work_id', 'asc')
      .orderBy('id', 'asc')
      .execute()

  const initiallyObserved = await loadOutgoing()
  const initialChildIds = initiallyObserved.map((row) => row.delegated_work_id)
  const taskIds = [...new Set([input.taskId, ...initialChildIds])].sort()
  const taskRows = await input.db
    .selectFrom('task')
    .select(['id', 'tenant_id', 'assigned_agent_id', 'parent_task_id', 'status'])
    .where('tenant_id', '=', input.tenantId)
    .where('id', 'in', taskIds)
    .where('deleted_at', 'is', null)
    .orderBy('id', 'asc')
    .forUpdate()
    .execute()
  if (taskRows.length !== taskIds.length) {
    throw new Error('DELEGATED_ROOT_RESULT_TASK_GRAPH_UNAVAILABLE')
  }

  const delegations = await loadOutgoing()
  if (!sameDelegationMembership(initiallyObserved, delegations)) {
    throw new Error('DELEGATED_ROOT_RESULT_TASK_GRAPH_CHANGED')
  }
  const taskById = new Map(taskRows.map((row) => [row.id, row]))
  const parentTask = taskById.get(input.taskId)
  if (!parentTask) throw new Error('DELEGATED_ROOT_RESULT_TASK_GRAPH_UNAVAILABLE')
  if (delegations.length === 0) {
    if ((input.childResultBindings?.length ?? 0) > 0) {
      throw new Error('DELEGATED_ROOT_RESULT_BINDINGS_NOT_APPLICABLE')
    }

    if (!input.runtime) {
      const incomingDelegation = await delegationDb
        .selectFrom('agent_work_delegation')
        .select('id')
        .where('tenant_id', '=', input.tenantId)
        .where('delegated_work_type', '=', 'task')
        .where('delegated_work_id', '=', input.taskId)
        .executeTakeFirst()
      if (incomingDelegation || (input.subprocessResultBindings?.length ?? 0) > 0) {
        throw new Error('DELEGATED_ROOT_RESULT_RUNTIME_REQUIRED')
      }
      return null
    }

    const runtime = assertParentRuntime(input.runtime)
    const subprocessResults = await loadCurrentSubprocessResultBindings({
      db: input.db,
      tenantId: input.tenantId,
      actorEmployeeId: input.actorEmployeeId,
      parentSessionId: runtime.sessionId,
    })
    if (subprocessResults.length === 0) {
      if (input.subprocessResultBindings !== undefined) {
        assertExactSubprocessResultBindings(input.subprocessResultBindings, subprocessResults)
      }
      return null
    }

    await assertNoRootTaskResultBlockers({
      db: input.db,
      tenantId: input.tenantId,
      taskId: input.taskId,
      actorEmployeeId: input.actorEmployeeId,
      runtime,
    })
    assertExactSubprocessResultBindings(input.subprocessResultBindings, subprocessResults)

    return {
      schema: 'sara.delegated-root-result-bindings.v2',
      tenant_id: input.tenantId,
      parent_task_id: input.taskId,
      parent_session_id: runtime.sessionId,
      parent_run_id: runtime.runId,
      parent_step_id: runtime.stepId,
      parent_tool_call_id: runtime.toolCallId,
      actor_employee_id: input.actorEmployeeId,
      expected_session_version: runtime.expectedSessionVersion,
      run_lease_owner: runtime.runLeaseOwner,
      run_lease_generation: runtime.runLeaseGeneration,
      child_results: [],
      subprocess_results: subprocessResults,
    }
  }

  assertDelegatedRootReportAuthority({
    task: parentTask,
    delegations,
    tenantId: input.tenantId,
    taskId: input.taskId,
    actorEmployeeId: input.actorEmployeeId,
    subprocessId: input.subprocessId,
  })

  const childTaskIds = new Set<string>()
  for (const delegation of delegations) {
    const childTask = taskById.get(delegation.delegated_work_id)
    if (
      delegation.tenant_id !== input.tenantId ||
      delegation.parent_work_type !== 'task' ||
      delegation.parent_work_id !== input.taskId ||
      delegation.delegated_work_type !== 'task' ||
      delegation.delegated_work_id === input.taskId ||
      childTaskIds.has(delegation.delegated_work_id) ||
      !childTask ||
      childTask.parent_task_id !== input.taskId ||
      childTask.assigned_agent_id !== delegation.responsible_employee_id
    ) {
      throw new Error('DELEGATED_ROOT_RESULT_TASK_GRAPH_INVALID')
    }
    childTaskIds.add(delegation.delegated_work_id)
  }

  const runtime = assertParentRuntime(input.runtime)
  if (delegations.some((row) => row.origin_session_id !== runtime.sessionId)) {
    throw new Error('DELEGATED_ROOT_RESULT_PARENT_SESSION_INVALID')
  }
  await assertNoRootTaskResultBlockers({
    db: input.db,
    tenantId: input.tenantId,
    taskId: input.taskId,
    actorEmployeeId: input.actorEmployeeId,
    runtime,
  })
  const subprocessResults = await loadCurrentSubprocessResultBindings({
    db: input.db,
    tenantId: input.tenantId,
    actorEmployeeId: input.actorEmployeeId,
    parentSessionId: runtime.sessionId,
  })
  assertExactSubprocessResultBindings(input.subprocessResultBindings, subprocessResults)

  const taskResultRows = await input.db
    .selectFrom('task_result')
    .selectAll()
    .select(sql<string>`created_at::text`.as('created_at_exact'))
    .where('tenant_id', '=', input.tenantId)
    .where('task_id', 'in', [...childTaskIds])
    .where('deleted_at', 'is', null)
    .orderBy('id', 'asc')
    .forUpdate()
    .execute()
  const latestByTask = latestResultByTask(taskResultRows)
  const validated: DelegatedRootChildResultBinding[] = []
  for (const delegation of delegations) {
    const childTask = taskById.get(delegation.delegated_work_id)
    const result = latestByTask.get(delegation.delegated_work_id)
    if (!childTask || childTask.status !== 'done' || !result || result.status !== 'final') {
      throw new Error('DELEGATED_ROOT_RESULT_CHILD_NOT_READY')
    }
    const currentHash = contentHash('task_result', result as Record<string, unknown>)
    if (
      !(await isDelegatedTaskResultDelivered(input.db, {
        tenantId: input.tenantId,
        parentTaskId: input.taskId,
        delegation,
        result,
      }))
    ) {
      throw new Error('DELEGATED_ROOT_RESULT_CHILD_UNDELIVERED')
    }

    if (delegation.reviewer_employee_id !== null) {
      const { loadCoreEngineWorkGateReviewProjection } =
        await import('../../coreengine/workGatesPersistencePorts')
      const review = await loadCoreEngineWorkGateReviewProjection(input.db as Kysely<Database>, {
        tenantId: input.tenantId,
        taskId: delegation.delegated_work_id,
      })
      const resultRef = `result:${result.id}` as WorkGateRef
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
        reviewedHash?.contentHash !== currentHash
      ) {
        throw new Error('DELEGATED_ROOT_RESULT_CHILD_REVIEW_REQUIRED')
      }
    }

    validated.push({
      delegation_id: delegation.id,
      child_task_id: delegation.delegated_work_id,
      result_id: result.id,
      content_hash: currentHash,
    })
  }

  const currentBindings = validated.sort((left, right) =>
    left.delegation_id < right.delegation_id ? -1 : left.delegation_id > right.delegation_id ? 1 : 0
  )
  const parsedBindings = z.array(childResultBindingSchema).safeParse(input.childResultBindings)
  const submitted = parsedBindings.success ? parsedBindings.data : []
  const bindingsMatch =
    parsedBindings.success &&
    submitted.length === currentBindings.length &&
    new Set(submitted.map((binding) => binding.delegation_id)).size === submitted.length &&
    new Set(submitted.map((binding) => binding.child_task_id)).size === submitted.length &&
    new Set(submitted.map((binding) => binding.result_id)).size === submitted.length &&
    currentBindings.every((current) =>
      submitted.some(
        (candidate) =>
          candidate.delegation_id === current.delegation_id &&
          candidate.child_task_id === current.child_task_id &&
          candidate.result_id === current.result_id &&
          candidate.content_hash === current.content_hash
      )
    )
  if (!bindingsMatch) {
    throw new Error(
      validationError(
        'Refresh the current delegated Task results and retry with exactly the authorized bindings.',
        {
          delegated_root_binding_error: 'missing_or_stale_child_result_bindings',
          current_child_result_bindings: currentBindings,
        }
      )
    )
  }

  return {
    schema: 'sara.delegated-root-result-bindings.v2',
    tenant_id: input.tenantId,
    parent_task_id: input.taskId,
    parent_session_id: runtime.sessionId,
    parent_run_id: runtime.runId,
    parent_step_id: runtime.stepId,
    parent_tool_call_id: runtime.toolCallId,
    actor_employee_id: input.actorEmployeeId,
    expected_session_version: runtime.expectedSessionVersion,
    run_lease_owner: runtime.runLeaseOwner,
    run_lease_generation: runtime.runLeaseGeneration,
    child_results: currentBindings,
    subprocess_results: subprocessResults,
  }
}

function assertExactSubprocessResultBindings(
  submittedBindings: readonly DelegatedRootSubprocessResultBinding[] | undefined,
  currentBindings: readonly DelegatedRootSubprocessResultBinding[]
): void {
  const submitted = z.array(subprocessResultBindingSchema).safeParse(submittedBindings ?? [])
  const bindingsMatch =
    submitted.success &&
    submitted.data.length === currentBindings.length &&
    new Set(submitted.data.map((binding) => binding.dispatch_id)).size === submitted.data.length &&
    new Set(submitted.data.map((binding) => binding.result_id)).size === submitted.data.length &&
    currentBindings.every((current) =>
      submitted.data.some(
        (candidate) =>
          candidate.dispatch_id === current.dispatch_id &&
          candidate.result_id === current.result_id &&
          candidate.content_hash === current.content_hash
      )
    )
  if (!bindingsMatch) {
    throw new Error(
      validationError(
        'Refresh the current subprocess result messages and retry with exactly the authorized dispatch, result, and review hash bindings.',
        {
          delegated_root_binding_error: 'missing_or_stale_subprocess_result_bindings',
          current_subprocess_result_bindings: currentBindings,
        }
      )
    )
  }
}

/**
 * Checks that a final Task status transition consumes the current server-bound result envelope.
 * The stored envelope's run/step/lease fields attest its original finalization, not this later
 * status-move step. The current runtime is independently revalidated by the binding guard; only
 * the exact child/subprocess binding sets and stable Task/session identity are compared here.
 */
export async function authorizeDelegatedRootTaskCompletionInTransaction(input: {
  db: Db
  tenantId: string
  taskId: string
  actorEmployeeId: string
  subprocessId: string | null
  runtime: DelegatedRootResultRuntime | null | undefined
}): Promise<DelegatedRootTaskReportAuthorization> {
  const before = await loadLatestTaskResultForCompletion(input.db, input.tenantId, input.taskId)
  const beforeEnvelope = parseTaskResultBindingEnvelope(before?.metadata_json)
  const usableBeforeEnvelope =
    beforeEnvelope?.tenant_id === input.tenantId && beforeEnvelope.parent_task_id === input.taskId
      ? beforeEnvelope
      : null

  const currentEnvelope = await authorizeAndBindDelegatedRootTaskResultInTransaction({
    db: input.db,
    tenantId: input.tenantId,
    taskId: input.taskId,
    actorEmployeeId: input.actorEmployeeId,
    subprocessId: input.subprocessId,
    runtime: input.runtime,
    childResultBindings: usableBeforeEnvelope?.child_results,
    subprocessResultBindings: usableBeforeEnvelope?.subprocess_results,
  })
  if (!currentEnvelope) return 'not_delegated'

  // The binding guard has acquired the Task graph and child-result locks first. Locking the
  // latest parent result now follows the same Task → child result → parent result order as the
  // existing finalizer. Canonical TaskResult writers also take the Task lock, so re-reading the
  // latest row here closes the pre-lock metadata read without comparing old finalizer step pins.
  const latest = await loadLatestTaskResultForCompletion(
    input.db,
    input.tenantId,
    input.taskId,
    true
  )
  const persistedEnvelope = parseTaskResultBindingEnvelope(latest?.metadata_json)
  if (!latest || latest.status !== 'final' || !persistedEnvelope) {
    throw staleDelegatedRootCompletionEnvelopeError(currentEnvelope)
  }
  if (
    persistedEnvelope.tenant_id !== input.tenantId ||
    persistedEnvelope.parent_task_id !== input.taskId ||
    persistedEnvelope.parent_session_id !== currentEnvelope.parent_session_id
  ) {
    throw new Error(
      validationError(
        'Finalize this Task result in its current canonical Task session before completing the Task.',
        {
          delegated_root_binding_error: 'final_result_parent_binding_mismatch',
          current_parent_session_id: currentEnvelope.parent_session_id,
          current_child_result_bindings: currentEnvelope.child_results,
          current_subprocess_result_bindings: currentEnvelope.subprocess_results,
        }
      )
    )
  }
  if (
    !sameChildResultBindingSet(persistedEnvelope.child_results, currentEnvelope.child_results) ||
    !sameSubprocessResultBindingSet(
      persistedEnvelope.subprocess_results,
      currentEnvelope.subprocess_results
    )
  ) {
    throw staleDelegatedRootCompletionEnvelopeError(currentEnvelope)
  }
  return 'allowed'
}

async function loadLatestTaskResultForCompletion(
  db: Db,
  tenantId: string,
  taskId: string,
  forUpdate = false
) {
  return db
    .selectFrom('task_result')
    .select(['id', 'status', 'metadata_json'])
    .where('tenant_id', '=', tenantId)
    .where('task_id', '=', taskId)
    .where('deleted_at', 'is', null)
    .orderBy('created_at', 'desc')
    .orderBy('id', 'desc')
    .limit(1)
    .$if(forUpdate, (query) => query.forUpdate())
    .executeTakeFirst()
}

function parseTaskResultBindingEnvelope(value: unknown): DelegatedRootResultBindingMetadata | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const rawEnvelope = (value as Record<string, unknown>)[
    DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY
  ]
  const parsed = delegatedRootResultBindingMetadataSchema.safeParse(rawEnvelope)
  return parsed.success ? parsed.data : null
}

function sameChildResultBindingSet(
  left: readonly DelegatedRootChildResultBinding[],
  right: readonly DelegatedRootChildResultBinding[]
): boolean {
  const byDelegationId = (
    a: DelegatedRootChildResultBinding,
    b: DelegatedRootChildResultBinding
  ) => (a.delegation_id < b.delegation_id ? -1 : a.delegation_id > b.delegation_id ? 1 : 0)
  if (left.length !== right.length) return false
  const sortedLeft = [...left].sort(byDelegationId)
  const sortedRight = [...right].sort(byDelegationId)
  return sortedLeft.every((binding, index) => {
    const current = sortedRight[index]
    return (
      current !== undefined &&
      binding.delegation_id === current.delegation_id &&
      binding.child_task_id === current.child_task_id &&
      binding.result_id === current.result_id &&
      binding.content_hash === current.content_hash
    )
  })
}

function sameSubprocessResultBindingSet(
  left: readonly DelegatedRootSubprocessResultBinding[],
  right: readonly DelegatedRootSubprocessResultBinding[]
): boolean {
  const byDispatchId = (
    a: DelegatedRootSubprocessResultBinding,
    b: DelegatedRootSubprocessResultBinding
  ) => (a.dispatch_id < b.dispatch_id ? -1 : a.dispatch_id > b.dispatch_id ? 1 : 0)
  if (left.length !== right.length) return false
  const sortedLeft = [...left].sort(byDispatchId)
  const sortedRight = [...right].sort(byDispatchId)
  return sortedLeft.every((binding, index) => {
    const current = sortedRight[index]
    return (
      current !== undefined &&
      binding.dispatch_id === current.dispatch_id &&
      binding.result_id === current.result_id &&
      binding.content_hash === current.content_hash
    )
  })
}

function staleDelegatedRootCompletionEnvelopeError(
  currentEnvelope: DelegatedRootResultBindingMetadata
): Error {
  return new Error(
    validationError(
      'Finalize the latest Task result with exactly the current child and subprocess result bindings before completing the Task.',
      {
        delegated_root_binding_error: 'final_result_binding_metadata_missing_or_stale',
        current_parent_session_id: currentEnvelope.parent_session_id,
        current_child_result_bindings: currentEnvelope.child_results,
        current_subprocess_result_bindings: currentEnvelope.subprocess_results,
      }
    )
  )
}

async function loadCurrentSubprocessResultBindings(input: {
  db: Db
  tenantId: string
  actorEmployeeId: string
  parentSessionId: string
}): Promise<DelegatedRootSubprocessResultBinding[]> {
  const rows = await (async () => {
    const rows: Awaited<ReturnType<typeof listDelegationCurrentSubprocessBindingsPage>>['rows'] = []
    let after: string | null = null
    do {
      const page = await listDelegationCurrentSubprocessBindingsPage(agentSessionScope(input.tenantId, input.db), { sessionId: input.parentSessionId }, { after })
      rows.push(...page.rows)
      after = page.next
    } while (after)
    return rows
  })()

  const bindings: DelegatedRootSubprocessResultBinding[] = []
  for (const row of rows) {
    if (
      row.dispatch_tenant_id !== input.tenantId ||
      row.parent_session_id !== input.parentSessionId ||
      row.owner_employee_id !== input.actorEmployeeId ||
      !row.source_step_id ||
      row.source_tool_call_id !== row.parent_tool_call_id
    ) {
      throw new Error('DELEGATED_ROOT_RESULT_SUBPROCESS_BINDING_INVALID')
    }
    if (
      !row.result_id ||
      row.result_tenant_id !== input.tenantId ||
      row.subprocess_id !== row.dispatch_id ||
      row.outbox_state !== 'delivered' ||
      row.delivered_at === null
    ) {
      throw new Error('DELEGATED_ROOT_RESULT_SUBPROCESS_NOT_READY')
    }

    const candidate = subprocessTerminalResultCandidateSchema.safeParse({
      id: row.result_id,
      tenant_id: row.result_tenant_id,
      subprocess_id: row.subprocess_id,
      terminal_status: row.terminal_status,
      result_json: row.result_json,
      evidence_refs: row.evidence_refs_json,
      artifact_refs: row.artifact_refs_json,
      created_refs: row.created_refs_json,
      unresolved: row.unresolved_json,
      next_actions: row.next_actions_json,
    })
    if (
      !candidate.success ||
      row.schema_valid !== (candidate.data.terminal_status === 'completed')
    ) {
      throw new Error('DELEGATED_ROOT_RESULT_SUBPROCESS_INVALID')
    }

    const contextBlock = await input.db
      .selectFrom('agent_session_context_block')
      .select(['id', 'tenant_id', 'session_id', 'block_type', 'content', 'metadata'])
      .where('id', '=', candidate.data.id)
      .where('tenant_id', '=', input.tenantId)
      .where('session_id', '=', input.parentSessionId)
      .executeTakeFirst()
    const contextMetadata = subprocessResultContextMetadataSchema.safeParse(contextBlock?.metadata)
    if (
      !contextBlock ||
      contextBlock.block_type !== SUBPROCESS_RESULT_CONTEXT_BLOCK_TYPE ||
      !contextMetadata.success ||
      contextMetadata.data.subprocess_ref.ref_id !== row.dispatch_id ||
      contextMetadata.data.result_ref.ref_id !== candidate.data.id ||
      contextMetadata.data.terminal_status !== candidate.data.terminal_status ||
      contextBlock.content !==
        JSON.stringify({
          schema: SUBPROCESS_RESULT_PENDING_INPUT_SCHEMA,
          subprocess_ref: contextMetadata.data.subprocess_ref,
          result_ref: contextMetadata.data.result_ref,
          terminal_status: candidate.data.terminal_status,
        })
    ) {
      throw new Error('DELEGATED_ROOT_RESULT_SUBPROCESS_NOT_VISIBLE')
    }

    let contentHash: string
    try {
      contentHash = subprocessReviewedResultIdentity(
        candidate.data.result_json
      ).review_revision_hash
    } catch {
      throw new Error('DELEGATED_ROOT_RESULT_SUBPROCESS_HASH_UNAVAILABLE')
    }
    bindings.push({
      dispatch_id: row.dispatch_id,
      result_id: candidate.data.id,
      content_hash: contentHash,
    })
  }
  return bindings
}

function sameDelegationMembership(
  before: readonly DelegationReportingRecord[],
  after: readonly DelegationReportingRecord[]
): boolean {
  if (before.length !== after.length) return false
  const afterById = new Map(after.map((row) => [row.id, row]))
  return before.every((row) => {
    const current = afterById.get(row.id)
    return Boolean(
      current &&
      current.tenant_id === row.tenant_id &&
      current.parent_work_type === row.parent_work_type &&
      current.parent_work_id === row.parent_work_id &&
      current.delegated_work_type === row.delegated_work_type &&
      current.delegated_work_id === row.delegated_work_id &&
      current.requester_employee_id === row.requester_employee_id &&
      current.responsible_employee_id === row.responsible_employee_id &&
      current.response_owner_employee_id === row.response_owner_employee_id &&
      current.reviewer_employee_id === row.reviewer_employee_id &&
      current.origin_session_id === row.origin_session_id
    )
  })
}

function assertDelegatedRootReportAuthority(input: {
  task: { assigned_agent_id: string | null }
  delegations: readonly DelegationReportingRecord[]
  tenantId: string
  taskId: string
  actorEmployeeId: string
  subprocessId: string | null
}): void {
  const responseOwnerIds = new Set(
    input.delegations.map((delegation) => delegation.response_owner_employee_id)
  )
  if (
    input.delegations.some(
      (delegation) =>
        delegation.tenant_id !== input.tenantId ||
        delegation.parent_work_type !== 'task' ||
        delegation.parent_work_id !== input.taskId ||
        delegation.delegated_work_type !== 'task' ||
        delegation.delegated_work_id === input.taskId ||
        delegation.requester_employee_id !== delegation.response_owner_employee_id
    ) ||
    responseOwnerIds.size !== 1 ||
    !input.task.assigned_agent_id ||
    !responseOwnerIds.has(input.task.assigned_agent_id)
  ) {
    throw new Error('DELEGATED_ROOT_REPORT_AUTHORITY_INVALID')
  }
  const responseOwnerEmployeeId = responseOwnerIds.values().next().value as string | undefined
  if (!responseOwnerEmployeeId) throw new Error('DELEGATED_ROOT_REPORT_AUTHORITY_INVALID')

  const decision = evaluateResponseOwnerGate({
    workRef: `task:${input.taskId}` as WorkGateRef,
    actorEmployeeId: input.actorEmployeeId,
    responseOwnerEmployeeId,
    subprocessId: input.subprocessId,
  })
  if (decision.outcome === 'blocked') throw new Error(decision.code)
}

function assertParentRuntime(
  runtime: DelegatedRootResultRuntime | null | undefined
): DelegatedRootResultRuntime {
  if (
    !runtime ||
    !uuidSchema.safeParse(runtime.sessionId).success ||
    !uuidSchema.safeParse(runtime.runId).success ||
    !uuidSchema.safeParse(runtime.stepId).success ||
    typeof runtime.toolCallId !== 'string' ||
    runtime.toolCallId.length === 0 ||
    !Number.isSafeInteger(runtime.expectedSessionVersion) ||
    runtime.expectedSessionVersion < 0 ||
    typeof runtime.runLeaseOwner !== 'string' ||
    runtime.runLeaseOwner.length === 0 ||
    !Number.isSafeInteger(runtime.runLeaseGeneration) ||
    runtime.runLeaseGeneration < 1
  ) {
    throw new Error('DELEGATED_ROOT_RESULT_RUNTIME_REQUIRED')
  }

  return runtime
}

/**
 * Reads the current session/run/step fence and parent-session obligations without taking a
 * session lock. Final result delivery already locks its parent session after the Task lock;
 * introducing a reverse session lock here would add another session↔Task cycle. Runtime values
 * are server-owned, and these reads reject stale or cross-lineage bindings in this transaction.
 */
async function assertNoRootTaskResultBlockers(input: {
  db: Db
  tenantId: string
  taskId: string
  actorEmployeeId: string
  runtime: DelegatedRootResultRuntime
}): Promise<void> {
  const ownerSessionId = input.runtime.sessionId
  const session = await getDelegationReportSession(agentSessionScope(input.tenantId, input.db), { sessionId: input.runtime.sessionId })
  if (
    !session ||
    session.id !== ownerSessionId ||
    session.session_type !== 'task' ||
    session.agent_id !== input.actorEmployeeId ||
    session.source_entity_type !== 'task' ||
    session.source_entity_id !== input.taskId ||
    session.agent_loop_version !== 'canonical' ||
    Number(session.session_version) !== input.runtime.expectedSessionVersion ||
    session.active_run_id !== input.runtime.runId ||
    session.awaiting_input
  ) {
    throw new Error('DELEGATED_ROOT_RESULT_PARENT_SESSION_INVALID')
  }

  const run = await getDelegationReportRun(agentSessionScope(input.tenantId, input.db), { sessionId: input.runtime.sessionId, runId: input.runtime.runId })
  if (
    !run ||
    run.finished_at !== null ||
    run.agent_loop_version !== 'canonical' ||
    run.lease_current !== true ||
    run.lease_owner !== input.runtime.runLeaseOwner ||
    Number(run.lease_generation) !== input.runtime.runLeaseGeneration
  ) {
    throw new Error('DELEGATED_ROOT_RESULT_PARENT_LEASE_INVALID')
  }

  const step = await getDelegationReportStep(agentSessionScope(input.tenantId, input.db), { sessionId: input.runtime.sessionId, runId: input.runtime.runId, stepId: input.runtime.stepId })
  if (
    !step ||
    step.tool_call_id !== input.runtime.toolCallId ||
    step.status !== 'running' ||
    step.completed_at !== null
  ) {
    throw new Error('DELEGATED_ROOT_RESULT_PARENT_STEP_INVALID')
  }

  const actor = await input.db
    .selectFrom('agent')
    .select(['id', 'status'])
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.actorEmployeeId)
    .executeTakeFirst()
  if (!actor || actor.status !== 'active') {
    throw new Error('DELEGATED_ROOT_RESULT_ACTOR_INVALID')
  }

  const waits = await input.db
    .selectFrom('agent_session_wait')
    .select(['request_id', 'kind', 'status'])
    .where('tenant_id', '=', input.tenantId)
    .where('session_id', '=', input.runtime.sessionId)
    .orderBy('request_id', 'asc')
    .execute()
  for (const wait of waits) {
    if (!validWaitKinds.has(wait.kind)) {
      throw new Error('DELEGATED_ROOT_RESULT_WAIT_STATE_UNAVAILABLE')
    }
    if (wait.status !== 'resolved' && wait.status !== 'cancelled') {
      throw new Error('DELEGATED_ROOT_RESULT_UNRESOLVED_WAIT')
    }
  }

  const asks = await input.db
    .selectFrom('agent_session_ask')
    .select(['id', 'status'])
    .where('tenant_id', '=', input.tenantId)
    .where('session_id', '=', input.runtime.sessionId)
    .orderBy('id', 'asc')
    .execute()
  if (asks.some((ask) => ask.status !== 'resolved' && ask.status !== 'cancelled')) {
    throw new Error('DELEGATED_ROOT_RESULT_UNRESOLVED_INPUT')
  }

  const repairs = await (input.db as any)
    .selectFrom('agent_tool_mutation_repair')
    .select(['id', 'status'])
    .where('tenant_id', '=', input.tenantId)
    .where((eb: any) =>
      eb.or([eb('parent_task_id', '=', input.taskId), eb('target_task_id', '=', input.taskId)])
    )
    .orderBy('id', 'asc')
    .execute()
  if (
    repairs.some((repair: any) => repair.status !== 'succeeded' && repair.status !== 'reconciled')
  ) {
    throw new Error('DELEGATED_ROOT_RESULT_UNRESOLVED_REPAIR')
  }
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

async function isDelegatedTaskResultDelivered(
  db: Db,
  input: {
    tenantId: string
    parentTaskId: string
    delegation: DelegationReportingRecord
    result: Record<string, unknown> & { id: string; task_id: string; tenant_id: string }
  }
): Promise<boolean> {
  const dedupeKey = `employee-delegation.task-result:${input.delegation.id}:${input.result.id}`
  const event = await db
    .selectFrom('agent_session_pending_event')
    .select(['session_id', 'event_type', 'event_payload'])
    .where('tenant_id', '=', input.tenantId)
    .where('dedupe_key', '=', dedupeKey)
    .limit(1)
    .executeTakeFirst()
  const parsed = delegatedResultDeliverySchema.safeParse(event?.event_payload)
  if (!event || !parsed.success) return false
  const receipt = parsed.data
  return (
    event.session_id === input.delegation.origin_session_id &&
    event.event_type === 'employee_delegation.task_result_available' &&
    receipt.tenant_id === input.tenantId &&
    receipt.delegation_id === input.delegation.id &&
    receipt.parent_task_id === input.parentTaskId &&
    receipt.parent_session_id === input.delegation.origin_session_id &&
    receipt.delegated_task_id === input.delegation.delegated_work_id &&
    receipt.requester_employee_id === input.delegation.requester_employee_id &&
    receipt.response_owner_employee_id === input.delegation.response_owner_employee_id &&
    receipt.reviewer_employee_id === input.delegation.reviewer_employee_id &&
    receipt.task_result.id === input.result.id &&
    receipt.task_result.task_id === input.result.task_id &&
    receipt.task_result.tenant_id === input.result.tenant_id &&
    contentHash('task_result', receipt.task_result as Record<string, unknown>) ===
      contentHash('task_result', input.result)
  )
}
