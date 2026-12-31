import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Database } from '../config/database'
import { subprocessReviewedResultIdentity } from '../ai-employees/canonical/subprocess/result'
import { contentHash as taskResultContentHash } from '../ai-employees/canonical/tools/executor/agentContentProof'
import {
  SUBPROCESS_RESULT_CONTEXT_BLOCK_TYPE,
  SUBPROCESS_RESULT_PENDING_EVENT_TYPE,
  SUBPROCESS_RESULT_PENDING_INPUT_SCHEMA,
} from '../ai-employees/canonical/subprocess/resultPendingInput'
import { DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY } from '../coordination/delegation/reporting'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { createTestDb, ensureTenant, id } from '../tests/heartbeat/test-fixtures'
import {
  coreEngineWorkGateIdempotencyKey,
  executeCoreEngineWorkGateIntent,
  type CoreEngineWorkGateIntent,
  type WorkGateRef,
} from './workGatesAuthority'
import {
  CoreEngineWorkGatePersistencePort,
  loadCoreEngineDelegationContextProjection,
  loadCoreEngineTaskSessionWorkGateReadiness,
  loadCoreEngineWorkGateReviewProjection,
} from './workGatesPersistencePorts'

/**
 * Adapter-level V1 evidence only: this suite does not claim productive caller activation or live
 * employee wake processing. Review action causes use the existing pending-event/session-wake
 * mechanism and persist only typed identities, refs, and hashes beside the immutable action.
 */

interface WorkGateFixture {
  tenantId: string
  otherTenantId: string
  hatId: string
  requesterId: string
  responsibleId: string
  reviewerId: string
  parentTaskId: string
  workTaskId: string
  delegationId: string
  delegationActionLogId: string
  originSessionId: string
  originRunId: string
  originStepId: string
  sessionId: string
  runId: string
  stepId: string
  toolCallId: string
  leaseOwner: string
  resultId: string
}

async function seedAuditPartitions(db: Kysely<Database>): Promise<void> {
  const now = new Date()
  const start = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1))
  const end = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1))
  const suffix = `y${start.getUTCFullYear()}m${String(start.getUTCMonth() + 1).padStart(2, '0')}`
  for (const table of ['audit_activity', 'audit_revisions']) {
    await sql
      .raw(
        `CREATE TABLE IF NOT EXISTS public.${table}_${suffix} PARTITION OF public.${table} ` +
          `FOR VALUES FROM ('${start.toISOString()}') TO ('${end.toISOString()}')`
      )
      .execute(db)
  }
}

