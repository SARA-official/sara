import { agentSessionScope, lockDelegationResultParentSession, updateDelegationResultParentSession } from '../../db/repositories/agentSession'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'

import type { Kysely, Transaction } from 'kysely'
import { z } from 'zod'

import type { Database } from '../../config/database'
import { validateResearchChildExpectedOutput } from '../../ai-employees/canonical/subprocess/childTerminalization'
import {
  retainPendingSessionWakeCauseInStatePatch,
  SESSION_WAKE_CAUSE_PAYLOAD_KEY,
  withSessionWakeCause,
} from '../../ai-employees/canonical/runtime/SessionWakeInbox'
import { OperationError } from '../../utils/errors'

const DELEGATED_TASK_RESULT_EVENT_TYPE = 'employee_delegation.task_result_available'
const DELEGATED_TASK_RESULT_SCHEMA = 'sara.employee-delegation-task-result.v1'
const DELEGATED_TASK_RESULT_SOURCE = 'task_result.final'

/** P11 result delivery is wired to every canonical Task-result finalization path and integration-tested. */
export const DELEGATED_TASK_RESULT_DELIVERY_READY = true

type DelegationRecord = {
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
  expected_output_schema_json: Record<string, unknown>
  origin_session_id: string
}

type DelegationDatabase = Database & { agent_work_delegation: DelegationRecord }
type Db = Kysely<Database> | Transaction<Database>

const taskResultPayloadSchema = z
  .object({
    id: z.string().uuid(),
    task_id: z.string().uuid(),
    subtask_id: z.string().uuid().nullable(),
    tenant_id: z.string().uuid(),
    result_type: z.string(),
    title: z.string(),
    content: z.string().nullable(),
    content_json: z.unknown(),
    metadata_json: z.unknown(),
    status: z.literal('final'),
    created_by_user_profile_id: z.string().uuid().nullable(),
    created_by_agent_id: z.string().uuid().nullable(),
    agent_session_id: z.string().uuid().nullable(),
    agent_session_run_id: z.string().uuid().nullable(),
    agent_session_step_id: z.string().uuid().nullable(),
    created_at: z.string().datetime(),
    updated_at: z.string().datetime(),
    deleted_at: z.null(),
  })
  .strict()

const delegatedTaskResultEventPayloadSchema = z
  .object({
    schema: z.literal(DELEGATED_TASK_RESULT_SCHEMA),
    source_label: z.literal(DELEGATED_TASK_RESULT_SOURCE),
    tenant_id: z.string().uuid(),
    delegation_id: z.string().uuid(),
    task_version: z.string().optional(),
    parent_task_id: z.string().uuid(),
    parent_session_id: z.string().uuid(),
    delegated_task_id: z.string().uuid(),
    requester_employee_id: z.string().uuid(),
    response_owner_employee_id: z.string().uuid(),
    reviewer_employee_id: z.string().uuid().nullable(),
    task_result: taskResultPayloadSchema,
  })
  .strict()

export type DeliverFinalDelegatedTaskResultOutcome =
  | 'not_delegated'
  | 'delivered'
  | 'already_delivered'

export class DelegatedTaskResultSchemaError extends OperationError {
  constructor(readonly issueRefs: readonly string[]) {
    super(
      'Delegated Task result content_json must be present and satisfy the delegation expected_output_schema_json.',
      'SCHEMA_VALIDATION_FAILED',
      400
    )
    this.name = 'DelegatedTaskResultSchemaError'
  }
}

/**
 * Appends the exact finalized Task result to its delegator's canonical parent-session wake inbox.
 * Call only from the same transaction that makes a result final; the pending cause and session
 * wake schedule then commit or roll back with the result transition.
 */
