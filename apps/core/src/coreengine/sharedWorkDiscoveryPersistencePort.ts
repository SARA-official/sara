import { agentSessionScope, getCurrentSharedWorkRuntimeFence, getSharedWorkOriginRun, getSharedWorkOriginSession, getSharedWorkOriginStep, lockEnsuredSharedWorkTaskSession, lockSharedWorkCanonicalTaskSession, lockSharedWorkOriginRun, lockSharedWorkOriginSession, lockSharedWorkOriginStep, lockSharedWorkWakeSession, sharedWorkRuntimeFencePredicate } from '../db/repositories/agentSession'
import { randomUUID } from 'node:crypto'

import { sql, type Kysely, type RawBuilder } from 'kysely'
import type { Transaction } from 'kysely'
import { getDatabase } from '../config/database'
import type { Database } from '../config/database'
import type { ActiveTeamMembershipInput, SharedWorkTaskSnapshot } from '../coordination/shared-work'
import { TASK_OPEN_STATUSES } from '../config/workspaceTaskReadLimits'
import { withSessionWakeCause } from '../ai-employees/canonical/runtime/SessionWakeInbox'
import { SHARED_WORK_CLAIM_ACTION, SHARED_WORK_RELEASE_ACTION } from '../coordination/shared-work'

import {
  CoreEngineSharedWorkAuthority,
  type CoreEngineSharedWorkAction,
  type CoreEngineSharedWorkClaimCommand,
  type CoreEngineSharedWorkClaimIntent,
  type CoreEngineSharedWorkDiscoverCommand,
  type CoreEngineSharedWorkDiscoveryPort,
  type CoreEngineSharedWorkDiscoverySnapshot,
  type CoreEngineSharedWorkOriginSnapshot,
  type CoreEngineSharedWorkReleaseCommand,
  type CoreEngineSharedWorkReleaseIntent,
  type CoreEngineSharedWorkSourceUnavailable,
  type CoreEngineSharedWorkTransaction,
  type CoreEngineSharedWorkTransactionPort,
  type PersistedCoreEngineSharedWorkAction,
} from './sharedWorkAuthority'

/**
 * Productive persistence for CoreEngine's bounded shared-work discovery and same-transaction
 * claim/release. Discovery remains a bounded read; mutation uses SERIALIZABLE plus the canonical
 * session -> run -> destination session -> Task lock order. Queue claims use exact assignment
 * OCC; delegated acceptance preserves assignment/version and checks the exact task/delegation
 * binding plus live runtime lease/step in the action-log insert. Both paths commit the journal and
 * reserved ref-only event/wake producers together.
 */

interface SharedWorkDelegationReadRow {
  id: string
  tenant_id: string
  delegated_work_type: string
  delegated_work_id: string
  responsible_employee_id: string
  reviewer_employee_id: string | null
}

type SharedWorkDiscoveryDatabase = Database & {
  agent_work_delegation: SharedWorkDelegationReadRow
}

type SharedWorkDatabaseHandle =
  | Kysely<SharedWorkDiscoveryDatabase>
  | Transaction<SharedWorkDiscoveryDatabase>

interface SharedWorkMutationTaskRow {
  readonly id: string
  readonly tenant_id: string
  readonly ai_assignment_mode: 'explicit' | 'team_queue'
  readonly ai_assignment_source: 'explicit' | 'delegated' | 'self_claim'
  readonly ai_routing_keys: string[]
  readonly assigned_agent_id: string | null
  readonly assignee_user_profile_id: string | null
  readonly status: string
  readonly control_state: string
  readonly paused_at: Date | null
  readonly stopped_at: Date | null
  readonly waiting_since: Date | null
  readonly blocked_reason: string | null
  readonly blocked_by_text: string | null
  readonly priority: string
  readonly due_date: Date | null
  readonly deleted_at: Date | null
  readonly updated_at_exact: string
  readonly assignment_version: string
  readonly reviewer_employee_id: string | null
  readonly delegation_id: string | null
  readonly delegation_responsible_employee_id: string | null
}

interface SharedWorkOriginSessionRow {
  readonly id: string
  readonly tenant_id: string
  readonly agent_id: string
  readonly agent_loop_version: string
  readonly session_version: number
  readonly status: string
  readonly lock_status: string
  readonly active_run_id: string | null
  readonly session_type: string
  readonly source_entity_type: string
  readonly source_entity_id: string
}

async function loadSharedWorkSourceHat(
  db: SharedWorkDatabaseHandle,
  session: Pick<
    SharedWorkOriginSessionRow,
    'tenant_id' | 'session_type' | 'source_entity_type' | 'source_entity_id'
  >,
  agentHatId: string | null
): Promise<string | null> {
  // Match loop.ts's server-owned Task runtime binding exactly. An employee's optional profile
  // hat is not the active Task hat and must neither hide a valid source nor replace its authority.
  if (session.session_type === 'task') {
    if (session.source_entity_type !== 'task') return null
    const task = await db
      .selectFrom('task')
      .select('hat_id')
      .where('tenant_id', '=', session.tenant_id)
      .where('id', '=', session.source_entity_id)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    return task?.hat_id ?? null
  }
  return agentHatId
}

interface SharedWorkOriginRunRow {
  readonly id: string
  readonly session_id: string
  readonly tenant_id: string
  readonly lease_owner: string | null
  readonly lease_generation: string | number
  readonly lease_expires_at: Date | null
  readonly finished_at: Date | null
}