async function insertAgent(
  db: Kysely<Database>,
  input: { tenantId: string; id: string; hatId: string; label: string }
): Promise<void> {
  const now = new Date()
  await db
    .insertInto('agent')
    .values({
      id: input.id,
      tenant_id: input.tenantId,
      name: input.label,
      display_name: input.label,
      agent_key: `work-gate-${input.id}`,
      role: 'project',
      capabilities: {},
      active_projects: [],
      status: 'active',
      created_by: 'system',
      hat_id: input.hatId,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()
}

async function seedStep(
  db: Kysely<Database>,
  input: {
    tenantId: string
    sessionId: string
    runId: string
    id: string
    index: number
    toolCallId: string
    status: 'completed' | 'running'
    completedAt: Date | null
  }
): Promise<void> {
  const now = new Date()
  await db
    .insertInto('agent_session_step')
    .values({
      id: input.id,
      tenant_id: input.tenantId,
      session_id: input.sessionId,
      run_id: input.runId,
      step_index: input.index,
      tool_call_id: input.toolCallId,
      tool_key: 'task_status_move',
      handler_kind: 'native',
      input_json: {},
      normalized_input_json: {},
      result_json: {},
      result_status: 'success',
      latency_ms: 0,
      action_log_id: null,
      error_json: null,
      created_at: now,
      status: input.status,
      started_at: input.status === 'running' ? now : new Date(now.getTime() - 1_000),
      completed_at: input.completedAt,
    } as never)
    .execute()
}

async function seedRun(
  db: Kysely<Database>,
  input: {
    tenantId: string
    sessionId: string
    runId: string
    leaseOwner: string
    finishedAt: Date | null
    now: Date
  }
): Promise<void> {
  await db
    .insertInto('agent_session_run')
    .values({
      id: input.runId,
      tenant_id: input.tenantId,
      session_id: input.sessionId,
      run_type: 'task_execution',
      execution_mode: 'live',
      agent_loop_version: 'canonical',
      tool_scope_snapshot_json: {},
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      executed_action_count: 0,
      lease_owner: input.leaseOwner,
      lease_expires_at: new Date(input.now.getTime() + 30 * 60 * 1000),
      lease_generation: 1,
      started_at: new Date(input.now.getTime() - 10_000),
      finished_at: input.finishedAt,
      created_at: input.now,
      updated_at: input.now,
    } as never)
    .execute()
}

async function seedFixture(
  db: Kysely<Database>,
  initialWorkStatus: 'in_progress' | 'done',
  options: {
    assignedReviewer?: boolean
    distinctReviewer?: boolean
    definitionOfDone?: string[]
  } = {}
) {
  const requesterId = id()
  const fixture: WorkGateFixture = {
    tenantId: id(),
    otherTenantId: id(),
    hatId: id(),
    requesterId,
    responsibleId: id(),
    reviewerId: options.distinctReviewer ? id() : requesterId,
    parentTaskId: id(),
    workTaskId: id(),
    delegationId: id(),
    delegationActionLogId: id(),
    originSessionId: id(),
    originRunId: id(),
    originStepId: id(),
    sessionId: id(),
    runId: id(),
    stepId: id(),
    toolCallId: `work-gate-tool-${id()}`,
    leaseOwner: `work-gate-lease-${id()}`,
    resultId: id(),
  }
  const now = new Date()

  await Promise.all([ensureTenant(db, fixture.tenantId), ensureTenant(db, fixture.otherTenantId)])
  await db
    .insertInto('hats')
    .values({
      id: fixture.hatId,
      tenant_id: fixture.tenantId,
      name: `Work Gate ${fixture.tenantId.slice(0, 8)}`,
      description: 'Schema V1 Work Gate persistence fixture.',
      links: {},
      icon: 'test',
      color: '#005f5b',
      sort_order: 1,
      prompt_fragment: null,
      is_default: false,
      is_system: false,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  await Promise.all([
    insertAgent(db, {
      tenantId: fixture.tenantId,
      id: fixture.requesterId,
      hatId: fixture.hatId,
      label: 'Work Gate requester',
    }),
    insertAgent(db, {
      tenantId: fixture.tenantId,
      id: fixture.responsibleId,
      hatId: fixture.hatId,
      label: 'Work Gate responsible employee',
    }),
    ...(options.distinctReviewer
      ? [
          insertAgent(db, {
            tenantId: fixture.tenantId,
            id: fixture.reviewerId,
            hatId: fixture.hatId,
            label: 'Work Gate independent reviewer',
          }),
        ]
      : []),
  ])

  await db
    .insertInto('task')
    .values([
      {
        id: fixture.parentTaskId,
        tenant_id: fixture.tenantId,
        title: 'Work Gate parent task',
        description: 'Parent that requested the delegated unit.',
        status: 'in_progress',
        priority: 'medium',
        hat_id: fixture.hatId,
        assigned_agent_id: fixture.requesterId,
        agent_loop_version: 'canonical',
        created_at: now,
        updated_at: now,
      },
      {
        id: fixture.workTaskId,
        tenant_id: fixture.tenantId,
        title: 'Work Gate delegated task',
        description: 'Execute the delegated work and return its result.',
        status: initialWorkStatus,
        completed_at: initialWorkStatus === 'done' ? now : null,
        priority: 'medium',
        hat_id: fixture.hatId,
        assigned_agent_id: fixture.responsibleId,
        parent_task_id: fixture.parentTaskId,
        ai_assignment_source: 'delegated',
        agent_loop_version: 'canonical',
        created_at: now,
        updated_at: now,
      },
    ] as never)
    .execute()

  await db
    .insertInto('agent_session')
    .values([
      {
        id: fixture.originSessionId,
        tenant_id: fixture.tenantId,
        session_type: 'task',
        source_entity_type: 'task',
        source_entity_id: fixture.parentTaskId,
        agent_id: fixture.requesterId,
        agent_loop_version: 'canonical',
        status: 'active',
        awaiting_input: false,
        lock_status: 'processing',
        session_version: 1,
        active_run_id: fixture.originRunId,
        created_at: now,
        updated_at: now,
      },
      {
        id: fixture.sessionId,
        tenant_id: fixture.tenantId,
        session_type: 'task',
        source_entity_type: 'task',
        source_entity_id: fixture.workTaskId,
        agent_id: fixture.responsibleId,
        agent_loop_version: 'canonical',
        status: 'active',
        awaiting_input: false,
        lock_status: 'processing',
        session_version: 1,
        active_run_id: fixture.runId,
        created_at: now,
        updated_at: now,
      },
    ] as never)
    .execute()

  await Promise.all([
    seedRun(db, {
      tenantId: fixture.tenantId,
      sessionId: fixture.originSessionId,
      runId: fixture.originRunId,
      leaseOwner: `origin-${fixture.leaseOwner}`,
      finishedAt: null,
      now,
    }),
    seedRun(db, {
      tenantId: fixture.tenantId,
      sessionId: fixture.sessionId,
      runId: fixture.runId,
      leaseOwner: fixture.leaseOwner,
      finishedAt: null,
      now,
    }),
  ])
  await Promise.all([
    seedStep(db, {
      tenantId: fixture.tenantId,
      sessionId: fixture.originSessionId,
      runId: fixture.originRunId,
      id: fixture.originStepId,
      index: 1,
      toolCallId: `delegation-tool-${fixture.delegationId}`,
      status: 'completed',
      completedAt: now,
    }),
    seedStep(db, {
      tenantId: fixture.tenantId,
      sessionId: fixture.sessionId,
      runId: fixture.runId,
      id: fixture.stepId,
      index: 1,
      toolCallId: fixture.toolCallId,
      status: 'running',
      completedAt: null,
    }),
  ])

  await db
    .insertInto('action_log')
    .values({
      id: fixture.delegationActionLogId,
      tenant_id: fixture.tenantId,
      hat_id: fixture.hatId,
      agent_id: fixture.requesterId,
      agent_loop_version: 'canonical',
      trace_id: fixture.delegationActionLogId,
      source: 'agent',
      actor_type: 'agent',
      actor_id: fixture.requesterId,
      idempotency_key: `work-gate-delegation-${fixture.delegationId}`,
      intent_json: { intent: 'task_delegate_employee' },
      plan_json: {},
      result_json: {},
      status: 'success',
      approval_state: 'none',
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  await db
    .insertInto('agent_work_delegation' as any)
    .values({
      id: fixture.delegationId,
      tenant_id: fixture.tenantId,
      parent_work_type: 'task',
      parent_work_id: fixture.parentTaskId,
      delegated_work_type: 'task',
      delegated_work_id: fixture.workTaskId,
      requester_employee_id: fixture.requesterId,
      responsible_employee_id: fixture.responsibleId,
      response_owner_employee_id: fixture.requesterId,
      reviewer_employee_id: options.assignedReviewer ? fixture.reviewerId : null,
      objective: 'Complete the delegated research task.',
      definition_of_done_json: options.definitionOfDone ?? ['Return a concise written result.'],
      expected_output_schema_json: { type: 'object', properties: { summary: { type: 'string' } } },
      context_refs_json: [],
      evidence_refs_json: [],
      mandate_scopes_json: [],
      allowed_tools_json: ['task_result_create'],
      denied_tools_json: [],
      data_scopes_json: [],
      write_scopes_json: [],
      budget_json: { inputTokens: 1000, outputTokens: 500, toolCalls: 3, costMicros: 5000 },
      deadline_at: new Date(now.getTime() + 60 * 60 * 1000),
      root_delegation_id: fixture.delegationId,
      parent_delegation_id: null,
      delegation_depth: 1,
      idempotency_key: `work-gate-delegation-${fixture.delegationId}`,
      correlation_id: `work-gate-correlation-${fixture.delegationId}`,
      action_log_id: fixture.delegationActionLogId,
      origin_hat_id: fixture.hatId,
      origin_session_id: fixture.originSessionId,
      origin_run_id: fixture.originRunId,
      origin_step_id: fixture.originStepId,
      origin_tool_call_id: `delegation-tool-${fixture.delegationId}`,
      policy_evidence_json: { decision: 'allow', fixture: true },
      created_at: now,
    })
    .execute()

  await db
    .insertInto('task_result')
    .values({
      id: fixture.resultId,
      tenant_id: fixture.tenantId,
      task_id: fixture.workTaskId,
      subtask_id: null,
      result_type: 'markdown',
      title: 'Final delegated result',
      content: 'A final result exists; an explicit DOD assessment must cite it as evidence.',
      content_json: null,
      metadata_json: {},
      status: 'final',
      created_by_user_profile_id: null,
      created_by_agent_id: fixture.responsibleId,
      agent_session_id: fixture.sessionId,
      agent_session_run_id: fixture.runId,
      agent_session_step_id: fixture.stepId,
      created_at: now,
      updated_at: now,
      deleted_at: null,
    } as never)
    .execute()

  return fixture
}

async function seedWorkGateSubprocessBinding(
  db: Kysely<Database>,
  fixture: WorkGateFixture,
  options: { differentSourceStep?: boolean } = {}
): Promise<{ dispatchId: string; resultId: string; contentHash: string }> {
  const dispatchId = id()
  const resultId = id()
  const childSessionId = id()
  const pendingEventId = id()
  const now = new Date()
  const resultJson = { schema: 'sara.test-subprocess-result.v1', summary: 'verified result' }
  const contentHash = subprocessReviewedResultIdentity(resultJson).review_revision_hash
  const dispatchStepId = options.differentSourceStep ? id() : fixture.stepId
  const dispatchToolCallId = options.differentSourceStep
    ? `subprocess-source-tool-call-${dispatchId}`
    : fixture.toolCallId
  const subprocessRef = { ref_kind: 'subprocess', ref_id: dispatchId }
  const resultRef = { ref_kind: 'subprocess_result', ref_id: resultId }
  const taskResultEnvelope = {
    schema: 'sara.delegated-root-result-bindings.v2',
    tenant_id: fixture.tenantId,
    parent_task_id: fixture.workTaskId,
    parent_session_id: fixture.sessionId,
    parent_run_id: fixture.runId,
    parent_step_id: fixture.stepId,
    parent_tool_call_id: fixture.toolCallId,
    actor_employee_id: fixture.responsibleId,
    expected_session_version: 1,
    run_lease_owner: fixture.leaseOwner,
    run_lease_generation: 1,
    child_results: [],
    subprocess_results: [{ dispatch_id: dispatchId, result_id: resultId, content_hash: contentHash }],
  }

  if (options.differentSourceStep) {
    await seedStep(db, {
      tenantId: fixture.tenantId,
      sessionId: fixture.sessionId,
      runId: fixture.runId,
      id: dispatchStepId,
      index: 2,
      toolCallId: dispatchToolCallId,
      status: 'completed',
      completedAt: now,
    })
  }

  await db
    .insertInto('agent_session')
    .values({
      id: childSessionId,
      tenant_id: fixture.tenantId,
      session_type: 'task',
      source_entity_type: 'task',
      source_entity_id: dispatchId,
      agent_id: fixture.responsibleId,
      agent_loop_version: 'canonical',
      status: 'active',
      awaiting_input: false,
      lock_status: 'idle',
      session_version: 1,
      active_run_id: null,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()
  await db
    .insertInto('agent_subprocess_dispatch')
    .values({
      id: dispatchId,
      tenant_id: fixture.tenantId,
      owner_employee_id: fixture.responsibleId,
      root_session_id: fixture.sessionId,
      parent_session_id: fixture.sessionId,
      parent_run_id: fixture.runId,
      parent_step_id: dispatchStepId,
      parent_tool_call_id: dispatchToolCallId,
      child_session_id: childSessionId,
      objective: 'Return a verified fixture result.',
      expected_output_schema_json: { type: 'object' },
      context_refs_json: [],
      evidence_refs_json: [],
      allowed_tools_json: [],
      denied_tools_json: [],
      write_scope_json: { data_scopes: [], write_scopes: [] },
      budget_reserved_json: { input_tokens: 100, output_tokens: 100, tool_calls: 1, cost_micros: 100 },
      policy_snapshot_ref: 'policy:test:v1',
      idempotency_key: `work-gate-subprocess-${dispatchId}`,
      deadline_at: new Date(now.getTime() + 60_000),
      created_at: now,
    } as never)
    .execute()
  await db
    .insertInto('agent_subprocess_result')
    .values({
      id: resultId,
      tenant_id: fixture.tenantId,
      subprocess_id: dispatchId,
      terminal_status: 'completed',
      result_json: resultJson,
      evidence_refs_json: [],
      artifact_refs_json: [],
      created_refs_json: [],
      unresolved_json: [],
      next_actions_json: [],
      schema_valid: true,
      outbox_state: 'delivered',
      attempt: 1,
      next_attempt_at: now,
      lease_owner: null,
      lease_generation: 1,
      lease_until: null,
      blocked_reason: null,
      created_at: now,
      delivered_at: now,
    } as never)
    .execute()
  await db
    .insertInto('agent_session_pending_event')
    .values({
      id: pendingEventId,
      tenant_id: fixture.tenantId,
      session_id: fixture.sessionId,
      event_type: SUBPROCESS_RESULT_PENDING_EVENT_TYPE,
      dedupe_key: `subprocess.result:${resultId}`,
      merge_key: SUBPROCESS_RESULT_PENDING_EVENT_TYPE,
      event_payload: {
        subprocess_ref: subprocessRef,
        result_ref: resultRef,
        terminal_status: 'completed',
      },
      created_at: now,
      processed_at: now,
    } as never)
    .execute()
  await db
    .insertInto('agent_session_context_block')
    .values({
      id: resultId,
      tenant_id: fixture.tenantId,
      session_id: fixture.sessionId,
      block_type: SUBPROCESS_RESULT_CONTEXT_BLOCK_TYPE,
      generation: 0,
      content: JSON.stringify({
        schema: SUBPROCESS_RESULT_PENDING_INPUT_SCHEMA,
        subprocess_ref: subprocessRef,
        result_ref: resultRef,
        terminal_status: 'completed',
      }),
      metadata: {
        schema: SUBPROCESS_RESULT_PENDING_INPUT_SCHEMA,
        pending_event_id: pendingEventId,
        subprocess_ref: subprocessRef,
        result_ref: resultRef,
        terminal_status: 'completed',
      },
      created_at: now,
    } as never)
    .execute()
  await db
    .updateTable('task_result')
    .set({ metadata_json: { [DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY]: taskResultEnvelope } })
    .where('tenant_id', '=', fixture.tenantId)
    .where('id', '=', fixture.resultId)
    .execute()
  return { dispatchId, resultId, contentHash }
}

async function cleanupFixture(db: Kysely<Database>, fixture: WorkGateFixture): Promise<void> {
  await db.transaction().execute(async (trx) => {
    // The delegation contract is immutable in production. This bypass is limited to fixture rows
    // in the isolated V1 integration database, following the established delegation test pattern.
    await sql`SET LOCAL session_replication_role = replica`.execute(trx)
    await trx.deleteFrom('agent_subprocess_result').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('agent_subprocess_dispatch').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('agent_session_context_block').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('task_result').where('tenant_id', '=', fixture.tenantId).execute()
    await sql`DELETE FROM public.agent_work_delegation WHERE tenant_id = ${fixture.tenantId}`.execute(
      trx
    )
    await trx.deleteFrom('task_prompt_revision').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('task_subtask').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('task_comment').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('timeline_event').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('activity_events').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('audit_revisions').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('audit_activity').where('tenant_id', '=', fixture.tenantId).execute()
    await trx
      .deleteFrom('agent_session_pending_event')
      .where('tenant_id', '=', fixture.tenantId)
      .execute()
    await trx.deleteFrom('action_log').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('agent_session_step').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('agent_session_run').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('agent_session').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('task').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('agent').where('tenant_id', '=', fixture.tenantId).execute()
    await trx.deleteFrom('hats').where('tenant_id', '=', fixture.tenantId).execute()
    await trx
      .deleteFrom('tenant')
      .where('id', 'in', [fixture.tenantId, fixture.otherTenantId])
      .execute()
  })
}

async function workVersion(db: Kysely<Database>, fixture: WorkGateFixture): Promise<number> {
  const result = await sql<{ version: string }>`
    SELECT (extract(epoch FROM updated_at) * 1000000)::bigint::text AS version
      FROM public.task
     WHERE tenant_id = ${fixture.tenantId} AND id = ${fixture.workTaskId}
  `.execute(db)
  const version = Number(result.rows[0]?.version)
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new Error('Work Gate test fixture timestamp is outside the exact numeric version range.')
  }
  return version
}

function workIntent(
  fixture: WorkGateFixture,
  type: 'agent_coordination.work.complete' | 'agent_coordination.work.reopen',
  expectedWorkVersion: number,
  overrides: Partial<{
    tenantId: string
    actorEmployeeId: string
    runLeaseOwner: string
    runLeaseGeneration: number
  }> = {}
): CoreEngineWorkGateIntent {
  const command = {
    tenantId: overrides.tenantId ?? fixture.tenantId,
    actorEmployeeId: overrides.actorEmployeeId ?? fixture.responsibleId,
    activeHatId: fixture.hatId,
    sessionId: fixture.sessionId,
    expectedSessionVersion: 1,
    runId: fixture.runId,
    runLeaseOwner: overrides.runLeaseOwner ?? fixture.leaseOwner,
    runLeaseGeneration: overrides.runLeaseGeneration ?? 1,
    stepId: fixture.stepId,
    toolCallId: fixture.toolCallId,
    subprocessId: null,
    workRef: `task:${fixture.workTaskId}` as WorkGateRef,
    expectedWorkVersion,
  }
  if (type === 'agent_coordination.work.complete') return { type, command }
  return {
    type,
    command: {
      ...command,
      // These are reason identities (including the criterion ref), not evidence that the
      // criterion has been met. The adapter must still deny completion while evidence is absent.
      reasonRefs: [
        `delegation_dod:${fixture.delegationId}:0` as WorkGateRef,
        `result:${fixture.resultId}` as WorkGateRef,
      ].sort(),
    },
  }
}

function reviewRequestIntent(
  fixture: WorkGateFixture,
  expectedWorkVersion: number
): CoreEngineWorkGateIntent {
  const resultRef = `result:${fixture.resultId}` as WorkGateRef
  return {
    type: 'agent_coordination.review.request',
    command: {
      tenantId: fixture.tenantId,
      actorEmployeeId: fixture.responsibleId,
      activeHatId: fixture.hatId,
      sessionId: fixture.sessionId,
      expectedSessionVersion: 1,
      runId: fixture.runId,
      runLeaseOwner: fixture.leaseOwner,
      runLeaseGeneration: 1,
      stepId: fixture.stepId,
      toolCallId: fixture.toolCallId,
      subprocessId: null,
      workRef: `task:${fixture.workTaskId}` as WorkGateRef,
      expectedWorkVersion,
      reviewerEmployeeId: fixture.reviewerId,
      resultRefs: [resultRef],
      evidenceRefs: [],
      dodAssessments: [
        {
          criterionRef: `delegation_dod:${fixture.delegationId}:0` as WorkGateRef,
          outcome: 'satisfied',
          evidenceRefs: [resultRef],
        },
      ],
    },
  }
}

function reviewAcceptIntent(
  fixture: WorkGateFixture,
  reviewActionLogId: string,
  expectedWorkVersion: number
): CoreEngineWorkGateIntent {
  return {
    type: 'agent_coordination.review.accept',
    command: {
      tenantId: fixture.tenantId,
      actorEmployeeId: fixture.requesterId,
      activeHatId: fixture.hatId,
      sessionId: fixture.originSessionId,
      expectedSessionVersion: 1,
      runId: fixture.originRunId,
      runLeaseOwner: `origin-${fixture.leaseOwner}`,
      runLeaseGeneration: 1,
      stepId: fixture.originStepId,
      toolCallId: `delegation-tool-${fixture.delegationId}`,
      subprocessId: null,
      workRef: `task:${fixture.workTaskId}` as WorkGateRef,
      expectedWorkVersion,
      reviewRef: `review:${reviewActionLogId}` as WorkGateRef,
      expectedReviewVersion: 1,
    },
  }
}

function reviewDecisionIntent(
  fixture: WorkGateFixture,
  type: 'agent_coordination.review.reject' | 'agent_coordination.review.request_revision',
  reviewActionLogId: string,
  expectedWorkVersion: number
): CoreEngineWorkGateIntent {
  const command = {
    tenantId: fixture.tenantId,
    actorEmployeeId: fixture.reviewerId,
    activeHatId: fixture.hatId,
    sessionId: fixture.originSessionId,
    expectedSessionVersion: 1,
    runId: fixture.originRunId,
    runLeaseOwner: `origin-${fixture.leaseOwner}`,
    runLeaseGeneration: 1,
    stepId: fixture.originStepId,
    toolCallId: `delegation-tool-${fixture.delegationId}`,
    subprocessId: null,
    workRef: `task:${fixture.workTaskId}` as WorkGateRef,
    expectedWorkVersion,
    reviewRef: `review:${reviewActionLogId}` as WorkGateRef,
    expectedReviewVersion: 1,
  }
  const refs = [
    `delegation_dod:${fixture.delegationId}:0` as WorkGateRef,
    `result:${fixture.resultId}` as WorkGateRef,
  ].sort()
  return type === 'agent_coordination.review.reject'
    ? { type, command: { ...command, reasonRefs: refs } }
    : { type, command: { ...command, deficiencyRefs: refs } }
}

function execute(
  db: Kysely<Database>,
  fixture: WorkGateFixture,
  intent: CoreEngineWorkGateIntent,
  idFactory?: () => string
) {
  return runWithDatabaseTenantContext(
    { tenantId: fixture.tenantId, userId: null, tenantRole: 'admin', isPlatformAdmin: true },
    () =>
      executeCoreEngineWorkGateIntent({
        reviewPersistenceReady: true,
        statusPersistenceReady: true,
        transactionPort: new CoreEngineWorkGatePersistencePort(db),
        intent,
        ...(idFactory ? { idFactory } : {}),
      })
  )
}

async function actionCount(
  db: Kysely<Database>,
  fixture: WorkGateFixture,
  intent: CoreEngineWorkGateIntent
): Promise<number> {
  const result = await db
    .selectFrom('action_log')
    .select((eb) => eb.fn.countAll<number>().as('count'))
    .where('tenant_id', '=', fixture.tenantId)
    .where('source', '=', 'agent')
    .where('agent_id', '=', fixture.responsibleId)
    .where('idempotency_key', '=', coreEngineWorkGateIdempotencyKey(intent))
    .executeTakeFirstOrThrow()
  return Number(result.count)
}

async function reviewWakeEvents(db: Kysely<Database>, fixture: WorkGateFixture) {
  return db
    .selectFrom('agent_session_pending_event')
    .select(['id', 'session_id', 'event_type', 'dedupe_key', 'event_payload', 'processed_at'])
    .where('tenant_id', '=', fixture.tenantId)
    .where('event_type', 'in', [
      'team.review.requested',
      'team.review.accepted',
      'team.review.rejected',
      'team.review.revision_requested',
    ])
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute()
}

async function workCompletedWakeEvents(db: Kysely<Database>, fixture: WorkGateFixture) {
  return db
    .selectFrom('agent_session_pending_event')
    .select(['id', 'session_id', 'event_type', 'dedupe_key', 'event_payload', 'processed_at'])
    .where('tenant_id', '=', fixture.tenantId)
    .where('event_type', '=', 'team.work.completed')
    .orderBy('created_at', 'asc')
    .orderBy('id', 'asc')
    .execute()
}

async function taskState(db: Kysely<Database>, fixture: WorkGateFixture) {
  return db
    .selectFrom('task')
    .select(['status', sql<string>`updated_at::text`.as('updated_at_exact')])
    .where('tenant_id', '=', fixture.tenantId)
    .where('id', '=', fixture.workTaskId)
    .executeTakeFirstOrThrow()
}

describe('CoreEngine Work Gate persistence against Schema V1', () => {
  let db: Kysely<Database>
  const fixtures: WorkGateFixture[] = []

  beforeAll(async () => {
    db = createTestDb()
    await seedAuditPartitions(db)
  })

  afterAll(async () => {
    for (const fixture of fixtures) await cleanupFixture(db, fixture)
    await db.destroy()
  })

  it('denies completion without persisted criterion evidence and writes neither status nor action', async () => {
    const fixture = await seedFixture(db, 'in_progress')
    fixtures.push(fixture)
    const intent = workIntent(
      fixture,
      'agent_coordination.work.complete',
      await workVersion(db, fixture)
    )
    const before = await taskState(db, fixture)

    const result = await execute(db, fixture, intent)

    expect(result.status).toBe('blocked')
    if (result.status !== 'blocked') throw new Error('expected completion to fail closed')
    expect(result.blockingReasons).toContainEqual(
      expect.objectContaining({
        code: 'DEFINITION_OF_DONE_UNPROVEN',
        ref: `delegation_dod:${fixture.delegationId}:0`,
      })
    )
    expect(await taskState(db, fixture)).toEqual(before)
    expect(await actionCount(db, fixture, intent)).toBe(0)
  })

  it('returns typed delivery refusal without action or status writes when no reviewer session exists', async () => {
    const fixture = await seedFixture(db, 'in_progress', {
      assignedReviewer: true,
      distinctReviewer: true,
    })
    fixtures.push(fixture)
    const intent = reviewRequestIntent(fixture, await workVersion(db, fixture))
    const before = await taskState(db, fixture)

    const result = await execute(db, fixture, intent)

    expect(result).toMatchObject({ status: 'rejected', code: 'DELIVERY_TARGET_UNAVAILABLE' })
    expect(await taskState(db, fixture)).toEqual(before)
    expect(await actionCount(db, fixture, intent)).toBe(0)
    expect(await reviewWakeEvents(db, fixture)).toEqual([])
  })

  it('persists a complete DOD assessment and immutable result pin in the existing review action', async () => {
    const fixture = await seedFixture(db, 'in_progress', { assignedReviewer: true })
    fixtures.push(fixture)
    const intent = reviewRequestIntent(fixture, await workVersion(db, fixture))

    const result = await execute(db, fixture, intent)

    expect(result).toMatchObject({ status: 'accepted', action: 'review.request' })
    expect(await taskState(db, fixture)).toMatchObject({ status: 'review' })
    expect(await actionCount(db, fixture, intent)).toBe(1)

    if (result.status !== 'accepted') throw new Error('expected review request to persist')
    const row = await db
      .selectFrom('action_log')
      .select('result_json')
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', result.actionLogId)
      .executeTakeFirstOrThrow()
    const action = (row.result_json as any).work_gate_authority.action
    const resultRef = `result:${fixture.resultId}`
    expect(action.plan.snapshot.dodAssessments).toEqual([
      {
        criterionRef: `delegation_dod:${fixture.delegationId}:0`,
        outcome: 'satisfied',
        evidenceRefs: [resultRef],
      },
    ])
    expect(action.plan.snapshot.childResultBindings).toEqual([])
    expect(action.resultContentHashes).toEqual([
      { resultRef, contentHash: expect.stringMatching(/^[a-f0-9]{64}$/) },
    ])
    const requestWakes = await reviewWakeEvents(db, fixture)
    expect(requestWakes).toHaveLength(1)
    expect(requestWakes[0]).toMatchObject({
      session_id: fixture.originSessionId,
      event_type: 'team.review.requested',
      dedupe_key: `coreengine.work-gate-review:${result.actionLogId}:${fixture.originSessionId}`,
      event_payload: {
        schema: 'sara.team-review-action.v1',
        status_key: 'review',
        action_log_id: result.actionLogId,
        request_action_log_id: result.actionLogId,
        work_ref: { ref_kind: 'task', ref_id: fixture.workTaskId },
        review_ref: { ref_kind: 'team_review', ref_id: result.actionLogId },
        review_version: 1,
        review_state: 'requested',
        review_snapshot_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
        result_content_hashes: [
          {
            result_ref: { ref_kind: 'task_result', ref_id: fixture.resultId },
            content_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
          },
        ],
        recipient_roles: ['reviewer'],
        session_wake_cause: {
          schema: 'sara.session-wake-cause.v1',
          cause_id: requestWakes[0]!.id,
          tenant_id: fixture.tenantId,
          session_id: fixture.originSessionId,
          reason: 'coreengine.work_gate.team.review.requested',
        },
      },
      processed_at: null,
    })

    await expect(execute(db, fixture, intent)).resolves.toMatchObject({
      status: 'duplicate',
      actionLogId: result.actionLogId,
    })
    expect(await actionCount(db, fixture, intent)).toBe(1)
    expect(await reviewWakeEvents(db, fixture)).toHaveLength(1)
  })

  it('projects exact DOD, result hashes, and current review pins only to authorized delegation roles', async () => {
    const fixture = await seedFixture(db, 'in_progress', { assignedReviewer: true })
    fixtures.push(fixture)
    const requestIntent = reviewRequestIntent(fixture, await workVersion(db, fixture))
    const requested = await execute(db, fixture, requestIntent)
    expect(requested).toMatchObject({ status: 'accepted', action: 'review.request' })
    if (requested.status !== 'accepted') throw new Error('expected a persisted current review')

    const responsibleContext = await loadCoreEngineDelegationContextProjection(db, {
      tenantId: fixture.tenantId,
      taskId: fixture.workTaskId,
      parentTaskId: fixture.parentTaskId,
      assignedAgentId: fixture.responsibleId,
      agentId: fixture.responsibleId,
      updatedAtExact: null,
    })
    expect(responsibleContext).toMatchObject({
      status: 'available',
      incoming: {
        delegationRef: `delegation:${fixture.delegationId}`,
        taskRef: `task:${fixture.workTaskId}`,
        roles: ['responsible'],
        definitionOfDone: [
          {
            ref: `delegation_dod:${fixture.delegationId}:0`,
            text: 'Return a concise written result.',
          },
        ],
        currentResult: {
          ref: `result:${fixture.resultId}`,
          contentHash: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
        review: { status: 'current', version: 1, state: 'requested' },
      },
      related: [],
    })
    expect(JSON.stringify(responsibleContext)).not.toContain(
      'A final result exists; an explicit DOD assessment must cite it as evidence.'
    )

    const requesterContext = await loadCoreEngineDelegationContextProjection(db, {
      tenantId: fixture.tenantId,
      taskId: fixture.parentTaskId,
      parentTaskId: null,
      assignedAgentId: fixture.requesterId,
      agentId: fixture.requesterId,
      updatedAtExact: null,
    })
    expect(requesterContext).toMatchObject({
      status: 'available',
      incoming: null,
      related: [
        {
          delegationRef: `delegation:${fixture.delegationId}`,
          taskRef: `task:${fixture.workTaskId}`,
          roles: expect.arrayContaining(['requester', 'response_owner', 'reviewer']),
          definitionOfDone: [
            {
              ref: `delegation_dod:${fixture.delegationId}:0`,
              text: 'Return a concise written result.',
            },
          ],
          currentResult: {
            ref: `result:${fixture.resultId}`,
            contentHash: expect.stringMatching(/^[a-f0-9]{64}$/),
          },
          review: {
            status: 'current',
            ref: `review:${requested.actionLogId}`,
            version: 1,
            state: 'requested',
          },
        },
      ],
    })

    const unrelatedContext = await loadCoreEngineDelegationContextProjection(db, {
      tenantId: fixture.tenantId,
      taskId: fixture.parentTaskId,
      parentTaskId: null,
      assignedAgentId: fixture.requesterId,
      agentId: id(),
      updatedAtExact: null,
    })
    expect(unrelatedContext).toEqual({ status: 'not_applicable' })
  })

  it('keeps an accepted review current while Task stays in review, then completes through work.complete', async () => {
    const fixture = await seedFixture(db, 'in_progress', { assignedReviewer: true })
    fixtures.push(fixture)
    const requested = await execute(
      db,
      fixture,
      reviewRequestIntent(fixture, await workVersion(db, fixture))
    )
    expect(requested).toMatchObject({ status: 'accepted', action: 'review.request' })
    if (requested.status !== 'accepted') throw new Error('expected the ReviewRequest to persist')
    expect(await taskState(db, fixture)).toMatchObject({ status: 'review' })

    await db
      .updateTable('agent_session_step')
      .set({ status: 'running', completed_at: null })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.originStepId)
      .execute()
    const acceptedIntent = reviewAcceptIntent(
      fixture,
      requested.actionLogId,
      await workVersion(db, fixture)
    )
    const accepted = await execute(db, fixture, acceptedIntent)
    expect(accepted).toMatchObject({ status: 'accepted', action: 'review.accept' })
    expect(await taskState(db, fixture)).toMatchObject({ status: 'review' })
    const acceptedWakes = (await reviewWakeEvents(db, fixture)).filter(
      (wake) => wake.event_type === 'team.review.accepted'
    )
    const requestWakePayload = (await reviewWakeEvents(db, fixture)).find(
      (wake) => wake.event_type === 'team.review.requested'
    )?.event_payload as Record<string, any>
    expect(acceptedWakes.map((wake) => wake.session_id).sort()).toEqual(
      [fixture.originSessionId, fixture.sessionId].sort()
    )
    expect(
      acceptedWakes.map((wake) => (wake.event_payload as any).recipient_roles[0] as string).sort()
    ).toEqual(['responsible', 'response_owner'])
    for (const wake of acceptedWakes) {
      expect(wake.event_payload).toMatchObject({
        action_log_id: accepted.actionLogId,
        request_action_log_id: requested.actionLogId,
        review_ref: { ref_kind: 'team_review', ref_id: requested.actionLogId },
        review_version: 2,
        review_state: 'accepted',
        review_snapshot_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
        result_content_hashes: requestWakePayload.result_content_hashes,
      })
      expect((wake.event_payload as any).review_snapshot_hash).not.toBe(
        requestWakePayload.review_snapshot_hash
      )
    }
    await expect(execute(db, fixture, acceptedIntent)).resolves.toMatchObject({
      status: 'duplicate',
      actionLogId: accepted.actionLogId,
    })
    expect(
      (await reviewWakeEvents(db, fixture)).filter(
        (wake) => wake.event_type === 'team.review.accepted'
      )
    ).toHaveLength(2)

    const acceptedReviewContext = await loadCoreEngineDelegationContextProjection(db, {
      tenantId: fixture.tenantId,
      taskId: fixture.workTaskId,
      parentTaskId: fixture.parentTaskId,
      assignedAgentId: fixture.responsibleId,
      agentId: fixture.requesterId,
      updatedAtExact: null,
    })
    expect(acceptedReviewContext).toMatchObject({
      status: 'available',
      incoming: { review: { status: 'current', state: 'accepted', version: 2 } },
    })

    const completionIntent = workIntent(
      fixture,
      'agent_coordination.work.complete',
      await workVersion(db, fixture)
    )
    const resultAvailableBefore = await db
      .selectFrom('agent_session_pending_event')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('tenant_id', '=', fixture.tenantId)
      .where('event_type', '=', 'employee_delegation.task_result_available')
      .executeTakeFirstOrThrow()
    const completed = await execute(db, fixture, completionIntent)
    expect(completed).toMatchObject({ status: 'accepted', action: 'work.complete' })
    if (completed.status !== 'accepted') throw new Error('expected completion to persist')
    expect(await taskState(db, fixture)).toMatchObject({ status: 'done' })
    expect(
      await db
        .selectFrom('task')
        .select('status')
        .where('tenant_id', '=', fixture.tenantId)
        .where('id', '=', fixture.parentTaskId)
        .executeTakeFirstOrThrow()
    ).toMatchObject({ status: 'in_progress' })
    expect(await actionCount(db, fixture, completionIntent)).toBe(1)

    const completionWakes = await workCompletedWakeEvents(db, fixture)
    expect(completionWakes).toHaveLength(1)
    expect(completionWakes[0]).toMatchObject({
      session_id: fixture.originSessionId,
      event_type: 'team.work.completed',
      dedupe_key: `coreengine.work-gate-complete:${completed.actionLogId}:${fixture.originSessionId}`,
      event_payload: {
        schema: 'sara.team-work-completed.v1',
        status_key: 'done',
        action_log_id: completed.actionLogId,
        recipient_role: 'response_owner',
        delegation_ref: { ref_kind: 'work_delegation', ref_id: fixture.delegationId },
        work_ref: { ref_kind: 'task', ref_id: fixture.workTaskId },
        parent_work_ref: { ref_kind: 'task', ref_id: fixture.parentTaskId },
        result_ref: { ref_kind: 'task_result', ref_id: fixture.resultId },
        result_content_hash: requestWakePayload.result_content_hashes[0]?.content_hash,
        review_binding: {
          review_ref: { ref_kind: 'team_review', ref_id: requested.actionLogId },
          review_version: 2,
          review_state: 'accepted',
          review_snapshot_hash: (acceptedWakes[0]!.event_payload as any).review_snapshot_hash,
        },
        session_wake_cause: {
          schema: 'sara.session-wake-cause.v1',
          cause_id: completionWakes[0]!.id,
          tenant_id: fixture.tenantId,
          session_id: fixture.originSessionId,
          source_run_id: fixture.runId,
          reason: 'coreengine.work_gate.team.work.completed',
        },
      },
      processed_at: null,
    })

    await expect(execute(db, fixture, completionIntent)).resolves.toMatchObject({
      status: 'duplicate',
      actionLogId: completed.actionLogId,
    })
    expect(await workCompletedWakeEvents(db, fixture)).toHaveLength(1)
    const resultAvailableAfter = await db
      .selectFrom('agent_session_pending_event')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('tenant_id', '=', fixture.tenantId)
      .where('event_type', '=', 'employee_delegation.task_result_available')
      .executeTakeFirstOrThrow()
    expect(Number(resultAvailableAfter.count)).toBe(Number(resultAvailableBefore.count))

    const completedReviewContext = await loadCoreEngineDelegationContextProjection(db, {
      tenantId: fixture.tenantId,
      taskId: fixture.workTaskId,
      parentTaskId: fixture.parentTaskId,
      assignedAgentId: fixture.responsibleId,
      agentId: fixture.requesterId,
      updatedAtExact: null,
    })
    expect(completedReviewContext).toMatchObject({
      status: 'available',
      incoming: { review: { status: 'current', state: 'accepted', version: 2 } },
    })
  })

  it('binds subprocess pins to the review source session and rejects metadata-only pin drift', async () => {
    const fixture = await seedFixture(db, 'in_progress', { assignedReviewer: true })
    fixtures.push(fixture)
    const subprocess = await seedWorkGateSubprocessBinding(db, fixture, {
      differentSourceStep: true,
    })
    const requestIntent = reviewRequestIntent(fixture, await workVersion(db, fixture))
    const requested = await execute(db, fixture, requestIntent)
    expect(requested).toMatchObject({ status: 'accepted', action: 'review.request' })
    if (requested.status !== 'accepted') throw new Error('expected the ReviewRequest to persist')
    await expect(
      loadCoreEngineWorkGateReviewProjection(db, {
        tenantId: fixture.tenantId,
        taskId: fixture.workTaskId,
      })
    ).resolves.toMatchObject({ available: true, current: true })

    const requestRow = await db
      .selectFrom('action_log')
      .select('result_json')
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', requested.actionLogId)
      .executeTakeFirstOrThrow()
    const requestAction = (requestRow.result_json as any).work_gate_authority.action
    expect(requestAction.plan.snapshot).toMatchObject({
      subprocessParentSessionId: fixture.sessionId,
      subprocessResultBindings: [
        {
          subprocessRef: `subprocess:${subprocess.dispatchId}`,
          resultRef: `subprocess_result:${subprocess.resultId}`,
          contentHash: subprocess.contentHash,
        },
      ],
    })
    await expect(execute(db, fixture, requestIntent)).resolves.toMatchObject({
      status: 'duplicate',
      actionLogId: requested.actionLogId,
    })
    const reviewerContext = await loadCoreEngineDelegationContextProjection(db, {
      tenantId: fixture.tenantId,
      taskId: fixture.workTaskId,
      parentTaskId: fixture.parentTaskId,
      assignedAgentId: fixture.responsibleId,
      agentId: fixture.reviewerId,
      updatedAtExact: null,
    })
    expect(reviewerContext).toMatchObject({
      status: 'available',
      incoming: {
        roles: expect.arrayContaining(['reviewer']),
        subprocessResultBindings: {
          status: 'available',
          items: [
            {
              subprocessRef: `subprocess:${subprocess.dispatchId}`,
              resultRef: `subprocess_result:${subprocess.resultId}`,
              contentHash: subprocess.contentHash,
            },
          ],
        },
      },
    })

    const beforeResult = await db
      .selectFrom('task_result')
      .selectAll()
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.resultId)
      .executeTakeFirstOrThrow()
    const beforeContentHash = taskResultContentHash(
      'task_result',
      beforeResult as unknown as Record<string, unknown>
    )
    const changedEnvelope = {
      ...(beforeResult.metadata_json as Record<string, any>)[
        DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY
      ],
      subprocess_results: [
        {
          dispatch_id: subprocess.dispatchId,
          result_id: subprocess.resultId,
          content_hash: `sha256:${'0'.repeat(64)}`,
        },
      ],
    }
    await db
      .updateTable('task_result')
      .set({
        metadata_json: { [DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY]: changedEnvelope },
      })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.resultId)
      .execute()
    const afterResult = await db
      .selectFrom('task_result')
      .selectAll()
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.resultId)
      .executeTakeFirstOrThrow()
    expect(
      taskResultContentHash('task_result', afterResult as unknown as Record<string, unknown>)
    ).toBe(beforeContentHash)
    await expect(
      loadCoreEngineWorkGateReviewProjection(db, {
        tenantId: fixture.tenantId,
        taskId: fixture.workTaskId,
      })
    ).resolves.toMatchObject({ available: true, current: false })

    await db
      .updateTable('task_result')
      .set({ metadata_json: {} })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.resultId)
      .execute()
    await expect(
      loadCoreEngineWorkGateReviewProjection(db, {
        tenantId: fixture.tenantId,
        taskId: fixture.workTaskId,
      })
    ).resolves.toMatchObject({ available: true, current: false })

    await db
      .updateTable('agent_session_step')
      .set({ status: 'running', completed_at: null })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.originStepId)
      .execute()
    const accepted = await execute(
      db,
      fixture,
      reviewAcceptIntent(fixture, requested.actionLogId, await workVersion(db, fixture))
    )
    expect(accepted).toMatchObject({ status: 'rejected', code: 'WORK_GATE_STATE_CONFLICT' })
    expect(await taskState(db, fixture)).toMatchObject({ status: 'review' })
  })

  it('keeps DOD pins current when lexical criterion refs sort differently from their source indexes', async () => {
    const criteria = Array.from({ length: 11 }, (_, index) => `Definition criterion ${index}`)
    const fixture = await seedFixture(db, 'in_progress', {
      assignedReviewer: true,
      definitionOfDone: criteria,
    })
    fixtures.push(fixture)
    const requestIntent = reviewRequestIntent(fixture, await workVersion(db, fixture)) as any
    requestIntent.command.dodAssessments = criteria.map((_criterion, index) => ({
      criterionRef: `delegation_dod:${fixture.delegationId}:${index}`,
      outcome: 'satisfied',
      evidenceRefs: [`result:${fixture.resultId}`],
    }))
    const requested = await execute(db, fixture, requestIntent)
    expect(requested).toMatchObject({ status: 'accepted', action: 'review.request' })
    if (requested.status !== 'accepted') throw new Error('expected the ReviewRequest to persist')

    await db
      .updateTable('agent_session_step')
      .set({ status: 'running', completed_at: null })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.originStepId)
      .execute()
    const accepted = await execute(
      db,
      fixture,
      reviewAcceptIntent(fixture, requested.actionLogId, await workVersion(db, fixture))
    )
    expect(accepted).toMatchObject({ status: 'accepted', action: 'review.accept' })
    await expect(
      loadCoreEngineWorkGateReviewProjection(db, {
        tenantId: fixture.tenantId,
        taskId: fixture.workTaskId,
      })
    ).resolves.toMatchObject({ available: true, current: true, review: { state: 'accepted' } })
  })

  it('uses a verified parent result envelope as ultimate-root child incorporation evidence', async () => {
    const fixture = await seedFixture(db, 'done')
    fixtures.push(fixture)
    const now = new Date()
    const parentResultId = id()
    const parentResultStepId = id()
    const parentResultToolCallId = `root-result-${id()}`
    const childResult = await db
      .selectFrom('task_result')
      .selectAll()
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.resultId)
      .executeTakeFirstOrThrow()
    const childContentHash = taskResultContentHash(
      'task_result',
      childResult as unknown as Record<string, unknown>
    )
    const envelope = {
      schema: 'sara.delegated-root-result-bindings.v2',
      tenant_id: fixture.tenantId,
      parent_task_id: fixture.parentTaskId,
      parent_session_id: fixture.originSessionId,
      parent_run_id: fixture.originRunId,
      parent_step_id: parentResultStepId,
      parent_tool_call_id: parentResultToolCallId,
      actor_employee_id: fixture.requesterId,
      expected_session_version: 1,
      run_lease_owner: `origin-${fixture.leaseOwner}`,
      run_lease_generation: 1,
      child_results: [
        {
          delegation_id: fixture.delegationId,
          child_task_id: fixture.workTaskId,
          result_id: fixture.resultId,
          content_hash: childContentHash,
        },
      ],
      subprocess_results: [],
    }
    await seedStep(db, {
      tenantId: fixture.tenantId,
      sessionId: fixture.originSessionId,
      runId: fixture.originRunId,
      id: parentResultStepId,
      index: 2,
      toolCallId: parentResultToolCallId,
      status: 'completed',
      completedAt: now,
    })
    await db
      .insertInto('agent_session_pending_event')
      .values({
        id: id(),
        tenant_id: fixture.tenantId,
        session_id: fixture.originSessionId,
        event_type: 'employee_delegation.task_result_available',
        dedupe_key: `employee-delegation.task-result:${fixture.delegationId}:${fixture.resultId}`,
        merge_key: 'employee_delegation.task_result_available',
        event_payload: {
          schema: 'sara.employee-delegation-task-result.v1',
          source_label: 'task_result.final',
          tenant_id: fixture.tenantId,
          delegation_id: fixture.delegationId,
          parent_task_id: fixture.parentTaskId,
          parent_session_id: fixture.originSessionId,
          delegated_task_id: fixture.workTaskId,
          requester_employee_id: fixture.requesterId,
          response_owner_employee_id: fixture.requesterId,
          reviewer_employee_id: null,
          task_result: {
            id: childResult.id,
            task_id: childResult.task_id,
            tenant_id: childResult.tenant_id,
            title: childResult.title,
            content: childResult.content,
            content_json: childResult.content_json,
            status: childResult.status,
            deleted_at: childResult.deleted_at,
          },
        },
        created_at: now,
        processed_at: now,
      } as never)
      .execute()
    await db
      .insertInto('task_result')
      .values({
        id: parentResultId,
        tenant_id: fixture.tenantId,
        task_id: fixture.parentTaskId,
        subtask_id: null,
        result_type: 'markdown',
        title: 'Parent result incorporating its child',
        content: 'The child result is bound in the metadata envelope.',
        content_json: null,
        metadata_json: { [DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY]: envelope },
        status: 'final',
        created_by_user_profile_id: null,
        created_by_agent_id: fixture.requesterId,
        agent_session_id: fixture.originSessionId,
        agent_session_run_id: fixture.originRunId,
        agent_session_step_id: parentResultStepId,
        created_at: now,
        updated_at: now,
        deleted_at: null,
      } as never)
      .execute()

    const readinessInput = {
      tenantId: fixture.tenantId,
      taskId: fixture.parentTaskId,
      sessionId: fixture.originSessionId,
      actorEmployeeId: fixture.requesterId,
      sessionVersion: 1,
      runId: fixture.originRunId,
      runLeaseOwner: `origin-${fixture.leaseOwner}`,
      runLeaseGeneration: 1,
    }
    const ready = await loadCoreEngineTaskSessionWorkGateReadiness(db, readinessInput)
    expect(ready).toMatchObject({
      status: 'available',
      scope: 'task_session',
      taskStatus: 'in_progress',
      completionInput: {
        children: [
          {
            kind: 'delegation',
            ref: `delegation:${fixture.delegationId}`,
            resultRef: `result:${fixture.resultId}`,
            resultDelivered: true,
            incorporationEvidenceRefs: [`result:${parentResultId}`],
          },
        ],
      },
    })

    await db
      .updateTable('task_result')
      .set({
        metadata_json: {
          [DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY]: {
            ...envelope,
            child_results: [
              {
                ...envelope.child_results[0],
                content_hash: '0'.repeat(64),
              },
            ],
          },
        },
      })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', parentResultId)
      .execute()
    const stale = await loadCoreEngineTaskSessionWorkGateReadiness(db, readinessInput)
    expect(stale).toMatchObject({
      status: 'available',
      completionInput: {
        children: [
          {
            ref: `delegation:${fixture.delegationId}`,
            incorporationEvidenceRefs: [],
          },
        ],
      },
    })
  })

  it('refuses completion without its exact persisted parent session before any action or Task write', async () => {
    const fixture = await seedFixture(db, 'in_progress', { assignedReviewer: true })
    fixtures.push(fixture)
    const requested = await execute(
      db,
      fixture,
      reviewRequestIntent(fixture, await workVersion(db, fixture))
    )
    expect(requested).toMatchObject({ status: 'accepted', action: 'review.request' })
    if (requested.status !== 'accepted') throw new Error('expected the ReviewRequest to persist')

    await db
      .updateTable('agent_session_step')
      .set({ status: 'running', completed_at: null })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.originStepId)
      .execute()
    const accepted = await execute(
      db,
      fixture,
      reviewAcceptIntent(fixture, requested.actionLogId, await workVersion(db, fixture))
    )
    expect(accepted).toMatchObject({ status: 'accepted', action: 'review.accept' })

    // The delegation's origin session is immutable in production; this fixture-only change makes
    // the exact response-owner binding unavailable after completion authorization is otherwise met.
    await db
      .updateTable('agent_session')
      .set({ source_entity_id: fixture.workTaskId })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.originSessionId)
      .execute()

    const completionIntent = workIntent(
      fixture,
      'agent_coordination.work.complete',
      await workVersion(db, fixture)
    )
    const before = await taskState(db, fixture)
    const result = await execute(db, fixture, completionIntent)

    expect(result).toMatchObject({ status: 'rejected', code: 'DELIVERY_TARGET_UNAVAILABLE' })
    expect(await taskState(db, fixture)).toEqual(before)
    expect(await actionCount(db, fixture, completionIntent)).toBe(0)
    expect(await workCompletedWakeEvents(db, fixture)).toEqual([])
  })

  it('routes revision requests to the responsible Task session with the exact persisted review identity', async () => {
    const fixture = await seedFixture(db, 'in_progress', { assignedReviewer: true })
    fixtures.push(fixture)
    const requested = await execute(
      db,
      fixture,
      reviewRequestIntent(fixture, await workVersion(db, fixture))
    )
    expect(requested).toMatchObject({ status: 'accepted', action: 'review.request' })
    if (requested.status !== 'accepted') throw new Error('expected ReviewRequest to persist')

    await db
      .updateTable('agent_session_step')
      .set({ status: 'running', completed_at: null })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.originStepId)
      .execute()
    const revisionIntent = reviewDecisionIntent(
      fixture,
      'agent_coordination.review.request_revision',
      requested.actionLogId,
      await workVersion(db, fixture)
    )
    const revision = await execute(db, fixture, revisionIntent)

    expect(revision).toMatchObject({ status: 'accepted', action: 'review.request_revision' })
    expect(await taskState(db, fixture)).toMatchObject({ status: 'in_progress' })
    const wake = (await reviewWakeEvents(db, fixture)).find(
      (candidate) => candidate.event_type === 'team.review.revision_requested'
    )
    const requestWakePayload = (await reviewWakeEvents(db, fixture)).find(
      (candidate) => candidate.event_type === 'team.review.requested'
    )?.event_payload as Record<string, any>
    expect(wake).toMatchObject({
      session_id: fixture.sessionId,
      event_payload: {
        status_key: 'in_progress',
        action_log_id: revision.status === 'accepted' ? revision.actionLogId : undefined,
        request_action_log_id: requested.actionLogId,
        review_ref: { ref_kind: 'team_review', ref_id: requested.actionLogId },
        review_version: 2,
        review_state: 'revision_requested',
        review_snapshot_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
        result_content_hashes: requestWakePayload.result_content_hashes,
        recipient_roles: ['responsible'],
      },
    })
    expect((wake?.event_payload as any).review_snapshot_hash).not.toBe(
      requestWakePayload.review_snapshot_hash
    )
  })

  it('routes a distinct review rejection to the responsible Task session without calling it a revision', async () => {
    const fixture = await seedFixture(db, 'in_progress', { assignedReviewer: true })
    fixtures.push(fixture)
    const requested = await execute(
      db,
      fixture,
      reviewRequestIntent(fixture, await workVersion(db, fixture))
    )
    expect(requested).toMatchObject({ status: 'accepted', action: 'review.request' })
    if (requested.status !== 'accepted') throw new Error('expected ReviewRequest to persist')

    await db
      .updateTable('agent_session_step')
      .set({ status: 'running', completed_at: null })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.originStepId)
      .execute()
    const rejectIntent = reviewDecisionIntent(
      fixture,
      'agent_coordination.review.reject',
      requested.actionLogId,
      await workVersion(db, fixture)
    )
    const rejected = await execute(db, fixture, rejectIntent)

    expect(rejected).toMatchObject({ status: 'accepted', action: 'review.reject' })
    expect(await taskState(db, fixture)).toMatchObject({ status: 'in_progress' })
    const wake = (await reviewWakeEvents(db, fixture)).find(
      (candidate) => candidate.event_type === 'team.review.rejected'
    )
    const requestWakePayload = (await reviewWakeEvents(db, fixture)).find(
      (candidate) => candidate.event_type === 'team.review.requested'
    )?.event_payload as Record<string, any>
    expect(wake).toMatchObject({
      session_id: fixture.sessionId,
      event_payload: {
        status_key: 'in_progress',
        action_log_id: rejected.status === 'accepted' ? rejected.actionLogId : undefined,
        request_action_log_id: requested.actionLogId,
        review_ref: { ref_kind: 'team_review', ref_id: requested.actionLogId },
        review_version: 2,
        review_state: 'rejected',
        review_snapshot_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
        result_content_hashes: requestWakePayload.result_content_hashes,
        recipient_roles: ['responsible'],
      },
    })
    expect((wake?.event_payload as any).review_snapshot_hash).not.toBe(
      requestWakePayload.review_snapshot_hash
    )
    expect(wake?.event_type).not.toBe('team.review.revision_requested')
  })

  it('does not project a stale persisted Review as the current actionable review', async () => {
    const fixture = await seedFixture(db, 'in_progress', { assignedReviewer: true })
    fixtures.push(fixture)
    const requestIntent = reviewRequestIntent(fixture, await workVersion(db, fixture))
    const requested = await execute(db, fixture, requestIntent)
    expect(requested).toMatchObject({ status: 'accepted', action: 'review.request' })
    if (requested.status !== 'accepted') throw new Error('expected the ReviewRequest to persist')

    await db
      .updateTable('agent_session_step')
      .set({ status: 'running', completed_at: null })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.originStepId)
      .execute()
    const accepted = await execute(
      db,
      fixture,
      reviewAcceptIntent(fixture, requested.actionLogId, await workVersion(db, fixture))
    )
    expect(accepted).toMatchObject({ status: 'accepted', action: 'review.accept' })

    await db
      .updateTable('task_result')
      .set({ content: 'Result content changed after the review request.' })
      .where('tenant_id', '=', fixture.tenantId)
      .where('id', '=', fixture.resultId)
      .execute()

    const completionIntent = workIntent(
      fixture,
      'agent_coordination.work.complete',
      await workVersion(db, fixture)
    )
    const completion = await execute(db, fixture, completionIntent)
    expect(completion).toMatchObject({ status: 'blocked', code: 'COMPLETION_BLOCKED' })
    if (completion.status !== 'blocked')
      throw new Error('expected stale review hashes to block completion')
    expect(completion.blockingReasons).toContainEqual(
      expect.objectContaining({ code: 'REQUIRED_REVIEW_OPEN' })
    )
    expect(await taskState(db, fixture)).toMatchObject({ status: 'review' })
    expect(await actionCount(db, fixture, completionIntent)).toBe(0)

    const context = await loadCoreEngineDelegationContextProjection(db, {
      tenantId: fixture.tenantId,
      taskId: fixture.parentTaskId,
      parentTaskId: null,
      assignedAgentId: fixture.requesterId,
      agentId: fixture.requesterId,
      updatedAtExact: null,
    })
    expect(context).toMatchObject({
      status: 'available',
      related: [
        {
          review: { status: 'stale' },
        },
      ],
    })
    expect(JSON.stringify(context)).not.toContain('reviewRef')
  })

  it('rejects foreign and stolen runtime pins, then atomically reopens and deduplicates an exact replay', async () => {
    const fixture = await seedFixture(db, 'done')
    fixtures.push(fixture)
    const version = await workVersion(db, fixture)
    const intent = workIntent(fixture, 'agent_coordination.work.reopen', version)
    const before = await taskState(db, fixture)

    const foreignTenant = workIntent(fixture, 'agent_coordination.work.reopen', version, {
      tenantId: fixture.otherTenantId,
    })
    const foreignResult = await execute(db, fixture, foreignTenant)
    expect(foreignResult.status).toBe('rejected')
    expect(await taskState(db, fixture)).toEqual(before)

    const wrongActor = workIntent(fixture, 'agent_coordination.work.reopen', version, {
      actorEmployeeId: fixture.requesterId,
    })
    const wrongActorResult = await execute(db, fixture, wrongActor)
    expect(wrongActorResult.status).toBe('rejected')
    expect(await taskState(db, fixture)).toEqual(before)

    const stolenLease = workIntent(fixture, 'agent_coordination.work.reopen', version, {
      runLeaseGeneration: 2,
    })
    const stolenResult = await execute(db, fixture, stolenLease)
    expect(stolenResult.status).toBe('rejected')
    expect(await taskState(db, fixture)).toEqual(before)

    const accepted = await execute(db, fixture, intent)
    expect(accepted).toMatchObject({ status: 'accepted', action: 'work.reopen' })
    expect(await taskState(db, fixture)).toMatchObject({ status: 'in_progress' })

    const replay = await execute(db, fixture, intent)
    expect(replay).toMatchObject({
      status: 'duplicate',
      actionLogId: accepted.status === 'accepted' ? accepted.actionLogId : undefined,
    })
    expect(await actionCount(db, fixture, intent)).toBe(1)
  })

  it('rolls back the Task transition when the same transaction cannot insert its action journal row', async () => {
    const fixture = await seedFixture(db, 'done')
    fixtures.push(fixture)
    const intent = workIntent(
      fixture,
      'agent_coordination.work.reopen',
      await workVersion(db, fixture)
    )
    const before = await taskState(db, fixture)

    await expect(
      execute(db, fixture, intent, () => fixture.delegationActionLogId)
    ).rejects.toBeTruthy()

    expect(await taskState(db, fixture)).toEqual(before)
    expect(await actionCount(db, fixture, intent)).toBe(0)
  })

  it('serializes concurrent identical mutations to one winner and one durable journal action', async () => {
    const fixture = await seedFixture(db, 'done')
    fixtures.push(fixture)
    const intent = workIntent(
      fixture,
      'agent_coordination.work.reopen',
      await workVersion(db, fixture)
    )

    const results = await Promise.all([execute(db, fixture, intent), execute(db, fixture, intent)])

    expect(results.map((result) => result.status).sort()).toEqual(['accepted', 'duplicate'])
    expect(await taskState(db, fixture)).toMatchObject({ status: 'in_progress' })
    expect(await actionCount(db, fixture, intent)).toBe(1)
    expect(await execute(db, fixture, intent)).toMatchObject({ status: 'duplicate' })
  })
})