export async function deliverFinalDelegatedTaskResultInTransaction(input: {
  db: Db
  tenantId: string
  taskId: string
  resultId: string
  now?: Date
}): Promise<DeliverFinalDelegatedTaskResultOutcome> {
  const now = input.now ?? new Date()
  if (!Number.isFinite(now.getTime()))
    throw new Error('Invalid delegated Task result delivery time.')

  const result = await input.db
    .selectFrom('task_result')
    .selectAll()
    .where('tenant_id', '=', input.tenantId)
    .where('task_id', '=', input.taskId)
    .where('id', '=', input.resultId)
    .where('deleted_at', 'is', null)
    .executeTakeFirst()

  if (!result || result.status !== 'final' || result.deleted_at !== null) {
    throw new Error('Delegated Task result delivery requires the exact live final result row.')
  }

  const delegationDb = input.db as unknown as
    | Kysely<DelegationDatabase>
    | Transaction<DelegationDatabase>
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
      'expected_output_schema_json',
      'origin_session_id',
    ])
    .where('tenant_id', '=', input.tenantId)
    .where('delegated_work_type', '=', 'task')
    .where('delegated_work_id', '=', input.taskId)
    .execute()

  if (delegations.length === 0) return 'not_delegated'
  if (delegations.length !== 1) {
    throw new Error('Delegated Task result has an ambiguous delegation authority row.')
  }

  const delegation = delegations[0]!
  const delegatedTask = await input.db
    .selectFrom('task')
    .select(['id', 'assigned_agent_id'])
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', input.taskId)
    .executeTakeFirst()
  const parentTask = await input.db
    .selectFrom('task')
    .select(['id', 'assigned_agent_id'])
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', delegation.parent_work_id)
    .executeTakeFirst()

  if (
    delegation.parent_work_type !== 'task' ||
    delegation.delegated_work_type !== 'task' ||
    delegation.tenant_id !== input.tenantId ||
    delegation.delegated_work_id !== input.taskId ||
    delegation.requester_employee_id !== delegation.response_owner_employee_id ||
    !delegatedTask ||
    delegatedTask.assigned_agent_id !== delegation.responsible_employee_id ||
    result.created_by_agent_id !== delegation.responsible_employee_id ||
    !parentTask ||
    parentTask.assigned_agent_id !== delegation.requester_employee_id
  ) {
    throw new Error(
      'Delegated Task result authority does not match its tenant and employee bindings.'
    )
  }

  if (result.content_json === null || result.content_json === undefined) {
    throw new DelegatedTaskResultSchemaError(['content_json:required'])
  }

  const outputValidation = validateResearchChildExpectedOutput({
    expectedOutputSchema: delegation.expected_output_schema_json,
    output: result.content_json,
  })
  if (outputValidation.issueRefs.includes('expected_output_schema_unavailable')) {
    throw new Error('Delegated Task expected_output_schema_json is invalid or unsupported.')
  }
  if (!outputValidation.valid) {
    throw new DelegatedTaskResultSchemaError(outputValidation.issueRefs)
  }

  const parentSession = await lockDelegationResultParentSession(agentSessionScope(input.tenantId, input.db), { sessionId: delegation.origin_session_id })

  if (
    !parentSession ||
    parentSession.agent_id !== delegation.response_owner_employee_id ||
    parentSession.source_entity_type !== 'task' ||
    parentSession.source_entity_id !== delegation.parent_work_id
  ) {
    throw new Error(
      'Delegated Task result has no canonical parent session owned by its response owner.'
    )
  }

  const taskResult = taskResultPayloadSchema.parse({
    id: result.id,
    task_id: result.task_id,
    subtask_id: result.subtask_id,
    tenant_id: result.tenant_id,
    result_type: result.result_type,
    title: result.title,
    content: result.content,
    content_json: result.content_json,
    metadata_json: result.metadata_json,
    status: result.status,
    created_by_user_profile_id: result.created_by_user_profile_id,
    created_by_agent_id: result.created_by_agent_id,
    agent_session_id: result.agent_session_id,
    agent_session_run_id: result.agent_session_run_id,
    agent_session_step_id: result.agent_session_step_id,
    created_at: result.created_at.toISOString(),
    updated_at: result.updated_at.toISOString(),
    deleted_at: result.deleted_at,
  })
  // The result writer pins the version actually used. Do not recalculate it
  // from a newer task when replaying a final result.
  const receipt = (result.metadata_json as Record<string, unknown> | null)?.delegation_handover as
    Partial<import('./handover').DelegationReceipt> | undefined
  const eventPayload = delegatedTaskResultEventPayloadSchema.parse({
    schema: DELEGATED_TASK_RESULT_SCHEMA,
    source_label: DELEGATED_TASK_RESULT_SOURCE,
    tenant_id: input.tenantId,
    delegation_id: delegation.id,
    ...(receipt?.delegation_id === delegation.id && receipt.delegated_task_id === input.taskId &&
      typeof receipt.task_version === 'string' && /^[0-9a-f]{64}$/.test(receipt.task_version)
      ? { task_version: receipt.task_version } : {}),
    parent_task_id: delegation.parent_work_id,
    parent_session_id: parentSession.id,
    delegated_task_id: input.taskId,
    requester_employee_id: delegation.requester_employee_id,
    response_owner_employee_id: delegation.response_owner_employee_id,
    reviewer_employee_id: delegation.reviewer_employee_id,
    task_result: taskResult,
  })

  const dedupeKey = `employee-delegation.task-result:${delegation.id}:${result.id}`
  const existing = await input.db
    .selectFrom('agent_session_pending_event')
    .select(['id', 'session_id', 'event_type', 'event_payload'])
    .where('tenant_id', '=', input.tenantId)
    .where('dedupe_key', '=', dedupeKey)
    .limit(1)
    .executeTakeFirst()

  if (existing) {
    const existingPayload = asPayloadRecord(existing.event_payload)
    const { [SESSION_WAKE_CAUSE_PAYLOAD_KEY]: marker, ...existingDomainPayload } = existingPayload
    if (
      existing.session_id !== parentSession.id ||
      existing.event_type !== DELEGATED_TASK_RESULT_EVENT_TYPE ||
      !isValidWakeMarker(marker, {
        causeId: existing.id,
        tenantId: input.tenantId,
        sessionId: parentSession.id,
      }) ||
      !isDeepStrictEqual(
        delegatedTaskResultEventPayloadSchema.parse(existingDomainPayload),
        eventPayload
      )
    ) {
      throw new Error('Existing delegated Task result wake cause conflicts with its source result.')
    }
    return 'already_delivered'
  }

  const causeId = randomUUID()
  await input.db
    .insertInto('agent_session_pending_event')
    .values({
      id: causeId,
      tenant_id: input.tenantId,
      session_id: parentSession.id,
      event_type: DELEGATED_TASK_RESULT_EVENT_TYPE,
      dedupe_key: dedupeKey,
      merge_key: DELEGATED_TASK_RESULT_EVENT_TYPE,
      event_payload: withSessionWakeCause(eventPayload, {
        causeId,
        tenantId: input.tenantId,
        sessionId: parentSession.id,
        sourceRunId: taskResult.agent_session_run_id,
        reason: 'employee_delegation.task_result.final',
        availableAt: now,
      }),
      created_at: now,
      processed_at: null,
    })
    .execute()

  const sessionPatch = retainPendingSessionWakeCauseInStatePatch(
    {
      lock_status: parentSession.active_run_id ? parentSession.lock_status : 'idle',
      updated_at: now,
    },
    {
      targetStatus: parentSession.status,
      currentNextRecheckAt: parentSession.next_recheck_at,
      requestedNextRecheckAt: null,
      pendingWakeAt: now,
    }
  )
  await updateDelegationResultParentSession(agentSessionScope(input.tenantId, input.db), { sessionId: parentSession.id, patch: sessionPatch })

  return 'delivered'
}

function asPayloadRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Existing delegated Task result wake cause payload is malformed.')
  }
  return value as Record<string, unknown>
}

function isValidWakeMarker(
  value: unknown,
  expected: { causeId: string; tenantId: string; sessionId: string }
): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const marker = value as Record<string, unknown>
  return (
    marker.schema === 'sara.session-wake-cause.v1' &&
    marker.cause_id === expected.causeId &&
    marker.tenant_id === expected.tenantId &&
    marker.session_id === expected.sessionId
  )
}