interface SharedWorkTaskSessionRow {
  readonly id: string
  readonly tenant_id: string
  readonly agent_id: string
  readonly agent_loop_version: string
  readonly source_entity_type: string
  readonly source_entity_id: string
}

function exactUpdatedAt(value: string): string {
  const date = new Date(value)
  if (!Number.isFinite(date.getTime())) throw new Error('SHARED_WORK_TASK_TIMESTAMP_INVALID')
  return value
}

function taskSnapshotFromMutationRow(row: SharedWorkMutationTaskRow): SharedWorkTaskSnapshot {
  const version = Number(row.assignment_version)
  if (
    !Number.isSafeInteger(version) ||
    version < 0 ||
    !Number.isFinite(Date.parse(row.updated_at_exact))
  ) {
    throw new Error('SHARED_WORK_TASK_SNAPSHOT_INVALID')
  }
  const dueAt =
    row.due_date instanceof Date ? row.due_date : row.due_date ? new Date(row.due_date) : null
  return {
    tenantId: row.tenant_id,
    taskRef: `task:${row.id}`,
    assignmentMode: row.ai_assignment_mode,
    assignedEmployeeId: row.assigned_agent_id,
    assignedUserProfileId: row.assignee_user_profile_id,
    assignmentSource: row.ai_assignment_source,
    delegationId: row.delegation_id,
    delegationResponsibleEmployeeId: row.delegation_responsible_employee_id,
    state:
      row.deleted_at !== null || row.status === 'cancelled'
        ? 'cancelled'
        : row.status === 'done'
          ? 'completed'
          : 'active',
    blocked:
      row.control_state !== 'active' ||
      row.paused_at !== null ||
      row.stopped_at !== null ||
      row.waiting_since !== null ||
      row.blocked_reason !== null ||
      row.blocked_by_text !== null,
    routingKeys: row.ai_routing_keys,
    priority:
      row.priority === 'urgent'
        ? 4
        : row.priority === 'high'
          ? 3
          : row.priority === 'medium'
            ? 2
            : 1,
    dueAt: dueAt?.toISOString() ?? null,
    updatedAt: exactUpdatedAt(row.updated_at_exact),
    version,
    reviewerEmployeeId: row.reviewer_employee_id,
  }
}

async function loadSharedWorkOriginSnapshot(
  command: CoreEngineSharedWorkDiscoverCommand,
  db: SharedWorkDatabaseHandle
): Promise<CoreEngineSharedWorkOriginSnapshot | null> {
  const session = await getSharedWorkOriginSession(agentSessionScope(command.tenantId, db), { sessionId: command.sessionId })
  if (!session || session.agent_loop_version !== 'canonical') return null

  const run = await getSharedWorkOriginRun(agentSessionScope(command.tenantId, db), { sessionId: command.sessionId, runId: command.runId })
  if (!run) return null

  const step = await getSharedWorkOriginStep(agentSessionScope(command.tenantId, db), { runId: command.runId, stepId: command.stepId })
  if (!step) return null

  const agent = await db
    .selectFrom('agent')
    .select(['hat_id'])
    .where('tenant_id', '=', command.tenantId)
    .where('id', '=', command.actorEmployeeId)
    .executeTakeFirst()
  if (!agent) return null
  const activeHatId = await loadSharedWorkSourceHat(db, session, agent.hat_id)
  if (!activeHatId) return null

  const lineage = await db
    .selectFrom('agent_subprocess_dispatch')
    .select(['id'])
    .where('tenant_id', '=', command.tenantId)
    .where('child_session_id', '=', command.sessionId)
    .executeTakeFirst()

  return {
    tenantId: session.tenant_id,
    actorEmployeeId: session.agent_id,
    activeHatId,
    sessionId: session.id,
    sessionVersion: session.session_version,
    runId: run.id,
    runLeaseOwner: run.lease_owner ?? '',
    // Same bigint-as-string hazard documented at every other read of this column
    // (`mailboxPersistencePorts.ts`, `subprocessPersistencePorts.ts`): node-postgres returns
    // bigint columns as strings.
    runLeaseGeneration: Number(run.lease_generation),
    runLeaseExpiresAt: run.lease_expires_at ? run.lease_expires_at.toISOString() : '',
    runFinishedAt: run.finished_at ? run.finished_at.toISOString() : null,
    stepId: step.id,
    toolCallId: step.tool_call_id,
    subprocessId: lineage?.id ?? null,
    agentLoopVersion: 'canonical',
  }
}

async function loadLockedSharedWorkOrigin(
  trx: Transaction<SharedWorkDiscoveryDatabase>,
  command: CoreEngineSharedWorkClaimCommand | CoreEngineSharedWorkReleaseCommand
): Promise<CoreEngineSharedWorkOriginSnapshot | CoreEngineSharedWorkSourceUnavailable | null> {
  const session = (await lockSharedWorkOriginSession(agentSessionScope(command.tenantId, trx), { sessionId: command.sessionId })) as SharedWorkOriginSessionRow | undefined
  if (
    !session ||
    session.agent_loop_version !== 'canonical' ||
    session.agent_id !== command.actorEmployeeId ||
    session.session_version !== command.expectedSessionVersion ||
    session.status !== 'active' ||
    session.lock_status !== 'processing' ||
    session.active_run_id !== command.runId
  ) {
    return null
  }

  const run = (await lockSharedWorkOriginRun(agentSessionScope(command.tenantId, trx), { sessionId: command.sessionId, runId: command.runId })) as SharedWorkOriginRunRow | undefined
  if (
    !run ||
    run.finished_at !== null ||
    !run.lease_expires_at ||
    run.lease_owner !== command.runLeaseOwner
  ) {
    return null
  }
  const leaseGeneration = Number(run.lease_generation)
  if (!Number.isSafeInteger(leaseGeneration) || leaseGeneration !== command.runLeaseGeneration) {
    return null
  }

  const expectedToolKey =
    command.selection.intent === 'agent_coordination.work.claim'
      ? 'team_work_claim'
      : 'team_work_release'
  const step = await lockSharedWorkOriginStep(agentSessionScope(command.tenantId, trx), { sessionId: command.sessionId, runId: command.runId, stepId: command.stepId, toolCallId: command.toolCallId, toolKey: expectedToolKey })
  if (!step) return null

  // Schema V1 has no Chore source relation. Refuse from the canonical session identity before
  // source-hat resolution can attempt to query that unavailable relation.
  if (session.session_type === 'chore' || session.source_entity_type === 'ai_chore') {
    return {
      status: 'source_unavailable',
      code: 'SOURCE_TYPE_UNAVAILABLE',
      message: 'source type not available',
    }
  }

  const agent = await trx
    .selectFrom('agent')
    .select(['hat_id'])
    .where('tenant_id', '=', command.tenantId)
    .where('id', '=', command.actorEmployeeId)
    .where('status', '=', 'active')
    .executeTakeFirst()
  if (!agent) return null
  const activeHatId = await loadSharedWorkSourceHat(trx, session, agent.hat_id)
  if (!activeHatId || activeHatId !== command.activeHatId) return null

  const subprocess = await trx
    .selectFrom('agent_subprocess_dispatch')
    .select(['id'])
    .where('tenant_id', '=', command.tenantId)
    .where('child_session_id', '=', command.sessionId)
    .executeTakeFirst()

  return {
    tenantId: session.tenant_id,
    actorEmployeeId: session.agent_id,
    activeHatId,
    sessionId: session.id,
    sessionVersion: session.session_version,
    runId: run.id,
    runLeaseOwner: run.lease_owner,
    runLeaseGeneration: leaseGeneration,
    runLeaseExpiresAt: run.lease_expires_at.toISOString(),
    runFinishedAt: run.finished_at?.toISOString() ?? null,
    stepId: step.id,
    toolCallId: step.tool_call_id,
    subprocessId: subprocess?.id ?? null,
    agentLoopVersion: 'canonical',
  }
}

async function loadLockedSharedWorkTask(
  trx: Transaction<SharedWorkDiscoveryDatabase>,
  input: { tenantId: string; taskRef: `task:${string}` }
): Promise<SharedWorkTaskSnapshot | null> {
  const taskId = input.taskRef.slice('task:'.length)
  const row = (await trx
    .selectFrom('task')
    .select([
      'id',
      'tenant_id',
      'ai_assignment_mode',
      'ai_assignment_source',
      'ai_routing_keys',
      'assigned_agent_id',
      'assignee_user_profile_id',
      'status',
      'control_state',
      'paused_at',
      'stopped_at',
      'waiting_since',
      'blocked_reason',
      'blocked_by_text',
      'priority',
      'due_date',
      'deleted_at',
      'ai_assignment_version as assignment_version',
      sql<string>`to_char(task.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
        'updated_at_exact'
      ),
    ])
    .where('tenant_id', '=', input.tenantId)
    .where('id', '=', taskId)
    .forUpdate()
    .executeTakeFirst()) as SharedWorkMutationTaskRow | undefined
  if (!row) return null

  const delegation = await trx
    .selectFrom('agent_work_delegation')
    .select(['id', 'responsible_employee_id', 'reviewer_employee_id'])
    .where('tenant_id', '=', input.tenantId)
    .where('delegated_work_type', '=', 'task')
    .where('delegated_work_id', '=', taskId)
    .executeTakeFirst()
  return taskSnapshotFromMutationRow({
    ...row,
    reviewer_employee_id: delegation?.reviewer_employee_id ?? null,
    delegation_id: delegation?.id ?? null,
    delegation_responsible_employee_id: delegation?.responsible_employee_id ?? null,
  })
}

async function loadSharedWorkActiveMembership(
  input: {
    tenantId: string
    employeeId: string
  },
  db: SharedWorkDatabaseHandle
): Promise<ActiveTeamMembershipInput | null> {
  const row = await db
    .selectFrom('team_config as team')
    .innerJoin('agent_team_membership as membership', 'membership.team_config_id', 'team.id')
    .innerJoin('agent as agent', 'agent.id', 'membership.agent_id')
    .select([
      'team.id as team_config_id',
      'team.version as team_config_version',
      'team.hash as team_config_hash',
      'membership.is_enabled as membership_enabled',
      'agent.status as agent_status',
    ])
    .where('team.tenant_id', '=', input.tenantId)
    .where('team.status', '=', 'active')
    .where('agent.tenant_id', '=', input.tenantId)
    .where('agent.id', '=', input.employeeId)
    .forShare()
    .executeTakeFirst()
  if (!row) return null

  const routingRows = await db
    .selectFrom('team_routing')
    .select(['route_key'])
    .where('team_config_id', '=', row.team_config_id)
    .where('agent_id', '=', input.employeeId)
    .orderBy('route_key', 'asc')
    .forShare()
    .execute()

  const capacityRow = await db
    .selectFrom('agent_work_delegation as delegation')
    .innerJoin('task as active_task', 'active_task.id', 'delegation.delegated_work_id')
    .select(({ fn }) => fn.count('active_task.id').as('active_work_count'))
    .where('delegation.tenant_id', '=', input.tenantId)
    .where('delegation.responsible_employee_id', '=', input.employeeId)
    .where('delegation.delegated_work_type', '=', 'task')
    .where('active_task.tenant_id', '=', input.tenantId)
    .where('active_task.status', 'in', TASK_OPEN_STATUSES)
    .executeTakeFirst()
  const activeWorkCount = Number(capacityRow?.active_work_count ?? 0)
  if (!Number.isSafeInteger(activeWorkCount) || activeWorkCount < 0) {
    throw new Error('SHARED_WORK_CAPACITY_COUNT_INVALID')
  }

  return {
    source: 'authoritative_team_registry',
    tenantId: input.tenantId,
    employeeId: input.employeeId,
    agentStatus: row.agent_status,
    membershipEnabled: row.membership_enabled,
    teamConfigId: row.team_config_id,
    teamConfigVersion: row.team_config_version,
    teamConfigHash: row.team_config_hash,
    capacity: {
      available: true,
      activeWorkCount,
      maximumActiveWork: null,
    },
    mandate: {
      routingKeys: routingRows.map((route) => route.route_key),
      // Mapped from the one real per-member signal that exists; no per-operation mandate column
      // exists yet (see module doc comment). Discovery remains bounded to enabled team members.
      canDiscoverTeamWork: row.membership_enabled,
      canClaimTeamWork: row.membership_enabled,
      canReleaseTeamWork: row.membership_enabled,
    },
  }
}

/**
 * Read a bounded page of open team-queue Tasks plus exact explicit Tasks assigned to this employee
 * through a current delegation. Empty Task routing keys are visible to every active member of that
 * team; keyed Tasks require an overlap with the employee's current route grants. Capacity is
 * intentionally reported separately, not filtered.
 */
async function loadSharedWorkTaskCandidates(
  input: {
    tenantId: string
    employeeId: string
    routingKeys: readonly string[]
    limit: number
  },
  db: SharedWorkDatabaseHandle
): Promise<readonly SharedWorkTaskSnapshot[]> {
  const routingKeys = [...input.routingKeys]
  const rows = await db
    .selectFrom('task')
    .leftJoin('agent_work_delegation as delegation', (join) =>
      join
        .onRef('delegation.delegated_work_id', '=', 'task.id')
        .on('delegation.tenant_id', '=', input.tenantId)
        .on('delegation.delegated_work_type', '=', 'task')
    )
    .select([
      'task.id as id',
      'task.tenant_id as tenant_id',
      'task.ai_assignment_mode as ai_assignment_mode',
      'task.ai_assignment_source as ai_assignment_source',
      'task.ai_assignment_version as ai_assignment_version',
      'task.ai_routing_keys as ai_routing_keys',
      'task.assigned_agent_id as assigned_agent_id',
      'task.assignee_user_profile_id as assignee_user_profile_id',
      'task.status as status',
      'task.control_state as control_state',
      'task.paused_at as paused_at',
      'task.stopped_at as stopped_at',
      'task.waiting_since as waiting_since',
      'task.blocked_reason as blocked_reason',
      'task.blocked_by_text as blocked_by_text',
      'task.priority as priority',
      'task.due_date as due_date',
      'task.updated_at as updated_at',
      sql<string>`to_char(task.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as(
        'updated_at_exact'
      ),
      'delegation.reviewer_employee_id as reviewer_employee_id',
      'delegation.id as delegation_id',
      'delegation.responsible_employee_id as delegation_responsible_employee_id',
    ])
    .where('task.tenant_id', '=', input.tenantId)
    .where(
      sql<boolean>`(
        (
          task.ai_assignment_mode = 'team_queue'
          AND task.assignee_user_profile_id IS NULL
          AND task.assigned_agent_id IS NULL
        )
        OR
        (
          task.ai_assignment_mode = 'explicit'
          AND task.assignee_user_profile_id IS NULL
          AND task.assigned_agent_id = ${input.employeeId}::uuid
          AND delegation.id IS NOT NULL
          AND delegation.responsible_employee_id = ${input.employeeId}::uuid
        )
      )`
    )
    .where('task.status', 'in', TASK_OPEN_STATUSES)
    .where('task.control_state', '=', 'active')
    .where('task.paused_at', 'is', null)
    .where('task.stopped_at', 'is', null)
    .where('task.waiting_since', 'is', null)
    .where('task.blocked_by_text', 'is', null)
    .where('task.deleted_at', 'is', null)
    .where(
      sql<boolean>`(cardinality(task.ai_routing_keys) = 0 OR task.ai_routing_keys && ${routingKeys}::text[])`
    )
    .orderBy(
      sql<number>`CASE task.priority WHEN 'urgent' THEN 4 WHEN 'high' THEN 3 WHEN 'medium' THEN 2 ELSE 1 END`,
      'desc'
    )
    .orderBy(sql<boolean>`task.due_date IS NULL`, 'asc')
    .orderBy('task.due_date', 'asc')
    .orderBy('task.id', 'asc')
    .limit(input.limit)
    .execute()

  return rows.map((row) => {
    const version = Number(row.ai_assignment_version)
    const updatedAt = row.updated_at_exact
    const updatedAtMs = Date.parse(updatedAt)
    const dueAt =
      row.due_date instanceof Date ? row.due_date : row.due_date ? new Date(row.due_date) : null
    if (!Number.isSafeInteger(version) || version < 0 || !Number.isFinite(updatedAtMs)) {
      throw new Error('SHARED_WORK_TASK_SNAPSHOT_INVALID')
    }
    return {
      tenantId: row.tenant_id,
      taskRef: `task:${row.id}`,
      assignmentMode: row.ai_assignment_mode,
      assignedEmployeeId: row.assigned_agent_id,
      assignedUserProfileId: row.assignee_user_profile_id,
      assignmentSource: row.ai_assignment_source,
      delegationId: row.delegation_id,
      delegationResponsibleEmployeeId: row.delegation_responsible_employee_id,
      state:
        row.status === 'done' ? 'completed' : row.status === 'cancelled' ? 'cancelled' : 'active',
      blocked:
        row.control_state !== 'active' ||
        row.paused_at !== null ||
        row.stopped_at !== null ||
        row.waiting_since !== null ||
        row.blocked_reason !== null ||
        row.blocked_by_text !== null,
      routingKeys: row.ai_routing_keys,
      priority:
        row.priority === 'urgent'
          ? 4
          : row.priority === 'high'
            ? 3
            : row.priority === 'medium'
              ? 2
              : 1,
      dueAt: dueAt?.toISOString() ?? null,
      updatedAt,
      version,
      reviewerEmployeeId: row.reviewer_employee_id,
    }
  })
}

function jsonbValue<T>(value: T) {
  const serialized = JSON.stringify(value)
  if (serialized === undefined) throw new Error('SHARED_WORK_VALUE_NOT_JSON_SERIALIZABLE')
  return sql<T>`${serialized}::jsonb`
}

function taskIdFromRef(taskRef: `task:${string}`): string {
  return taskRef.slice('task:'.length)
}


function delegatedClaimTaskAndRuntimeFenceSql(
  action: Extract<CoreEngineSharedWorkAction, { type: 'work.claim'; claimKind: 'delegated_accept' }>
): RawBuilder<boolean> {
  const fence = sharedWorkRuntimeFencePredicate({
    tenantId: action.executionFence.tenantId,
    sessionId: action.executionFence.sessionId,
    sessionVersion: action.executionFence.sessionVersion,
    runId: action.executionFence.runId,
    leaseOwner: action.executionFence.runLeaseOwner,
    leaseGeneration: action.executionFence.runLeaseGeneration,
    stepId: action.executionFence.stepId,
    toolCallId: action.executionFence.toolCallId,
    toolKey: 'team_work_claim',
  })
  const taskId = taskIdFromRef(action.taskTransition.taskRef)
  return sql<boolean>`
    (${fence})
    AND EXISTS (
      SELECT 1
      FROM public.task AS task
      WHERE task.tenant_id = ${action.executionFence.tenantId}::uuid
        AND task.id = ${taskId}::uuid
        AND task.ai_assignment_mode = 'explicit'
        AND task.assigned_agent_id = ${action.executionFence.actorEmployeeId}::uuid
        AND task.assignee_user_profile_id IS NULL
        AND task.ai_assignment_version = ${action.taskTransition.expectedVersion}::bigint
        AND task.updated_at = ${action.taskTransition.expectedUpdatedAt}::timestamptz
        AND task.status = ANY(${TASK_OPEN_STATUSES}::text[])
        AND task.control_state = 'active'
        AND task.paused_at IS NULL
        AND task.stopped_at IS NULL
        AND task.waiting_since IS NULL
        AND task.blocked_reason IS NULL
        AND task.blocked_by_text IS NULL
        AND task.deleted_at IS NULL
        AND EXISTS (
          SELECT 1
          FROM public.agent_work_delegation AS delegation
          WHERE delegation.tenant_id = task.tenant_id
            AND delegation.id = ${action.delegationId}::uuid
            AND delegation.delegated_work_type = 'task'
            AND delegation.delegated_work_id = task.id
            AND delegation.responsible_employee_id = ${action.executionFence.actorEmployeeId}::uuid
        )
    )`
}

async function isSharedWorkRuntimeFenceCurrent(
  trx: Transaction<SharedWorkDiscoveryDatabase>,
  origin: CoreEngineSharedWorkOriginSnapshot,
  toolKey: 'team_work_claim' | 'team_work_release'
): Promise<boolean> {
  return Boolean(
    await getCurrentSharedWorkRuntimeFence(agentSessionScope(origin.tenantId, trx), { sessionId: origin.sessionId, sessionVersion: origin.sessionVersion, runId: origin.runId, leaseOwner: origin.runLeaseOwner, leaseGeneration: origin.runLeaseGeneration, stepId: origin.stepId, toolCallId: origin.toolCallId, toolKey: toolKey })
  )
}

async function insertSharedWorkActionAndWake(
  trx: Transaction<SharedWorkDiscoveryDatabase>,
  action: CoreEngineSharedWorkAction,
  command: CoreEngineSharedWorkClaimCommand | CoreEngineSharedWorkReleaseCommand
): Promise<boolean> {
  const now = new Date()
  if (action.type === SHARED_WORK_CLAIM_ACTION && action.claimKind === 'delegated_accept') {
    const inserted = await sql<{ id: string }>`
      INSERT INTO public.action_log (
        id, tenant_id, hat_id, agent_id, agent_loop_version, trace_id, source, actor_type,
        actor_id, injection_hash, tool_schema_hash, idempotency_key, intent_json, plan_json,
        result_json, status, approval_state, approved_by, approved_at, approval_comment,
        error, created_at, updated_at
      )
      SELECT
        ${action.actionLogId}::uuid,
        ${action.executionFence.tenantId}::uuid,
        ${action.executionFence.activeHatId}::uuid,
        ${action.executionFence.actorEmployeeId}::uuid,
        'canonical',
        ${randomUUID()}::uuid,
        'agent',
        'agent',
        ${action.executionFence.actorEmployeeId}::uuid,
        NULL,
        NULL,
        ${action.idempotencyKey},
        ${JSON.stringify({ intent: action.intentType, command })}::jsonb,
        ${JSON.stringify({ action: action.type, policy_evidence: action.policyEvidence })}::jsonb,
        ${JSON.stringify({ shared_work_authority: { action } })}::jsonb,
        'success',
        'none',
        NULL,
        NULL,
        NULL,
        NULL,
        ${now},
        ${now}
      WHERE ${delegatedClaimTaskAndRuntimeFenceSql(action)}
      RETURNING id
    `.execute(trx)
    if (inserted.rows.length !== 1) return false
  } else {
    await trx
      .insertInto('action_log')
      .values({
        id: action.actionLogId,
        tenant_id: action.executionFence.tenantId,
        hat_id: action.executionFence.activeHatId,
        agent_id: action.executionFence.actorEmployeeId,
        agent_loop_version: 'canonical',
        trace_id: randomUUID(),
        source: 'agent',
        actor_type: 'agent',
        actor_id: action.executionFence.actorEmployeeId,
        injection_hash: null,
        tool_schema_hash: null,
        idempotency_key: action.idempotencyKey,
        intent_json: { intent: action.intentType, command },
        plan_json: { action: action.type, policy_evidence: action.policyEvidence },
        result_json: { shared_work_authority: { action } },
        status: 'success',
        approval_state: 'none',
        approved_by: null,
        approved_at: null,
        approval_comment: null,
        error: null,
        created_at: now,
        updated_at: now,
      } as never)
      .execute()
  }

  const taskId = taskIdFromRef(action.taskTransition.taskRef)
  const statusKey = action.type === SHARED_WORK_CLAIM_ACTION ? 'in_progress' : 'queued'
  const subjectRef = { ref_kind: 'task', ref_id: taskId }
  await trx
    .insertInto('agent_session_event')
    .values({
      id: action.pendingEvent.eventId,
      session_id: action.pendingEvent.sessionId,
      tenant_id: action.executionFence.tenantId,
      run_id: null,
      event_type: action.pendingEvent.eventType,
      event_payload: jsonbValue({ status_key: statusKey, subject_ref: subjectRef }),
      created_at: now,
    } as never)
    .execute()

  const session = await lockSharedWorkWakeSession(agentSessionScope(action.executionFence.tenantId, trx), { sessionId: action.pendingEvent.sessionId })
  if (!session) throw new Error('SHARED_WORK_CANONICAL_SESSION_NOT_FOUND')
  const wakePayload = withSessionWakeCause(
    {
      status_key: statusKey,
      subject_ref: subjectRef,
      action_log_id: action.actionLogId,
    },
    {
      causeId: action.pendingEvent.eventId,
      tenantId: action.executionFence.tenantId,
      sessionId: action.pendingEvent.sessionId,
      sourceRunId: session.active_run_id,
      reason: action.pendingEvent.eventType,
      availableAt: now,
    }
  )
  await trx
    .insertInto('agent_session_pending_event')
    .values({
      id: action.pendingEvent.eventId,
      session_id: action.pendingEvent.sessionId,
      tenant_id: action.executionFence.tenantId,
      event_type: action.pendingEvent.eventType,
      dedupe_key: action.pendingEvent.dedupeKey,
      merge_key: action.pendingEvent.eventType,
      event_payload: jsonbValue(wakePayload),
      created_at: now,
      // Claim is a real scheduled wake. Release is already the complete effect of this operation,
      // so its exact cause is acknowledged atomically with the assignment release and cannot
      // re-enter provider execution as a stale scheduled wake.
      processed_at: action.type === SHARED_WORK_RELEASE_ACTION ? now : null,
      disposition: action.type === SHARED_WORK_RELEASE_ACTION ? 'consumed' : null,
    } as never)
    .execute()
  return true
}

export class SharedWorkDiscoveryPersistencePort
  implements CoreEngineSharedWorkDiscoveryPort, CoreEngineSharedWorkTransactionPort
{
  constructor(
    private readonly database: Kysely<SharedWorkDiscoveryDatabase> = getDatabase() as unknown as Kysely<SharedWorkDiscoveryDatabase>
  ) {}

  async loadBoundedSnapshot(
    command: CoreEngineSharedWorkDiscoverCommand
  ): Promise<CoreEngineSharedWorkDiscoverySnapshot | null> {
    const origin = await loadSharedWorkOriginSnapshot(command, this.database)
    if (!origin) return null

    const membership = await loadSharedWorkActiveMembership(
      {
        tenantId: command.tenantId,
        employeeId: command.actorEmployeeId,
      },
      this.database
    )
    const tasks = membership
      ? await loadSharedWorkTaskCandidates(
          {
            tenantId: command.tenantId,
            employeeId: command.actorEmployeeId,
            routingKeys: membership.mandate.routingKeys,
            limit: command.limit,
          },
          this.database
        )
      : []

    return { origin, membership, tasks }
  }

  transaction<T>(operation: (trx: CoreEngineSharedWorkTransaction) => Promise<T>): Promise<T> {
    return this.database
      .transaction()
      .setIsolationLevel('serializable')
      .execute((trx) =>
        operation(this.bindTransaction(trx as Transaction<SharedWorkDiscoveryDatabase>))
      )
      .catch((error: unknown) => {
        const code =
          error && typeof error === 'object' && 'code' in error
            ? (error as { code?: unknown }).code
            : undefined
        if (code === '40001' || code === '40P01') {
          // Do not retry or hide PostgreSQL's serialization winner. Surface a typed OCC failure so
          // the canonical loop can request fresh discovery state without exposing driver detail.
          throw new Error('OCC_ERROR: shared-work mutation lost a serializable transaction race')
        }
        throw error
      })
  }

  private bindTransaction(
    trx: Transaction<SharedWorkDiscoveryDatabase>
  ): CoreEngineSharedWorkTransaction {
    return {
      findPersistedAction: async (input) => {
        const lockKey = JSON.stringify([
          'coreengine.agent_coordination.work.mutation.v1',
          input.tenantId,
          input.idempotencyKey,
        ])
        await sql`SELECT pg_advisory_xact_lock(hashtextextended(${lockKey}, 0))`.execute(trx)
        const row = await trx
          .selectFrom('action_log')
          .select(['id', 'result_json'])
          .where('tenant_id', '=', input.tenantId)
          .where('source', '=', 'agent')
          .where('idempotency_key', '=', input.idempotencyKey)
          .executeTakeFirst()
        if (!row) return null
        const result = row.result_json
        const wrapper =
          result && typeof result === 'object' && !Array.isArray(result)
            ? (result as Record<string, unknown>).shared_work_authority
            : undefined
        const action =
          wrapper && typeof wrapper === 'object' && !Array.isArray(wrapper)
            ? (wrapper as Record<string, unknown>).action
            : undefined
        return { actionLogId: row.id, action }
      },
      lockOriginForMutation: (command) => loadLockedSharedWorkOrigin(trx, command),
      loadCanonicalTaskSession: async (input) => {
        const taskId = taskIdFromRef(input.taskRef)
        const row = (await lockSharedWorkCanonicalTaskSession(agentSessionScope(input.tenantId, trx), { taskId: taskId, employeeId: input.employeeId })) as SharedWorkTaskSessionRow | undefined
        if (!row) return null
        return {
          tenantId: row.tenant_id,
          employeeId: row.agent_id,
          taskRef: input.taskRef,
          sessionId: row.id,
          disposition: 'existing' as const,
          agentLoopVersion: 'canonical' as const,
        }
      },
      ensureCanonicalTaskSession: async (input) => {
        const { AgentSessionService } = await import('../services/AgentSessionService')
        const sessionService = new AgentSessionService()
        const ensured = await sessionService.ensureTaskSessionInTransaction(trx, {
          tenantId: input.tenantId,
          taskId: taskIdFromRef(input.taskRef),
          agentId: input.employeeId,
          reason: input.reason,
          payload: { agent_loop_version: 'canonical' },
        })
        const row = (await lockEnsuredSharedWorkTaskSession(agentSessionScope(input.tenantId, trx), { sessionId: ensured.sessionId })) as SharedWorkTaskSessionRow | undefined
        if (
          !row ||
          row.agent_id !== input.employeeId ||
          row.agent_loop_version !== 'canonical' ||
          row.source_entity_type !== 'task' ||
          row.source_entity_id !== taskIdFromRef(input.taskRef)
        ) {
          throw new Error('COREENGINE_SHARED_WORK_SESSION_MISMATCH')
        }
        return {
          tenantId: row.tenant_id,
          employeeId: row.agent_id,
          taskRef: input.taskRef,
          sessionId: row.id,
          disposition: ensured.disposition,
          agentLoopVersion: 'canonical' as const,
        }
      },
      tasks: {
        lockTaskForAssignment: (input) =>
          loadLockedSharedWorkTask(trx, {
            tenantId: input.tenantId,
            taskRef: input.taskRef as `task:${string}`,
          }),
      },
      team: {
        loadActiveMembership: (input) => loadSharedWorkActiveMembership(input, trx),
      },
      commitClaimWithRuntimeFenceAndOcc: async ({ intent, action, origin }) => {
        if (action.claimKind === 'delegated_accept') {
          if (intent.command.selection.candidateDelegationId !== action.delegationId) {
            return 'claim_conflict'
          }
          // The SQL insert below is the final current-state authority: it binds the exact Task,
          // delegation/responsible employee, version/timestamp, eligibility and live runtime
          // fence atomically without introducing an unlocked snapshot read here.
          if (!(await insertSharedWorkActionAndWake(trx, action, intent.command))) {
            return (await isSharedWorkRuntimeFenceCurrent(trx, origin, 'team_work_claim'))
              ? 'claim_conflict'
              : 'runtime_fence_mismatch'
          }
          return 'persisted'
        }
        const taskId = taskIdFromRef(intent.command.selection.taskRef)
        const updated = await trx
          .updateTable('task')
          .set({
            assigned_agent_id: intent.command.actorEmployeeId,
            ai_assignment_source: 'self_claim',
          })
          .where('tenant_id', '=', intent.command.tenantId)
          .where('id', '=', taskId)
          .where('ai_assignment_mode', '=', 'team_queue')
          .where('assigned_agent_id', 'is', null)
          .where('assignee_user_profile_id', 'is', null)
          .where('ai_assignment_source', '=', 'explicit')
          .where('ai_assignment_version', '=', intent.command.selection.expectedVersion)
          .where('status', 'in', TASK_OPEN_STATUSES)
          .where('control_state', '=', 'active')
          .where('paused_at', 'is', null)
          .where('stopped_at', 'is', null)
          .where('waiting_since', 'is', null)
          .where('blocked_reason', 'is', null)
          .where('blocked_by_text', 'is', null)
          .where('deleted_at', 'is', null)
          .where(
            sql<boolean>`task.updated_at = ${intent.command.selection.expectedUpdatedAt}::timestamptz`
          )
          .where(
            currentSharedWorkRuntimeFenceSql({
              tenantId: origin.tenantId,
              sessionId: origin.sessionId,
              sessionVersion: origin.sessionVersion,
              runId: origin.runId,
              leaseOwner: origin.runLeaseOwner,
              leaseGeneration: origin.runLeaseGeneration,
              stepId: intent.command.stepId,
              toolCallId: intent.command.toolCallId,
              toolKey: 'team_work_claim',
            })
          )
          .returning(['ai_assignment_version'])
          .executeTakeFirst()
        if (!updated) {
          return (await isSharedWorkRuntimeFenceCurrent(trx, origin, 'team_work_claim'))
            ? 'claim_conflict'
            : 'runtime_fence_mismatch'
        }
        if (Number(updated.ai_assignment_version) !== action.taskTransition.nextVersion) {
          throw new Error('SHARED_WORK_TASK_VERSION_TRIGGER_MISMATCH')
        }
        await insertSharedWorkActionAndWake(trx, action, intent.command)
        return 'persisted'
      },
      commitReleaseWithRuntimeFenceAndOcc: async ({ intent, action, origin }) => {
        const taskId = taskIdFromRef(intent.command.selection.taskRef)
        const updated = await trx
          .updateTable('task')
          .set({ assigned_agent_id: null, ai_assignment_source: 'explicit' })
          .where('tenant_id', '=', intent.command.tenantId)
          .where('id', '=', taskId)
          .where('ai_assignment_mode', '=', 'team_queue')
          .where('assigned_agent_id', '=', intent.command.actorEmployeeId)
          .where('assignee_user_profile_id', 'is', null)
          .where('ai_assignment_source', '=', 'self_claim')
          .where('ai_assignment_version', '=', intent.command.selection.expectedVersion)
          .where('status', 'in', TASK_OPEN_STATUSES)
          .where('control_state', '=', 'active')
          .where('paused_at', 'is', null)
          .where('stopped_at', 'is', null)
          .where('waiting_since', 'is', null)
          .where('blocked_reason', 'is', null)
          .where('blocked_by_text', 'is', null)
          .where('deleted_at', 'is', null)
          .where(
            sql<boolean>`task.updated_at = ${intent.command.selection.expectedUpdatedAt}::timestamptz`
          )
          .where(
            currentSharedWorkRuntimeFenceSql({
              tenantId: origin.tenantId,
              sessionId: origin.sessionId,
              sessionVersion: origin.sessionVersion,
              runId: origin.runId,
              leaseOwner: origin.runLeaseOwner,
              leaseGeneration: origin.runLeaseGeneration,
              stepId: intent.command.stepId,
              toolCallId: intent.command.toolCallId,
              toolKey: 'team_work_release',
            })
          )
          .returning(['ai_assignment_version'])
          .executeTakeFirst()
        if (!updated) {
          return (await isSharedWorkRuntimeFenceCurrent(trx, origin, 'team_work_release'))
            ? 'release_conflict'
            : 'runtime_fence_mismatch'
        }
        if (Number(updated.ai_assignment_version) !== action.taskTransition.nextVersion) {
          throw new Error('SHARED_WORK_TASK_VERSION_TRIGGER_MISMATCH')
        }
        await insertSharedWorkActionAndWake(trx, action, intent.command)
        return 'persisted'
      },
    }
  }
}

function composeSharedWorkAuthority(): CoreEngineSharedWorkAuthority {
  const persistencePort = new SharedWorkDiscoveryPersistencePort()
  return new CoreEngineSharedWorkAuthority({
    discoveryReady: true,
    mutationReady: true,
    claimEventProducerReady: true,
    releaseEventProducerReady: true,
    discoveryPort: persistencePort,
    transactionPort: persistencePort,
  })
}

export const coreEngineSharedWorkAuthority = composeSharedWorkAuthority()
