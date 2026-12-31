import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { sql, type Kysely } from 'kysely'

// Schema V1 pre-provisions the audit partitions as the test administrator. Keep the real audit
// writes, but do not ask the restricted app-role fixture to run partition-maintenance DDL.
vi.mock('../../../../jobs/logMaintenanceJob', () => ({
  logMaintenanceJob: { ensureCurrentPartitions: async () => ({ partitionsCreated: 0 }) },
}))

import { generatePublicId } from '../../../../artifacts/public-id'
import { CanonicalArtifactService } from '../../../../artifacts/service'
import type { ArtifactDatabase } from '../../../../artifacts/types'
import type { Database } from '../../../../config/database'
import {
  cleanupTenant,
  createTenantContextTestDb,
  createTestDb,
  ensureTenant,
  id,
} from '../../../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../../../../services/DatabaseTenantContext'
import { executeCanonicalAgentTool, type CanonicalAgentExecutorInput } from './index'
import { contentHash } from './agentContentProof'
import { deliverFinalDelegatedTaskResultInTransaction } from '../../../../coordination/delegation/resultDelivery'
import { DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY } from '../../../../coordination/delegation/reporting'
import { subprocessReviewedResultIdentity } from '../../subprocess/result'
import {
  SUBPROCESS_RESULT_CONTEXT_BLOCK_TYPE,
  SUBPROCESS_RESULT_PENDING_EVENT_TYPE,
  SUBPROCESS_RESULT_PENDING_INPUT_SCHEMA,
} from '../../subprocess/resultPendingInput'
import { TaskService } from '../../../../services/TaskService'
import { loadProvenCanonicalTaskStatusMoveAttributions } from '../../sources/taskStatusMoveAttribution'
import { loadTaskArtifactRefPresentation } from '../../../../services/taskArtifactBridge'
import {
  buildSessionWakeCauseTranscript,
  loadDueSessionWakeCausesForRun,
} from '../../runtime/SessionWakeInbox'

/**
 * PPW-101-T04 — L2 task-result regression against a real database.
 *
 * The regression gate (quality/01-test-matrix.en.md, zitiert ppw-101-testplan.md:9-10): „The Task
 * Result rename must not alter existing result behavior“. Everything below drives the REAL
 * registry → executor → taskTools path (`executor/index.ts executeCanonicalAgentTool` →
 * `taskTools.ts` case-Kette) and asserts the same `task_result` rows and the same OCC
 * transitions the legacy names produced (historischer Präzedenz: docs/smoke-test-ai_employees.md:86,
 * chat→workspace_artifact mit unveränderter Speicherschicht). Der Executor-Level-Doppeldispatch-
 * Schutz ist PPW-101-T03 (stepRecovery); diese Datei gehört die Zeilen- und Zustandsmaschine von
 * create/update/finalize.
 */

const tenantId = id()
const hatId = id()
const agentId = id()
const responseOwnerAgentId = id()
const peerAgentId = id()
let parentTaskId = id()
let parentSessionId = id()
let parentRunId = id()
let parentStepId = id()
let actionLogId = id()
let delegationId = id()
const parentRunLeaseOwner = `ppw101-parent-${id()}`
const parentRunLeaseGeneration = 4
let taskId = id()
let db: Kysely<Database>
let tenantContextDb: Kysely<Database> | null = null
const artifactOwnerIdsByTenant = new Map<string, Set<string>>()

function rememberArtifactOwner(artifactTenantId: string, ownerId: string): void {
  const ownerIds = artifactOwnerIdsByTenant.get(artifactTenantId) ?? new Set<string>()
  ownerIds.add(ownerId)
  artifactOwnerIdsByTenant.set(artifactTenantId, ownerIds)
}

async function cleanupArtifactRows(artifactTenantId: string): Promise<void> {
  await sql`DELETE FROM public.artifact_output WHERE tenant_id = ${artifactTenantId}`.execute(db)
  await sql`DELETE FROM public.artifact_relation WHERE tenant_id = ${artifactTenantId}`.execute(db)
  await sql`UPDATE public.artifact_instance SET current_revision_id = NULL WHERE tenant_id = ${artifactTenantId}`.execute(
    db
  )
  await sql`DELETE FROM public.artifact_revision WHERE tenant_id = ${artifactTenantId}`.execute(db)
  await sql`DELETE FROM public.artifact_instance WHERE tenant_id = ${artifactTenantId}`.execute(db)

  const ownerIds = artifactOwnerIdsByTenant.get(artifactTenantId) ?? new Set<string>()
  for (const ownerId of ownerIds) {
    await sql`DELETE FROM public.user_roles WHERE tenant_id = ${artifactTenantId} AND user_id = ${ownerId}`.execute(
      db
    )
    await sql`DELETE FROM public.user_profiles WHERE tenant_id = ${artifactTenantId} AND id = ${ownerId}`.execute(
      db
    )
    await sql`DELETE FROM auth.users WHERE id = ${ownerId}`.execute(db)
  }
  artifactOwnerIdsByTenant.delete(artifactTenantId)
}

async function cleanupRows(): Promise<void> {
  await cleanupArtifactRows(tenantId)
  await db.transaction().execute(async (trx) => {
    // Delegation rows are immutable product records. This isolated-test-only teardown disables
    // their guards so the fixture can be removed before its referenced work/session rows.
    await sql`SET LOCAL session_replication_role = replica`.execute(trx)
    await trx.deleteFrom('agent_session_context_block').where('tenant_id', '=', tenantId).execute()
    await sql`DELETE FROM public.agent_session_pending_event WHERE tenant_id = ${tenantId}`.execute(
      trx
    )
    await trx.deleteFrom('agent_subprocess_result').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent_subprocess_dispatch').where('tenant_id', '=', tenantId).execute()
    await sql`DELETE FROM public.agent_work_delegation WHERE tenant_id = ${tenantId}`.execute(trx)
    await trx.deleteFrom('task_result').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent_session_step').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent_session_run').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent_session').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('action_log').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('task').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent').where('tenant_id', '=', tenantId).execute()
    await trx
      .deleteFrom('hats')
      .where('tenant_id', '=', tenantId)
      .where('is_system', '=', false)
      .execute()
  })
}

async function seed(): Promise<void> {
  const now = new Date()
  await db
    .insertInto('hats')
    .values({
      id: hatId,
      tenant_id: tenantId,
      name: 'PPW-101 task result regression',
      description: 'Hat used by the task-result rename regression.',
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
    .onConflict((conflict) => conflict.column('id').doNothing())
    .execute()

  await db
    .insertInto('agent')
    .values({
      id: agentId,
      tenant_id: tenantId,
      name: 'ppw101-result-canary',
      agent_key: `ppw101-result-${agentId}`,
      display_name: 'PPW-101 Result Canary',
      role: 'communicator',
      capabilities: [],
      active_projects: [],
      status: 'active',
      created_by: 'system',
      hat_id: hatId,
      created_at: now,
      updated_at: now,
    } as never)
    .onConflict((conflict) => conflict.column('id').doNothing())
    .execute()

  await db
    .insertInto('task')
    .values({
      id: taskId,
      tenant_id: tenantId,
      title: 'Task result rename regression',
      description: 'Task carrying the create→update→finalize chain.',
      status: 'in_progress',
      priority: 'medium',
      hat_id: hatId,
      assigned_agent_id: agentId,
      agent_loop_version: 'canonical',
      created_at: now,
      updated_at: now,
    } as never)
    .execute()
}

async function seedDelegation(
  expectedOutputSchema: Record<string, unknown> = { type: 'object' },
  options: { reviewerEmployeeId?: string | null } = {}
): Promise<void> {
  const now = new Date()
  await db
    .insertInto('agent')
    .values([
      {
        id: responseOwnerAgentId,
        tenant_id: tenantId,
        name: 'ppw101-delegation-owner',
        agent_key: `ppw101-owner-${responseOwnerAgentId}`,
        display_name: 'PPW-101 Delegation Owner',
        role: 'communicator',
        capabilities: [],
        active_projects: [],
        status: 'active',
        created_by: 'system',
        hat_id: hatId,
        created_at: now,
        updated_at: now,
      },
      {
        id: peerAgentId,
        tenant_id: tenantId,
        name: 'ppw101-delegation-peer',
        agent_key: `ppw101-peer-${peerAgentId}`,
        display_name: 'PPW-101 Delegation Peer',
        role: 'communicator',
        capabilities: [],
        active_projects: [],
        status: 'active',
        created_by: 'system',
        hat_id: hatId,
        created_at: now,
        updated_at: now,
      },
    ] as never)
    .execute()

  parentTaskId = id()
  parentSessionId = id()
  parentRunId = id()
  parentStepId = id()
  actionLogId = id()
  delegationId = id()
  const reviewerEmployeeId =
    options.reviewerEmployeeId === undefined ? responseOwnerAgentId : options.reviewerEmployeeId
  const expectedOutputSchemaJson = JSON.stringify(expectedOutputSchema)
  await db
    .insertInto('task')
    .values({
      id: parentTaskId,
      tenant_id: tenantId,
      title: 'Delegation parent task',
      description: 'Canonical parent task for the response owner.',
      status: 'in_progress',
      priority: 'medium',
      hat_id: hatId,
      assigned_agent_id: responseOwnerAgentId,
      agent_loop_version: 'canonical',
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  await db
    .updateTable('task')
    .set({ parent_task_id: parentTaskId, updated_at: now })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', taskId)
    .execute()

  await db
    .insertInto('agent_session')
    .values({
      id: parentSessionId,
      tenant_id: tenantId,
      session_type: 'task',
      source_entity_type: 'task',
      source_entity_id: parentTaskId,
      agent_id: responseOwnerAgentId,
      agent_loop_version: 'canonical',
      status: 'active',
      decision_state: null,
      awaiting_input: false,
      next_recheck_at: new Date(now.getTime() + 60_000),
      lock_status: 'processing',
      session_version: 1,
      active_run_id: null,
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      compaction_generation: 0,
      consecutive_failures: 0,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  await db
    .insertInto('agent_session_run')
    .values({
      id: parentRunId,
      session_id: parentSessionId,
      tenant_id: tenantId,
      run_type: 'task_execution',
      execution_mode: 'native',
      agent_loop_version: 'canonical',
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      executed_action_count: 0,
      lease_owner: parentRunLeaseOwner,
      lease_generation: parentRunLeaseGeneration,
      lease_expires_at: new Date(now.getTime() + 3_600_000),
      started_at: now,
      finished_at: null,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()
  await db
    .updateTable('agent_session')
    .set({ active_run_id: parentRunId })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', parentSessionId)
    .execute()

  await db
    .insertInto('action_log')
    .values({
      id: actionLogId,
      tenant_id: tenantId,
      hat_id: hatId,
      trace_id: id(),
      source: 'agent',
      actor_type: 'agent',
      actor_id: responseOwnerAgentId,
      agent_id: responseOwnerAgentId,
      idempotency_key: `ppw101-delegation-${delegationId}`,
      intent_json: { intent: 'employee.delegation.request', delegation_id: delegationId },
      plan_json: { action: 'employee.delegation.request' },
      result_json: { authorized: true },
      status: 'success',
      error: null,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()
  await db
    .insertInto('agent_session_step')
    .values({
      id: parentStepId,
      session_id: parentSessionId,
      run_id: parentRunId,
      tenant_id: tenantId,
      step_index: 1,
      tool_call_id: `ppw101-${delegationId}`,
      tool_key: 'delegate_work',
      handler_kind: 'native',
      input_json: {},
      normalized_input_json: {},
      result_json: { delegation_id: delegationId },
      result_status: 'success',
      latency_ms: 0,
      action_log_id: actionLogId,
      error_json: null,
      created_at: now,
    } as never)
    .execute()

  await sql`
    INSERT INTO public.agent_work_delegation (
      id, tenant_id, parent_work_type, parent_work_id, delegated_work_type, delegated_work_id,
      requester_employee_id, responsible_employee_id, response_owner_employee_id,
      reviewer_employee_id, objective, definition_of_done_json, expected_output_schema_json,
      context_refs_json, evidence_refs_json, mandate_scopes_json, allowed_tools_json,
      denied_tools_json, data_scopes_json, write_scopes_json, budget_json, deadline_at,
      root_delegation_id, delegation_depth, idempotency_key, correlation_id, action_log_id,
      origin_hat_id, origin_session_id, origin_run_id, origin_step_id, origin_tool_call_id,
      policy_evidence_json
    ) VALUES (
      ${delegationId}, ${tenantId}, 'task', ${parentTaskId}, 'task', ${taskId},
      ${responseOwnerAgentId}, ${agentId}, ${responseOwnerAgentId}, ${reviewerEmployeeId},
      'deliver a final task result', '["preserve the full result"]'::jsonb,
      ${expectedOutputSchemaJson}::jsonb, '[]'::jsonb, '[]'::jsonb,
      '["task.read"]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb, '[]'::jsonb,
      '{"inputTokens":100,"outputTokens":100,"toolCalls":1,"costMicros":1000}'::jsonb,
      ${new Date(now.getTime() + 3_600_000)}, ${delegationId}, 1,
      ${`ppw101-delegation-${delegationId}`}, ${`ppw101-correlation-${delegationId}`},
      ${actionLogId}, ${hatId}, ${parentSessionId}, ${parentRunId}, ${parentStepId},
      ${`delegate-call-${delegationId}`}, '{"decision":"allow"}'::jsonb
    )
  `.execute(db)
}

async function taskUpdatedAt(targetTaskId = taskId): Promise<string> {
  const task = await db
    .selectFrom('task')
    .select(['updated_at'])
    .where('id', '=', targetTaskId)
    .executeTakeFirstOrThrow()
  return task.updated_at.toISOString()
}

async function resultRow(resultId: string, targetTaskId = taskId) {
  return db
    .selectFrom('task_result')
    .select(['id', 'result_type', 'content_json', 'status', 'title', 'content', 'updated_at'])
    .where('id', '=', resultId)
    .where('task_id', '=', targetTaskId)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirstOrThrow()
}

async function createResultDraft(
  title = 'PPW-101 rename regression',
  targetTaskId = taskId,
  actorId = agentId,
  options: {
    runtime?: CanonicalAgentExecutorInput['runtime']
    payload?: Record<string, unknown>
  } = {}
): Promise<string> {
  const raw = await executeCanonicalAgentTool(
    {
      tenantId,
      agentId: actorId,
      toolName: 'task_result_create',
      payload: {
        task_id: targetTaskId,
        result_type: 'markdown',
        title,
        content: 'draft body',
        expected_task_updated_at: await taskUpdatedAt(targetTaskId),
        ...options.payload,
      },
      runtime: options.runtime,
    },
    db
  )
  expect(raw.startsWith('OK:')).toBe(true)
  const rows = await db
    .selectFrom('task_result')
    .select(['id'])
    .where('task_id', '=', targetTaskId)
    .where('title', '=', title)
    .execute()
  expect(rows).toHaveLength(1)
  return rows[0]!.id
}

async function createReadyDelegatedChildResult(title: string): Promise<{
  delegation_id: string
  child_task_id: string
  result_id: string
  content_hash: string
}> {
  const resultId = await createResultDraft(title, taskId, agentId, {
    payload: { content_json: { complete: true, source: title } },
  })
  const draft = await resultRow(resultId)
  const finalized = await executeCanonicalAgentTool(
    {
      tenantId,
      agentId,
      toolName: 'task_result_finalize',
      payload: {
        task_id: taskId,
        result_id: resultId,
        expected_task_updated_at: await taskUpdatedAt(taskId),
        expected_result_updated_at: draft.updated_at.toISOString(),
      },
    },
    db
  )
  expect(finalized.startsWith('OK:')).toBe(true)
  await db
    .updateTable('task')
    .set({ status: 'done', updated_at: new Date() })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', taskId)
    .execute()
  const result = await db
    .selectFrom('task_result')
    .selectAll()
    .where('tenant_id', '=', tenantId)
    .where('task_id', '=', taskId)
    .where('id', '=', resultId)
    .executeTakeFirstOrThrow()
  return {
    delegation_id: delegationId,
    child_task_id: taskId,
    result_id: result.id,
    content_hash: contentHash('task_result', result as Record<string, unknown>),
  }
}

async function seedReadySubprocessResultForParent(
  input: {
    terminalStatus?:
      | 'completed'
      | 'failed'
      | 'needs_input'
      | 'budget_exhausted'
      | 'deadline_exceeded'
      | 'cancelled'
    resultJson?: unknown
    parentRuntime?: NonNullable<CanonicalAgentExecutorInput['runtime']>
    ownerEmployeeId?: string
  } = {}
): Promise<{
  dispatch_id: string
  result_id: string
  content_hash: string | null
}> {
  const dispatchId = id()
  const resultId = id()
  const childSessionId = id()
  const pendingEventId = id()
  const now = new Date()
  const parentSessionForDispatch = input.parentRuntime?.sessionId ?? parentSessionId
  const parentRunForDispatch = input.parentRuntime?.runId ?? parentRunId
  const parentStepForDispatch = input.parentRuntime?.stepId ?? parentStepId
  const ownerEmployeeId = input.ownerEmployeeId ?? responseOwnerAgentId
  const parentStep = await db
    .selectFrom('agent_session_step')
    .select('tool_call_id')
    .where('tenant_id', '=', tenantId)
    .where('session_id', '=', parentSessionForDispatch)
    .where('run_id', '=', parentRunForDispatch)
    .where('id', '=', parentStepForDispatch)
    .executeTakeFirstOrThrow()
  if (input.parentRuntime && parentStep.tool_call_id !== input.parentRuntime.toolCallId) {
    throw new Error('Test fixture runtime tool-call does not match the persisted source step.')
  }
  const resultJson = input.resultJson ?? {
    schema: 'sara.test-subprocess-result.v1',
    summary: 'research complete',
  }
  const subprocessRef = { ref_kind: 'subprocess', ref_id: dispatchId }
  const resultRef = { ref_kind: 'subprocess_result', ref_id: resultId }
  const terminalStatus = input.terminalStatus ?? 'completed'

  await db
    .insertInto('agent_session')
    .values({
      id: childSessionId,
      tenant_id: tenantId,
      session_type: 'task',
      source_entity_type: 'task',
      source_entity_id: dispatchId,
      agent_id: ownerEmployeeId,
      agent_loop_version: 'canonical',
      status: 'active',
      awaiting_input: false,
      lock_status: 'idle',
      session_version: 1,
      active_run_id: null,
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      compaction_generation: 0,
      consecutive_failures: 0,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  await db
    .insertInto('agent_subprocess_dispatch')
    .values({
      id: dispatchId,
      tenant_id: tenantId,
      owner_employee_id: ownerEmployeeId,
      root_session_id: parentSessionForDispatch,
      parent_session_id: parentSessionForDispatch,
      parent_run_id: parentRunForDispatch,
      parent_step_id: parentStepForDispatch,
      parent_tool_call_id: parentStep.tool_call_id,
      child_session_id: childSessionId,
      objective: 'Return a bounded fixture result.',
      expected_output_schema_json: { type: 'object' },
      context_refs_json: [],
      evidence_refs_json: [],
      allowed_tools_json: [],
      denied_tools_json: [],
      write_scope_json: { data_scopes: [], write_scopes: [] },
      budget_reserved_json: {
        input_tokens: 100,
        output_tokens: 100,
        tool_calls: 1,
        cost_micros: 100,
      },
      policy_snapshot_ref: 'policy:test:v1',
      idempotency_key: `task-result-subprocess-${dispatchId}`,
      deadline_at: new Date(now.getTime() + 60_000),
      created_at: now,
    } as never)
    .execute()

  await db
    .insertInto('agent_subprocess_result')
    .values({
      id: resultId,
      tenant_id: tenantId,
      subprocess_id: dispatchId,
      terminal_status: terminalStatus,
      result_json: resultJson,
      evidence_refs_json: [],
      artifact_refs_json: [],
      created_refs_json: [],
      unresolved_json: [],
      next_actions_json: [],
      schema_valid: terminalStatus === 'completed',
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
      tenant_id: tenantId,
      session_id: parentSessionForDispatch,
      event_type: SUBPROCESS_RESULT_PENDING_EVENT_TYPE,
      dedupe_key: `subprocess.result:${resultId}`,
      merge_key: SUBPROCESS_RESULT_PENDING_EVENT_TYPE,
      event_payload: {
        subprocess_ref: subprocessRef,
        result_ref: resultRef,
        terminal_status: terminalStatus,
      },
      created_at: now,
      processed_at: now,
    })
    .execute()

  await db
    .insertInto('agent_session_context_block')
    .values({
      id: resultId,
      tenant_id: tenantId,
      session_id: parentSessionForDispatch,
      block_type: SUBPROCESS_RESULT_CONTEXT_BLOCK_TYPE,
      generation: 0,
      content: JSON.stringify({
        schema: SUBPROCESS_RESULT_PENDING_INPUT_SCHEMA,
        subprocess_ref: subprocessRef,
        result_ref: resultRef,
        terminal_status: terminalStatus,
      }),
      metadata: {
        schema: SUBPROCESS_RESULT_PENDING_INPUT_SCHEMA,
        pending_event_id: pendingEventId,
        subprocess_ref: subprocessRef,
        result_ref: resultRef,
        terminal_status: terminalStatus,
      },
      created_at: now,
    } as never)
    .execute()

  let contentHash: string | null = null
  try {
    contentHash = subprocessReviewedResultIdentity(resultJson).review_revision_hash
  } catch {
    // Legacy/non-schema results remain deliverable but cannot become a bound parent assertion.
  }
  return {
    dispatch_id: dispatchId,
    result_id: resultId,
    content_hash: contentHash,
  }
}

async function parentResultRuntime(
  toolName:
    | 'task_result_create'
    | 'task_result_update'
    | 'task_result_finalize'
    | 'task_status_move',
  baseRuntime?: NonNullable<CanonicalAgentExecutorInput['runtime']>
): Promise<NonNullable<CanonicalAgentExecutorInput['runtime']>> {
  const sessionId = baseRuntime?.sessionId ?? parentSessionId
  const runId = baseRuntime?.runId ?? parentRunId
  const now = new Date()
  const previous = await db
    .selectFrom('agent_session_step')
    .select(['step_index'])
    .where('tenant_id', '=', tenantId)
    .where('session_id', '=', sessionId)
    .where('run_id', '=', runId)
    .orderBy('step_index', 'desc')
    .executeTakeFirst()
  const stepId = id()
  const toolCallId = `ppw101-${toolName}-${stepId}`
  await db
    .insertInto('agent_session_step')
    .values({
      id: stepId,
      session_id: sessionId,
      run_id: runId,
      tenant_id: tenantId,
      step_index: (previous?.step_index ?? 0) + 1,
      tool_call_id: toolCallId,
      tool_key: toolName,
      handler_kind: 'native',
      input_json: {},
      normalized_input_json: {},
      result_json: {},
      result_status: 'pending',
      latency_ms: 0,
      action_log_id: null,
      error_json: null,
      status: 'running',
      started_at: now,
      completed_at: null,
      created_at: now,
    } as never)
    .execute()
  return {
    ...baseRuntime,
    sessionId,
    runId,
    stepId,
    toolCallId,
    expectedSessionVersion: baseRuntime?.expectedSessionVersion ?? 1,
    runLeaseOwner: baseRuntime?.runLeaseOwner ?? parentRunLeaseOwner,
    runLeaseGeneration: baseRuntime?.runLeaseGeneration ?? parentRunLeaseGeneration,
  } as NonNullable<CanonicalAgentExecutorInput['runtime']>
}

async function seedTaskResultRuntime(
  targetTaskId: string,
  actorEmployeeId: string,
  sourceTaskId = targetTaskId
): Promise<NonNullable<CanonicalAgentExecutorInput['runtime']>> {
  const now = new Date()
  const sessionId = id()
  const runId = id()
  const stepId = id()
  const toolCallId = `task-result-create-${id()}`
  const leaseOwner = `task-result-worker-${id()}`
  const leaseGeneration = 1

  await db
    .insertInto('agent_session')
    .values({
      id: sessionId,
      tenant_id: tenantId,
      session_type: 'task',
      source_entity_type: 'task',
      source_entity_id: sourceTaskId,
      agent_id: actorEmployeeId,
      agent_loop_version: 'canonical',
      status: 'active',
      decision_state: null,
      awaiting_input: false,
      next_recheck_at: null,
      lock_status: 'processing',
      session_version: 1,
      active_run_id: null,
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      compaction_generation: 0,
      consecutive_failures: 0,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()
  await db
    .insertInto('agent_session_run')
    .values({
      id: runId,
      session_id: sessionId,
      tenant_id: tenantId,
      run_type: 'task_execution',
      execution_mode: 'native',
      agent_loop_version: 'canonical',
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      executed_action_count: 0,
      lease_owner: leaseOwner,
      lease_generation: leaseGeneration,
      lease_expires_at: new Date(now.getTime() + 60_000),
      started_at: now,
      finished_at: null,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()
  await db
    .updateTable('agent_session')
    .set({ active_run_id: runId })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', sessionId)
    .execute()
  await db
    .insertInto('agent_session_step')
    .values({
      id: stepId,
      tenant_id: tenantId,
      session_id: sessionId,
      run_id: runId,
      step_index: 1,
      tool_call_id: toolCallId,
      tool_key: 'task_result_create',
      handler_kind: 'native',
      input_json: {},
      normalized_input_json: {},
      result_json: null,
      result_status: 'pending',
      latency_ms: 0,
      action_log_id: null,
      error_json: null,
      status: 'running',
      started_at: now,
      completed_at: null,
      created_at: now,
    } as never)
    .execute()

  return {
    sessionId,
    runId,
    stepId,
    toolCallId,
    expectedSessionVersion: 1,
    runLeaseOwner: leaseOwner,
    runLeaseGeneration: leaseGeneration,
  }
}

async function seedTaskRuntimeLineage(): Promise<{
  sessionId: string
  runId: string
  stepIds: [string, string, string, string]
  leaseOwner: string
}> {
  const now = new Date()
  const sessionId = id()
  const runId = id()
  const stepIds = [id(), id(), id(), id()] as [string, string, string, string]
  const leaseOwner = `ar14-task-result-pins-${id()}`

  await db
    .insertInto('agent_session')
    .values({
      id: sessionId,
      tenant_id: tenantId,
      session_type: 'task',
      source_entity_type: 'task',
      source_entity_id: taskId,
      agent_id: agentId,
      agent_loop_version: 'canonical',
      status: 'active',
      decision_state: null,
      awaiting_input: false,
      next_recheck_at: null,
      lock_status: 'processing',
      session_version: 1,
      active_run_id: null,
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      compaction_generation: 0,
      consecutive_failures: 0,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()
  await db
    .insertInto('agent_session_run')
    .values({
      id: runId,
      session_id: sessionId,
      tenant_id: tenantId,
      run_type: 'task_execution',
      execution_mode: 'native',
      agent_loop_version: 'canonical',
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      executed_action_count: 0,
      lease_owner: leaseOwner,
      lease_generation: 1,
      lease_expires_at: new Date(now.getTime() + 60_000),
      started_at: now,
      finished_at: null,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()
  await db
    .updateTable('agent_session')
    .set({ active_run_id: runId })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', sessionId)
    .execute()
  await db
    .insertInto('agent_session_step')
    .values(
      stepIds.map((stepId, index) => ({
        id: stepId,
        tenant_id: tenantId,
        session_id: sessionId,
        run_id: runId,
        step_index: index + 1,
        tool_call_id: `ar14-task-result-pins-${id()}`,
        tool_key: [
          'task_result_create',
          'task_result_update',
          'task_result_finalize',
          'task_result_update',
        ][index],
        handler_kind: 'native',
        input_json: {},
        normalized_input_json: {},
        result_json: {},
        result_status: 'success',
        latency_ms: 0,
        error_json: null,
        status: 'completed',
        started_at: now,
        completed_at: now,
        created_at: now,
      })) as never
    )
    .execute()

  return { sessionId, runId, stepIds, leaseOwner }
}

async function readResultLineage(resultId: string) {
  return db
    .selectFrom('task_result')
    .select(['agent_session_id', 'agent_session_run_id', 'agent_session_step_id'])
    .where('id', '=', resultId)
    .where('task_id', '=', taskId)
    .where('tenant_id', '=', tenantId)
    .executeTakeFirstOrThrow()
}

async function seedArtifactReference(
  input: {
    artifactTenantId?: string
    outputState?: 'pending' | 'ready' | 'failed'
  } = {}
): Promise<{ ownerId: string; publicId: string; revisionId: string }> {
  const artifactTenantId = input.artifactTenantId ?? tenantId
  const ownerId = id()
  const instanceId = id()
  const revisionId = id()
  const publicId = generatePublicId('art')
  const email = `task-artifact-${ownerId.slice(0, 8)}@test.example.com`
  rememberArtifactOwner(artifactTenantId, ownerId)
  await ensureTenant(db, artifactTenantId)
  await sql`
    INSERT INTO auth.users
      (id, aud, role, email, encrypted_password, raw_app_meta_data, raw_user_meta_data,
       created_at, updated_at)
    VALUES (${ownerId}, 'authenticated', 'authenticated', ${email}, 'x', '{}'::jsonb,
            '{}'::jsonb, now(), now())`.execute(db)
  await sql`
    INSERT INTO public.user_profiles (id, user_id, email, full_name, tenant_id, role)
    VALUES (${ownerId}, ${ownerId}, ${email}, 'Task Artifact Test Owner', ${artifactTenantId}, 'admin')`.execute(
    db
  )
  await sql`
    INSERT INTO public.user_roles (user_id, tenant_id, role)
    VALUES (${ownerId}, ${artifactTenantId}, 'admin')`.execute(db)
  await sql`
    INSERT INTO public.artifact_instance
      (id, tenant_id, public_id, owner_user_id, artifact_type, title, summary)
    VALUES (${instanceId}, ${artifactTenantId}, ${publicId}, ${ownerId},
            'chart', 'Task completion chart', NULL)`.execute(db)
  await sql`
    INSERT INTO public.artifact_revision
      (id, tenant_id, artifact_id, revision_number, source_schema_version, source_kind,
       source_manifest, source_sha256)
    VALUES (${revisionId}, ${artifactTenantId}, ${instanceId}, 1, 1, 'agent_created',
            '{"title":"Task completion chart"}'::jsonb, ${'a'.repeat(64)})`.execute(db)
  await sql`
    UPDATE public.artifact_instance SET current_revision_id = ${revisionId}
    WHERE id = ${instanceId}`.execute(db)

  if (input.outputState) {
    const ready = input.outputState === 'ready'
    await sql`
      INSERT INTO public.artifact_output
        (tenant_id, revision_id, format, role, state, asset_version_id, byte_sha256, mime, size_bytes)
      VALUES (${artifactTenantId}, ${revisionId}, 'svg', 'primary', ${input.outputState},
              ${ready ? id() : null}, ${ready ? 'b'.repeat(64) : null},
              ${ready ? 'image/svg+xml' : null}, ${ready ? 128 : null})`.execute(db)
  }

  return { ownerId, publicId, revisionId }
}

async function seedArtifactTaskResult(
  artifact: { publicId: string; revisionId: string },
  status: 'draft' | 'final' = 'draft',
  targetTaskId = taskId
): Promise<string> {
  const resultId = id()
  const now = new Date()
  await db
    .insertInto('task_result')
    .values({
      id: resultId,
      tenant_id: tenantId,
      task_id: targetTaskId,
      subtask_id: null,
      result_type: 'artifact_ref',
      title: 'Pinned chart result',
      content: null,
      content_json: {
        schema: 'task-artifact-ref.v1',
        artifact_ref: artifact.publicId,
        revision_ref: artifact.revisionId,
        required_outputs: ['svg'],
      },
      metadata_json: {},
      status,
      created_by_agent_id: agentId,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()
  return resultId
}

async function finalizeResult(resultId: string, ownerUserId: string): Promise<string> {
  const result = await resultRow(resultId)
  return executeCanonicalAgentTool(
    {
      tenantId,
      agentId,
      userId: ownerUserId,
      toolName: 'task_result_finalize',
      payload: {
        task_id: taskId,
        result_id: resultId,
        expected_task_updated_at: await taskUpdatedAt(),
        expected_result_updated_at: result.updated_at.toISOString(),
      },
    },
    db
  )
}

async function moveTaskToDone(ownerUserId: string): Promise<string> {
  return executeCanonicalAgentTool(
    {
      tenantId,
      agentId,
      userId: ownerUserId,
      toolName: 'task_status_move',
      payload: {
        task_ids: [taskId],
        status: 'done',
        expected_task_updated_at_by_task_id: { [taskId]: await taskUpdatedAt() },
      },
    },
    db
  )
}

function structuredToolError(raw: string): Record<string, unknown> {
  return JSON.parse(raw) as Record<string, unknown>
}

describe('PPW-101-T04 task result create/update/finalize regression under the renamed tools', () => {
  beforeAll(async () => {
    db = createTestDb()
    tenantContextDb = createTenantContextTestDb()
    await ensureTenant(db, tenantId)

    const suffix = `y${new Date().getUTCFullYear()}m${String(new Date().getUTCMonth() + 1).padStart(2, '0')}`
    const partitions = await sql<{
      audit_activity_partition: boolean
      audit_revisions_partition: boolean
    }>`
      SELECT
        to_regclass(${`public.audit_activity_${suffix}`}) IS NOT NULL AS audit_activity_partition,
        to_regclass(${`public.audit_revisions_${suffix}`}) IS NOT NULL AS audit_revisions_partition
    `.execute(db)
    expect(partitions.rows[0]).toEqual({
      audit_activity_partition: true,
      audit_revisions_partition: true,
    })
  }, 120_000)

  beforeEach(async () => {
    await cleanupRows()
    taskId = id()
    await seed()
  }, 60_000)

  afterAll(async () => {
    await cleanupRows()
    await cleanupTenant(db, tenantId)
    await tenantContextDb?.destroy()
    await db.destroy()
  }, 60_000)

  it('keeps a normal parent_task_id child on the unchanged TaskService status path', async () => {
    const parentId = id()
    const now = new Date()
    await db
      .insertInto('task')
      .values({
        id: parentId,
        tenant_id: tenantId,
        title: 'Ordinary parent task',
        status: 'in_progress',
        priority: 'medium',
        hat_id: hatId,
        assigned_agent_id: agentId,
        agent_loop_version: 'canonical',
        created_at: now,
        updated_at: now,
      } as never)
      .execute()
    await db
      .updateTable('task')
      .set({ parent_task_id: parentId })
      .where('id', '=', taskId)
      .execute()

    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_status_move',
        payload: {
          task_ids: [taskId],
          status: 'review',
          expected_task_updated_at_by_task_id: { [taskId]: await taskUpdatedAt() },
        },
      },
      db
    )
    expect(raw).toBe('OK: moved 1 task(s) to review')
    const task = await db
      .selectFrom('task')
      .select(['parent_task_id', 'status'])
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()
    expect(task).toEqual({ parent_task_id: parentId, status: 'review' })
  })

  it('lets the assigned employee start a delegated Task through the existing TaskService path', async () => {
    await seedDelegation()
    await db
      .updateTable('task')
      .set({ status: 'todo' })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .execute()

    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_status_move',
        payload: {
          task_ids: [taskId],
          status: 'in_progress',
          expected_task_updated_at_by_task_id: { [taskId]: await taskUpdatedAt() },
        },
      },
      db
    )

    expect(raw).toBe('OK: moved 1 task(s) to in_progress')
    const task = await db
      .selectFrom('task')
      .select(['status'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()
    expect(task.status).toBe('in_progress')
  })

  it('routes an explicit delegated review request through WorkGate in the Task transaction', async () => {
    await seedDelegation()
    const runtime = await seedTaskRuntimeLineage()
    const createStepId = runtime.stepIds[0]
    const finalizeStepId = runtime.stepIds[2]
    await db
      .updateTable('agent_session_step')
      .set({ status: 'running', completed_at: null })
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', runtime.sessionId)
      .where('run_id', '=', runtime.runId)
      .where('id', 'in', [createStepId, finalizeStepId])
      .execute()
    const [createStep, finalizeStep] = await Promise.all([
      db
        .selectFrom('agent_session_step')
        .select('tool_call_id')
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', runtime.sessionId)
        .where('run_id', '=', runtime.runId)
        .where('id', '=', createStepId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_step')
        .select('tool_call_id')
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', runtime.sessionId)
        .where('run_id', '=', runtime.runId)
        .where('id', '=', finalizeStepId)
        .executeTakeFirstOrThrow(),
    ])
    const resultId = await createResultDraft('WorkGate review request result', taskId, agentId, {
      runtime: {
        sessionId: runtime.sessionId,
        runId: runtime.runId,
        stepId: createStepId,
        toolCallId: createStep.tool_call_id,
        expectedSessionVersion: 1,
        runLeaseOwner: runtime.leaseOwner,
        runLeaseGeneration: 1,
        activeHatId: hatId,
      },
      payload: { content_json: { complete: true, source: 'WorkGate review request result' } },
    })
    const draft = await resultRow(resultId)
    const finalized = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_result_finalize',
        payload: {
          task_id: taskId,
          result_id: resultId,
          expected_task_updated_at: await taskUpdatedAt(taskId),
          expected_result_updated_at: draft.updated_at.toISOString(),
        },
        runtime: {
          sessionId: runtime.sessionId,
          runId: runtime.runId,
          stepId: finalizeStepId,
          toolCallId: finalizeStep.tool_call_id,
          expectedSessionVersion: 1,
          runLeaseOwner: runtime.leaseOwner,
          runLeaseGeneration: 1,
          activeHatId: hatId,
        },
      },
      db
    )
    expect(finalized.startsWith('OK:'), finalized).toBe(true)

    const stepId = runtime.stepIds[3]
    await db
      .updateTable('agent_session_step')
      .set({ status: 'running', completed_at: null })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', stepId)
      .execute()
    const step = await db
      .selectFrom('agent_session_step')
      .select('tool_call_id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', stepId)
      .executeTakeFirstOrThrow()
    const finalResultRef = `result:${resultId}`
    const workGateRuntimeDb = tenantContextDb
    if (!workGateRuntimeDb) throw new Error('Tenant-context test database was not initialized.')
    const workGateTenantContext = { tenantId, userId: null, isPlatformAdmin: false }
    const runtimeIdentity = await runWithDatabaseTenantContext(workGateTenantContext, () =>
      sql<{ current_user: string; active_tenant_id: string | null }>`
        SELECT current_user::text AS current_user,
               public.app_current_tenant_id()::text AS active_tenant_id
      `.execute(workGateRuntimeDb)
    )
    expect(runtimeIdentity.rows[0]).toEqual({
      current_user: 'sara_app',
      active_tenant_id: tenantId,
    })

    const raw = await runWithDatabaseTenantContext(workGateTenantContext, async () =>
      executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          toolName: 'task_status_move',
          payload: {
            task_ids: [taskId],
            status: 'review',
            expected_task_updated_at_by_task_id: { [taskId]: await taskUpdatedAt() },
            work_gate: {
              action: 'review.request',
              resultRefs: [finalResultRef],
              evidenceRefs: [],
              dodAssessments: [
                {
                  criterionRef: `delegation_dod:${delegationId}:0`,
                  outcome: 'satisfied',
                  evidenceRefs: [finalResultRef],
                },
              ],
            },
          },
          runtime: {
            sessionId: runtime.sessionId,
            runId: runtime.runId,
            stepId,
            toolCallId: step.tool_call_id,
            expectedSessionVersion: 1,
            runLeaseOwner: runtime.leaseOwner,
            runLeaseGeneration: 1,
            activeHatId: hatId,
          },
        },
        workGateRuntimeDb
      )
    )

    const requestResult = JSON.parse(raw) as { work_gate?: { actionLogId?: string } }
    expect(requestResult).toMatchObject({
      work_gate: { status: 'accepted', action: 'review.request' },
    })
    const reviewActionLogId = requestResult.work_gate?.actionLogId
    if (!reviewActionLogId) throw new Error('accepted ReviewRequest did not return its action ID')

    const reviewRuntime = {
      ...(await parentResultRuntime('task_status_move')),
      activeHatId: hatId,
    }
    const persistedReviewStep = await db
      .selectFrom('agent_session_step')
      .select(['session_id', 'run_id', 'status', 'completed_at', 'tool_call_id'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', reviewRuntime.stepId)
      .executeTakeFirstOrThrow()
    expect(persistedReviewStep).toMatchObject({
      session_id: parentSessionId,
      run_id: parentRunId,
      status: 'running',
      completed_at: null,
      tool_call_id: reviewRuntime.toolCallId,
    })
    const acceptedRaw = await runWithDatabaseTenantContext(workGateTenantContext, async () =>
      executeCanonicalAgentTool(
        {
          tenantId,
          agentId: responseOwnerAgentId,
          toolName: 'task_status_move',
          payload: {
            task_ids: [taskId],
            status: 'review',
            expected_task_updated_at_by_task_id: { [taskId]: await taskUpdatedAt() },
            work_gate: {
              action: 'review.accept',
              reviewRef: `review:${reviewActionLogId}`,
              expectedReviewVersion: 1,
            },
          },
          runtime: reviewRuntime,
        },
        workGateRuntimeDb
      )
    )
    expect(JSON.parse(acceptedRaw)).toMatchObject({
      work_gate: { status: 'accepted', action: 'review.accept' },
    })

    const acceptedTask = await db
      .selectFrom('task')
      .select(['status'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()
    expect(acceptedTask.status).toBe('review')

    const completedRaw = await runWithDatabaseTenantContext(workGateTenantContext, async () =>
      executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          toolName: 'task_status_move',
          payload: {
            task_ids: [taskId],
            status: 'done',
            expected_task_updated_at_by_task_id: { [taskId]: await taskUpdatedAt() },
            work_gate: { action: 'work.complete' },
          },
          runtime: {
            sessionId: runtime.sessionId,
            runId: runtime.runId,
            stepId,
            toolCallId: step.tool_call_id,
            expectedSessionVersion: 1,
            runLeaseOwner: runtime.leaseOwner,
            runLeaseGeneration: 1,
            activeHatId: hatId,
          },
        },
        workGateRuntimeDb
      )
    )
    expect(JSON.parse(completedRaw)).toMatchObject({
      work_gate: { status: 'accepted', action: 'work.complete' },
    })
    const completedTask = await db
      .selectFrom('task')
      .select(['status'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()
    expect(completedTask.status).toBe('done')
  })

  it('returns the exact incoming WorkGate context when a delegated Task move omits the action', async () => {
    await seedDelegation()
    const currentResult = await createReadyDelegatedChildResult('Current delegated result')
    await sql`UPDATE public.task SET status = 'in_progress', updated_at = '2026-10-08T09:00:00.123456Z'::timestamptz WHERE tenant_id = ${tenantId} AND id = ${taskId}`.execute(
      db
    )
    const before = await db
      .selectFrom('task')
      .select(['status', 'updated_at'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()

    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_status_move',
        payload: {
          task_ids: [taskId],
          status: 'review',
          expected_task_updated_at_by_task_id: { [taskId]: await taskUpdatedAt() },
        },
      },
      db
    )

    const error = structuredToolError(raw)
    expect(error).toMatchObject({
      error_code: 'POLICY_DENIED',
      runtime_retryable: false,
      planner_retryable: true,
      retryable_by_agent: true,
      message: expect.stringContaining('WORK_GATE_REQUIRED'),
      detected: {
        safe_details: {
          work_gate_context: {
            status: 'available',
            taskRef: `task:${taskId}`,
            delegationRef: `delegation:${delegationId}`,
            taskStatus: 'in_progress',
            expectedTaskUpdatedAtExact: '2026-10-08T09:00:00.123456Z',
            authorizedRoles: ['responsible'],
            definitionOfDoneCriterionRefs: [`delegation_dod:${delegationId}:0`],
            evidenceRefs: [],
            currentResult: {
              ref: `result:${currentResult.result_id}`,
              contentHash: currentResult.content_hash,
            },
          },
        },
      },
    })
    expect(JSON.stringify(error.detected)).not.toContain('preserve the full result')
    const after = await db
      .selectFrom('task')
      .select(['status', 'updated_at'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()
    expect(after).toEqual(before)
    const actions = await db
      .selectFrom('action_log')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('source', '=', 'agent')
      .where(sql<boolean>`intent_json ->> 'intent' = 'agent_coordination.review.request'`)
      .execute()
    expect(actions).toHaveLength(0)
  })

  it('does not return WorkGate refs to an employee outside the incoming delegation roles', async () => {
    await seedDelegation()

    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId: peerAgentId,
        toolName: 'task_status_move',
        payload: {
          task_ids: [taskId],
          status: 'review',
          expected_task_updated_at_by_task_id: { [taskId]: await taskUpdatedAt() },
        },
      },
      db
    )

    const error = structuredToolError(raw)
    expect(error).toMatchObject({
      error_code: 'POLICY_DENIED',
      runtime_retryable: false,
      planner_retryable: false,
      retryable_by_agent: false,
      detected: { safe_details: { work_gate_context: { status: 'unavailable' } } },
    })
    expect(JSON.stringify(error.detected)).not.toContain(taskId)
    expect(JSON.stringify(error.detected)).not.toContain(delegationId)
  })

  it('withholds WorkGate refs when the current Task assignment no longer matches its delegation', async () => {
    await seedDelegation()
    await db
      .updateTable('task')
      .set({ assigned_agent_id: peerAgentId })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .execute()

    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_status_move',
        payload: {
          task_ids: [taskId],
          status: 'review',
          expected_task_updated_at_by_task_id: { [taskId]: await taskUpdatedAt() },
        },
      },
      db
    )

    const error = structuredToolError(raw)
    expect(error).toMatchObject({
      error_code: 'POLICY_DENIED',
      runtime_retryable: false,
      planner_retryable: false,
      retryable_by_agent: false,
      detected: { safe_details: { work_gate_context: { status: 'unavailable' } } },
    })
    expect(JSON.stringify(error.detected)).not.toContain(taskId)
    expect(JSON.stringify(error.detected)).not.toContain(delegationId)
  })

  it('moves an unchanged Task whose stored timestamp has PostgreSQL microseconds', async () => {
    await createResultDraft('Ordinary text result stays outside artifact readiness')
    await sql`UPDATE public.task SET updated_at = '2026-09-30T09:33:52.245992Z'::timestamptz WHERE id = ${taskId}`.execute(
      db
    )
    const expected = await taskUpdatedAt()
    expect(expected).toBe('2026-09-30T09:33:52.245Z')

    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_status_move',
        payload: {
          task_ids: [taskId],
          status: 'done',
          expected_task_updated_at_by_task_id: { [taskId]: expected },
        },
      },
      db
    )
    expect(raw).toBe('OK: moved 1 task(s) to done')
    const task = await db
      .selectFrom('task')
      .select(['status', 'completed_at'])
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()
    expect(task.status).toBe('done')

    const completionRevision = await db
      .selectFrom('audit_revisions as revision')
      .innerJoin('audit_activity as activity', 'activity.id', 'revision.activity_id')
      .select([
        'activity.actor_type as actor_type',
        'activity.actor_id as actor_id',
        'activity.source as source',
        'revision.changed_fields as changed_fields',
      ])
      .where('revision.tenant_id', '=', tenantId)
      .where('revision.table_name', '=', 'task')
      .where('revision.record_pk', '=', taskId)
      .executeTakeFirstOrThrow()
    expect(completionRevision).toMatchObject({
      actor_type: 'ai_employee',
      actor_id: agentId,
      source: 'canonical-agent',
    })
    expect(completionRevision.changed_fields).toContain('status')

    const completionEvent = await db
      .selectFrom('activity_events')
      .select(['event_type', 'actor_type'])
      .where('tenant_id', '=', tenantId)
      .where('event_type', '=', 'task.completed')
      .where('object_type', '=', 'task')
      .where('object_id', '=', taskId)
      .executeTakeFirstOrThrow()
    expect(completionEvent).toEqual({ event_type: 'task.completed', actor_type: 'sara_ai' })

    const completedAt = task.completed_at?.toISOString()
    const repeatedMove = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_status_move',
        payload: {
          task_ids: [taskId],
          status: 'done',
          expected_task_updated_at_by_task_id: { [taskId]: await taskUpdatedAt() },
        },
      },
      db
    )
    expect(repeatedMove).toBe('OK: moved 1 task(s) to done')
    const repeatedTask = await db
      .selectFrom('task')
      .select('completed_at')
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()
    expect(repeatedTask.completed_at?.toISOString()).toBe(completedAt)
  })

  it('attributes only the exact completed canonical done step including its completion timestamp', async () => {
    await createResultDraft('Ordinary text result permits completion')
    const runtime = await seedTaskResultRuntime(taskId, agentId)
    const payload = {
      task_ids: [taskId],
      status: 'done',
      expected_task_updated_at_by_task_id: { [taskId]: await taskUpdatedAt() },
    }
    await db.updateTable('agent_session_step')
      .set({ tool_key: 'task_status_move', input_json: payload, normalized_input_json: payload })
      .where('tenant_id', '=', tenantId).where('id', '=', runtime.stepId!).execute()
    const raw = await executeCanonicalAgentTool({ tenantId, agentId,
      toolName: 'task_status_move', payload, runtime }, db)
    expect(raw).toBe('OK: moved 1 task(s) to done')
    // The runtime normally settles the successful native handler before loading task authors.
    await db.updateTable('agent_session_step')
      .set({ status: 'completed', result_status: 'success', completed_at: new Date() })
      .where('tenant_id', '=', tenantId).where('id', '=', runtime.stepId!).execute()
    const params = { tenantId, taskId, agentId, sessionId: runtime.sessionId }
    const proofs = await loadProvenCanonicalTaskStatusMoveAttributions(db, params)
    expect(proofs).toHaveLength(1)
    const revision = await db.selectFrom('audit_revisions').select(['changed_fields', 'after'])
      .where('tenant_id', '=', tenantId).where('id', '=', proofs[0]!.revisionId)
      .executeTakeFirstOrThrow()
    expect(revision.changed_fields).toEqual(expect.arrayContaining(['status', 'completed_at']))
    expect(revision.after).toMatchObject({ status: 'done' })
    for (const mismatch of [{ tenantId: id() }, { agentId: peerAgentId }, { sessionId: id() }]) {
      expect(await loadProvenCanonicalTaskStatusMoveAttributions(db, { ...params, ...mismatch }))
        .toEqual([])
    }
    // A timestamp from before this persisted step cannot be attributed to its completion.
    const step = await db.selectFrom('agent_session_step').select(['completed_at'])
      .where('tenant_id', '=', tenantId).where('id', '=', runtime.stepId!).executeTakeFirstOrThrow()
    await db.updateTable('agent_session_step').set({ started_at: step.completed_at })
      .where('tenant_id', '=', tenantId).where('id', '=', runtime.stepId!).execute()
    expect(await loadProvenCanonicalTaskStatusMoveAttributions(db, params)).toEqual([])
  })

  it('creates a Task result when the unchanged Task timestamp has PostgreSQL microseconds', async () => {
    await sql`UPDATE public.task SET updated_at = '2026-09-30T09:33:52.245992Z'::timestamptz WHERE id = ${taskId}`.execute(
      db
    )
    const expected = await taskUpdatedAt()
    expect(expected).toBe('2026-09-30T09:33:52.245Z')

    const runtimeDb = tenantContextDb
    if (!runtimeDb) throw new Error('Tenant-context test database was not initialized.')
    const raw = await runWithDatabaseTenantContext(
      { tenantId, userId: null, isPlatformAdmin: false },
      () =>
        executeCanonicalAgentTool(
          {
            tenantId,
            agentId,
            toolName: 'task_result_create',
            payload: {
              task_id: taskId,
              result_type: 'markdown',
              title: 'Microsecond Task result create',
              content: 'The exact database Task timestamp remains the CAS anchor.',
              expected_task_updated_at: expected,
            },
          },
          runtimeDb
        )
    )

    expect(raw, raw).toMatch(/^OK: created workspace artifact /)
    const result = await db
      .selectFrom('task_result')
      .select(['id', 'content'])
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', taskId)
      .where('title', '=', 'Microsecond Task result create')
      .executeTakeFirstOrThrow()
    expect(result.content).toBe('The exact database Task timestamp remains the CAS anchor.')
    expect(await taskUpdatedAt()).not.toBe(expected)
  })

  it('rolls back an own-task status change when a mixed-tenant batch contains a foreign task', async () => {
    const foreignTenantId = id()
    const foreignHatId = id()
    const foreignTaskId = id()
    const context = { tenantId, userId: null }
    const runtimeDb = tenantContextDb
    if (!runtimeDb) throw new Error('Tenant-context test database was not initialized.')
    const readOwnMutationEvidence = async () => {
      const [task, revisions, activities] = await Promise.all([
        db
          .selectFrom('task')
          .select(['status', 'updated_at', 'completed_at'])
          .where('tenant_id', '=', tenantId)
          .where('id', '=', taskId)
          .executeTakeFirstOrThrow(),
        db
          .selectFrom('audit_revisions')
          .select('id')
          .where('tenant_id', '=', tenantId)
          .where('table_name', '=', 'task')
          .where('record_pk', '=', taskId)
          .execute(),
        db
          .selectFrom('activity_events')
          .select('id')
          .where('tenant_id', '=', tenantId)
          .where('object_type', '=', 'task')
          .where('object_id', '=', taskId)
          .execute(),
      ])
      return {
        task,
        revisionIds: revisions.map(({ id: revisionId }) => revisionId),
        activityIds: activities.map(({ id: eventId }) => eventId),
      }
    }

    try {
      await ensureTenant(db, foreignTenantId)
      const now = new Date()
      await db
        .insertInto('hats')
        .values({
          id: foreignHatId,
          tenant_id: foreignTenantId,
          name: `Foreign task scope ${foreignHatId.slice(0, 8)}`,
          description: 'Fixture hat for cross-tenant task isolation.',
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
      await db
        .insertInto('task')
        .values({
          id: foreignTaskId,
          tenant_id: foreignTenantId,
          title: 'Foreign-tenant task must remain hidden',
          description: 'Fixture row for a mixed-tenant status batch.',
          status: 'in_progress',
          priority: 'medium',
          hat_id: foreignHatId,
          assigned_agent_id: null,
          agent_loop_version: 'canonical',
          created_at: now,
          updated_at: now,
        } as never)
        .execute()

      const runtimeIdentity = await runWithDatabaseTenantContext(context, () =>
        sql<{ current_user: string; active_tenant_id: string | null }>`
          SELECT current_user::text AS current_user,
                 public.app_current_tenant_id()::text AS active_tenant_id
        `.execute(runtimeDb)
      )
      expect(runtimeIdentity.rows[0]).toEqual({
        current_user: 'sara_app',
        active_tenant_id: tenantId,
      })

      const visibleTaskIds = await runWithDatabaseTenantContext(context, () =>
        runtimeDb
          .selectFrom('task')
          .select('id')
          .where('id', 'in', [taskId, foreignTaskId])
          .execute()
      )
      expect(visibleTaskIds.map(({ id: visibleId }) => visibleId)).toEqual([taskId])

      const foreignTaskBefore = await db
        .selectFrom('task')
        .select(['status', 'updated_at', 'completed_at'])
        .where('tenant_id', '=', foreignTenantId)
        .where('id', '=', foreignTaskId)
        .executeTakeFirstOrThrow()
      const before = await readOwnMutationEvidence()
      const expectedTaskUpdatedAtById = {
        [taskId]: await taskUpdatedAt(taskId),
        [foreignTaskId]: await taskUpdatedAt(foreignTaskId),
      }

      const raw = await runWithDatabaseTenantContext(context, () =>
        executeCanonicalAgentTool(
          {
            tenantId,
            agentId,
            toolName: 'task_status_move',
            payload: {
              task_ids: [taskId, foreignTaskId],
              status: 'done',
              expected_task_updated_at_by_task_id: expectedTaskUpdatedAtById,
            },
          },
          runtimeDb
        )
      )
      expect(structuredToolError(raw)).toMatchObject({ error_code: 'NOT_FOUND' })

      expect(await readOwnMutationEvidence()).toEqual(before)
      const foreignTaskAfter = await db
        .selectFrom('task')
        .select(['status', 'updated_at', 'completed_at'])
        .where('tenant_id', '=', foreignTenantId)
        .where('id', '=', foreignTaskId)
        .executeTakeFirstOrThrow()
      expect(foreignTaskAfter).toEqual(foreignTaskBefore)
    } finally {
      await db.transaction().execute(async (trx) => {
        await sql`SET LOCAL session_replication_role = replica`.execute(trx)
        await trx.deleteFrom('task').where('tenant_id', '=', foreignTenantId).execute()
        await trx.deleteFrom('hats').where('tenant_id', '=', foreignTenantId).execute()
        await trx.deleteFrom('tenant').where('id', '=', foreignTenantId).execute()
      })
    }
  })

  it.each([
    ['pending', 'pending'],
    ['failed', 'failed'],
    ['missing', undefined],
  ] as const)(
    'blocks artifact finalization and Task completion when a required output is %s without mutating state',
    async (_label, outputState) => {
      const artifact = await seedArtifactReference(outputState ? { outputState } : {})
      const resultId = await seedArtifactTaskResult(artifact)
      const beforeResult = await resultRow(resultId)
      const beforeTaskUpdatedAt = await taskUpdatedAt()

      const finalizeRaw = await finalizeResult(resultId, artifact.ownerId)
      const finalizeError = structuredToolError(finalizeRaw)
      expect(finalizeError).toMatchObject({
        error_code: 'EXECUTION_ERROR',
        detected: { task_artifact_readiness_code: 'TASK_ARTIFACT_NOT_READY' },
        runtime_retryable: false,
        planner_retryable: true,
      })
      expect(finalizeError.message).toContain('svg')
      expect(await resultRow(resultId)).toMatchObject({
        status: beforeResult.status,
        updated_at: beforeResult.updated_at,
      })
      expect(await taskUpdatedAt()).toBe(beforeTaskUpdatedAt)

      await db
        .updateTable('task_result')
        .set({ status: 'final' })
        .where('tenant_id', '=', tenantId)
        .where('task_id', '=', taskId)
        .where('id', '=', resultId)
        .execute()
      const beforeDoneResult = await resultRow(resultId)
      const beforeDoneTaskUpdatedAt = await taskUpdatedAt()

      const doneRaw = await moveTaskToDone(artifact.ownerId)
      const doneError = structuredToolError(doneRaw)
      expect(doneError).toMatchObject({
        error_code: 'EXECUTION_ERROR',
        detected: { task_artifact_readiness_code: 'TASK_ARTIFACT_NOT_READY' },
        runtime_retryable: false,
        planner_retryable: true,
      })
      expect(doneError.message).toContain('svg')
      expect(await resultRow(resultId)).toMatchObject({
        status: beforeDoneResult.status,
        updated_at: beforeDoneResult.updated_at,
      })
      const task = await db
        .selectFrom('task')
        .select(['status', 'updated_at'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', taskId)
        .executeTakeFirstOrThrow()
      expect(task.status).toBe('in_progress')
      expect(task.updated_at.toISOString()).toBe(beforeDoneTaskUpdatedAt)
    }
  )

  it('allows exact pinned artifact outputs only when ready for result finalization and Task completion', async () => {
    const artifact = await seedArtifactReference({ outputState: 'ready' })
    const resultId = await seedArtifactTaskResult(artifact)

    expect((await finalizeResult(resultId, artifact.ownerId)).startsWith('OK:')).toBe(true)
    expect((await resultRow(resultId)).status).toBe('final')
    expect((await moveTaskToDone(artifact.ownerId)).startsWith('OK:')).toBe(true)

    const task = await db
      .selectFrom('task')
      .select('status')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()
    expect(task.status).toBe('done')
  })

  it('PPW-301-T02 keeps the first exact artifact revision stable after creating a second native Task Result', async () => {
    const artifact = await seedArtifactReference({ outputState: 'ready' })
    const taskService = new TaskService(db)
    const artifactReader = new CanonicalArtifactService(db as unknown as Kysely<ArtifactDatabase>)
    const artifactContext = { tenant_id: tenantId, owner_user_id: artifact.ownerId }
    const reference = {
      schema: 'task-artifact-ref.v1',
      artifact_ref: artifact.publicId,
      revision_ref: artifact.revisionId,
      required_outputs: ['svg'],
    }
    const firstRaw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        userId: artifact.ownerId,
        toolName: 'task_result_create',
        payload: {
          task_id: taskId,
          result_type: 'artifact_ref',
          title: 'PPW-301 pinned result A',
          content_json: reference,
          status: 'draft',
          expected_task_updated_at: await taskUpdatedAt(),
        },
      },
      db
    )
    expect(firstRaw.startsWith('OK:')).toBe(true)
    // TaskService's result readers use the runtime pool; supply the same owner context
    // as the product request instead of relying on the admin fixture connection.
    const ownerContext = { tenantId, userId: artifact.ownerId, isPlatformAdmin: false }
    const firstRows = await runWithDatabaseTenantContext(ownerContext, () =>
      taskService.listResults(taskId, tenantId)
    )
    expect(firstRows).toHaveLength(1)
    const firstId = firstRows[0]!.id
    expect(firstId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
    )
    const firstBefore = await runWithDatabaseTenantContext(ownerContext, () =>
      taskService.getResultById(firstId, tenantId)
    )
    expect(firstBefore?.content_json).toEqual(reference)
    const pinnedBefore = await artifactReader.resolve(
      artifact.publicId,
      artifactContext,
      artifact.revisionId
    )
    const revisionBefore = await db
      .selectFrom('artifact_revision')
      .select(['id', 'source_manifest', 'source_sha256'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', artifact.revisionId)
      .executeTakeFirstOrThrow()
    expect(pinnedBefore.current_revision.outputs).toHaveLength(1)
    expect(pinnedBefore.current_revision.outputs[0]).toMatchObject({
      state: 'ready',
      asset_version_id: expect.any(String),
      byte_sha256: 'b'.repeat(64),
    })

    const secondRaw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        userId: artifact.ownerId,
        toolName: 'task_result_create',
        payload: {
          task_id: taskId,
          result_type: 'markdown',
          title: 'PPW-301 later result B',
          content: 'A separate result — Grüße 東京.',
          status: 'draft',
          expected_task_updated_at: await taskUpdatedAt(),
        },
      },
      db
    )
    expect(secondRaw.startsWith('OK:')).toBe(true)
    const results = await runWithDatabaseTenantContext(ownerContext, () =>
      taskService.listResults(taskId, tenantId)
    )
    expect(results).toHaveLength(2)
    const secondResult = results.find((row) => row.title === 'PPW-301 later result B')
    expect(secondResult).toBeDefined()
    const secondId = secondResult!.id
    expect(secondId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
    )
    expect(secondId).not.toBe(firstId)
    expect(results.map((row) => row.id).sort()).toEqual([firstId, secondId].sort())
    expect(results.find((row) => row.id === secondId)?.content).toBe(
      'A separate result — Grüße 東京.'
    )
    const firstAfter = results.find((row) => row.id === firstId)
    expect(firstAfter).toEqual(firstBefore)
    expect(firstAfter).toBeDefined()
    const presentation = await loadTaskArtifactRefPresentation(
      firstAfter!,
      artifactContext,
      artifactReader
    )
    expect(presentation).toMatchObject({
      availability: 'available',
      artifact_ref: artifact.publicId,
      revision_ref: artifact.revisionId,
      outputs: [{ format: 'svg', role: 'primary', state: 'ready' }],
    })
    expect(
      await artifactReader.resolve(artifact.publicId, artifactContext, artifact.revisionId)
    ).toEqual(pinnedBefore)
    expect(
      await db
        .selectFrom('artifact_revision')
        .select(['id', 'source_manifest', 'source_sha256'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', artifact.revisionId)
        .executeTakeFirstOrThrow()
    ).toEqual(revisionBefore)
  })

  it('allows superseding a previously final artifact reference that is no longer ready', async () => {
    const owner = await seedArtifactReference({ outputState: 'pending' })
    const resultId = await seedArtifactTaskResult(owner, 'final')
    const beforeResult = await resultRow(resultId)

    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        userId: owner.ownerId,
        toolName: 'task_result_update',
        payload: {
          task_id: taskId,
          result_id: resultId,
          status: 'superseded',
          expected_task_updated_at: await taskUpdatedAt(),
          expected_result_updated_at: beforeResult.updated_at.toISOString(),
        },
      },
      db
    )

    expect(raw.startsWith('OK:')).toBe(true)
    expect((await resultRow(resultId)).status).toBe('superseded')
  })

  it('keeps foreign-owner and foreign-tenant artifact denials neutral', async () => {
    const caller = await seedArtifactReference({ outputState: 'ready' })
    const foreignOwnerArtifact = await seedArtifactReference({ outputState: 'ready' })
    const foreignTenantId = id()
    try {
      const foreignTenantArtifact = await seedArtifactReference({
        artifactTenantId: foreignTenantId,
        outputState: 'ready',
      })
      const references = [foreignOwnerArtifact, foreignTenantArtifact]
      for (const foreign of references) {
        const resultId = await seedArtifactTaskResult(foreign)
        const raw = await finalizeResult(resultId, caller.ownerId)
        const error = structuredToolError(raw)
        expect(error).toMatchObject({
          error_code: 'POLICY_DENIED',
          runtime_retryable: false,
          planner_retryable: false,
        })
        expect(error.message).toBe(
          'Task artifact reference is unavailable under the current owner context.'
        )
        expect(raw).not.toContain(foreign.ownerId)
        expect(raw).not.toContain(foreign.publicId)
        expect(raw).not.toContain(foreign.revisionId)
        expect((await resultRow(resultId)).status).toBe('draft')

        await db
          .updateTable('task_result')
          .set({ status: 'final' })
          .where('tenant_id', '=', tenantId)
          .where('task_id', '=', taskId)
          .where('id', '=', resultId)
          .execute()
        const beforeDoneTaskUpdatedAt = await taskUpdatedAt()
        const doneRaw = await moveTaskToDone(caller.ownerId)
        const doneError = structuredToolError(doneRaw)
        expect(doneError).toMatchObject({
          error_code: 'POLICY_DENIED',
          runtime_retryable: false,
          planner_retryable: false,
        })
        expect(doneError.message).toBe(
          'Task artifact reference is unavailable under the current owner context.'
        )
        expect(doneRaw).not.toContain(foreign.ownerId)
        expect(doneRaw).not.toContain(foreign.publicId)
        expect(doneRaw).not.toContain(foreign.revisionId)
        expect((await resultRow(resultId)).status).toBe('final')
        const task = await db
          .selectFrom('task')
          .select(['status', 'updated_at'])
          .where('tenant_id', '=', tenantId)
          .where('id', '=', taskId)
          .executeTakeFirstOrThrow()
        expect(task.status).toBe('in_progress')
        expect(task.updated_at.toISOString()).toBe(beforeDoneTaskUpdatedAt)

        await db
          .updateTable('task_result')
          .set({ status: 'superseded' })
          .where('tenant_id', '=', tenantId)
          .where('task_id', '=', taskId)
          .where('id', '=', resultId)
          .execute()
      }
    } finally {
      await cleanupArtifactRows(foreignTenantId)
      await cleanupTenant(db, foreignTenantId)
    }
  })

  it('enforces pending outputs through the existing TaskService mutation entrypoints', async () => {
    const artifact = await seedArtifactReference({ outputState: 'pending' })
    const taskService = new TaskService(db)
    const actorContext = {
      traceId: id(),
      actorType: 'ai_employee' as const,
      actorId: agentId,
      principalUserId: artifact.ownerId,
      tenantId,
      source: 'task-artifact-readiness.integration.test',
    }
    const contentJson = {
      schema: 'task-artifact-ref.v1',
      artifact_ref: artifact.publicId,
      revision_ref: artifact.revisionId,
      required_outputs: ['svg'],
    }
    const beforeTaskUpdatedAt = await taskUpdatedAt()
    const rowsBeforeCreate = await db
      .selectFrom('task_result')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', taskId)
      .execute()

    await expect(
      taskService.createResult(
        {
          taskId,
          tenantId,
          resultType: 'artifact_ref',
          title: 'Pending artifact through TaskService',
          contentJson,
          status: 'final',
          expectedTaskUpdatedAt: beforeTaskUpdatedAt,
        },
        actorContext
      )
    ).rejects.toMatchObject({ code: 'TASK_ARTIFACT_NOT_READY' })

    const rowsAfterCreate = await db
      .selectFrom('task_result')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', taskId)
      .execute()
    expect(rowsAfterCreate.map(({ id: resultId }) => resultId)).toEqual(
      rowsBeforeCreate.map(({ id: resultId }) => resultId)
    )
    expect(await taskUpdatedAt()).toBe(beforeTaskUpdatedAt)

    const draftResultId = await seedArtifactTaskResult(artifact)
    const draft = await resultRow(draftResultId)
    await expect(
      taskService.updateResult(
        draftResultId,
        tenantId,
        { status: 'final', expectedUpdatedAt: draft.updated_at },
        actorContext
      )
    ).rejects.toMatchObject({ code: 'TASK_ARTIFACT_NOT_READY' })
    await expect(
      taskService.finalizeResult(
        draftResultId,
        tenantId,
        { expectedUpdatedAt: draft.updated_at },
        actorContext
      )
    ).rejects.toMatchObject({ code: 'TASK_ARTIFACT_NOT_READY' })

    expect(await resultRow(draftResultId)).toMatchObject({
      status: 'draft',
      updated_at: draft.updated_at,
    })
    expect(await taskUpdatedAt()).toBe(beforeTaskUpdatedAt)

    await expect(
      db
        .transaction()
        .execute((trx) =>
          taskService.updateWithinTransaction(
            trx,
            taskId,
            { status: 'done', expectedUpdatedAt: beforeTaskUpdatedAt },
            actorContext,
            tenantId
          )
        )
    ).rejects.toMatchObject({ code: 'TASK_ARTIFACT_NOT_READY' })

    const task = await db
      .selectFrom('task')
      .select(['status', 'updated_at'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()
    expect(task.status).toBe('in_progress')
    expect(task.updated_at.toISOString()).toBe(beforeTaskUpdatedAt)
    expect((await resultRow(draftResultId)).status).toBe('draft')
  })

  it('still refuses a stale Task OCC token with a microsecond timestamp', async () => {
    await sql`UPDATE public.task SET updated_at = '2026-09-30T09:33:52.245992Z'::timestamptz WHERE id = ${taskId}`.execute(
      db
    )
    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_status_move',
        payload: {
          task_ids: [taskId],
          status: 'done',
          expected_task_updated_at_by_task_id: {
            [taskId]: '2026-09-30T09:33:51.245Z',
          },
        },
      },
      db
    )
    expect(raw).toContain('OCC_ERROR')
    const task = await db
      .selectFrom('task')
      .select(['status'])
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()
    expect(task.status).toBe('in_progress')
  })

  it('runs create → update → finalize with the unchanged row and OCC chain', async () => {
    const resultId = await createResultDraft()
    const draft = await resultRow(resultId)
    expect(draft.status).toBe('draft')
    expect(draft.title).toBe('PPW-101 rename regression')

    // update trägt task- UND result-level OCC (verifyResultOwnership, WHERE updated_at-Fence).
    const updatedRaw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_result_update',
        payload: {
          task_id: taskId,
          result_id: resultId,
          content: 'edited body',
          expected_task_updated_at: await taskUpdatedAt(),
          expected_result_updated_at: draft.updated_at.toISOString(),
        },
      },
      db
    )
    expect(updatedRaw.startsWith('OK:')).toBe(true)
    const edited = await resultRow(resultId)
    expect(edited.content).toBe('edited body')
    expect(edited.status).toBe('draft')

    // finalize setzt status 'final' mit demselben Fence.
    const finalizedRaw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_result_finalize',
        payload: {
          task_id: taskId,
          result_id: resultId,
          expected_task_updated_at: await taskUpdatedAt(),
          expected_result_updated_at: edited.updated_at.toISOString(),
        },
      },
      db
    )
    expect(finalizedRaw.startsWith('OK:')).toBe(true)
    const final = await resultRow(resultId)
    expect(final.status).toBe('final')

    const rows = await db
      .selectFrom('task_result')
      .select('id')
      .where('task_id', '=', taskId)
      .execute()
    expect(rows).toHaveLength(1)
  })

  it('pins TaskResult lineage to the server runtime and ignores payload IDs', async () => {
    const runtime = await seedTaskRuntimeLineage()
    const runtimeForStep = (index: number) => ({
      sessionId: runtime.sessionId,
      runId: runtime.runId,
      stepId: runtime.stepIds[index],
    })
    const forgedPins = {
      agent_session_id: id(),
      agent_session_run_id: id(),
      agent_session_step_id: id(),
    }

    const runtimeCreatedId = await createResultDraft(
      'AR14 runtime lineage create',
      taskId,
      agentId,
      { runtime: runtimeForStep(0), payload: forgedPins }
    )
    expect(await readResultLineage(runtimeCreatedId)).toEqual({
      agent_session_id: runtime.sessionId,
      agent_session_run_id: runtime.runId,
      agent_session_step_id: runtime.stepIds[0],
    })

    const runtimeCreated = await resultRow(runtimeCreatedId)
    const updateToFinal = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_result_update',
        payload: {
          task_id: taskId,
          result_id: runtimeCreatedId,
          status: 'final',
          expected_task_updated_at: await taskUpdatedAt(),
          expected_result_updated_at: runtimeCreated.updated_at.toISOString(),
        },
        runtime: runtimeForStep(1),
      },
      db
    )
    expect(updateToFinal.startsWith('OK:')).toBe(true)
    expect(await readResultLineage(runtimeCreatedId)).toEqual({
      agent_session_id: runtime.sessionId,
      agent_session_run_id: runtime.runId,
      agent_session_step_id: runtime.stepIds[1],
    })

    const noRuntimeId = await createResultDraft(
      'AR14 legacy result ignores payload lineage',
      taskId,
      agentId,
      { payload: forgedPins }
    )
    expect(await readResultLineage(noRuntimeId)).toEqual({
      agent_session_id: null,
      agent_session_run_id: null,
      agent_session_step_id: null,
    })

    const noRuntimeDraft = await resultRow(noRuntimeId)
    const finalized = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_result_finalize',
        payload: {
          task_id: taskId,
          result_id: noRuntimeId,
          expected_task_updated_at: await taskUpdatedAt(),
          expected_result_updated_at: noRuntimeDraft.updated_at.toISOString(),
        },
        runtime: runtimeForStep(2),
      },
      db
    )
    expect(finalized.startsWith('OK:')).toBe(true)
    expect(await readResultLineage(noRuntimeId)).toEqual({
      agent_session_id: runtime.sessionId,
      agent_session_run_id: runtime.runId,
      agent_session_step_id: runtime.stepIds[2],
    })

    const alreadyFinal = await resultRow(noRuntimeId)
    const updatedFinal = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_result_update',
        payload: {
          task_id: taskId,
          result_id: noRuntimeId,
          content: 'edited after finalization',
          expected_task_updated_at: await taskUpdatedAt(),
          expected_result_updated_at: alreadyFinal.updated_at.toISOString(),
        },
        runtime: runtimeForStep(3),
      },
      db
    )
    expect(updatedFinal.startsWith('OK:')).toBe(true)
    expect(await readResultLineage(noRuntimeId)).toEqual({
      agent_session_id: runtime.sessionId,
      agent_session_run_id: runtime.runId,
      agent_session_step_id: runtime.stepIds[3],
    })

    const pinnedFinal = await resultRow(noRuntimeId)
    const legacyUpdate = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_result_update',
        payload: {
          task_id: taskId,
          result_id: noRuntimeId,
          content: 'updated without a runtime identity',
          expected_task_updated_at: await taskUpdatedAt(),
          expected_result_updated_at: pinnedFinal.updated_at.toISOString(),
        },
      },
      db
    )
    expect(legacyUpdate.startsWith('OK:')).toBe(true)
    expect(await readResultLineage(noRuntimeId)).toEqual({
      agent_session_id: runtime.sessionId,
      agent_session_run_id: runtime.runId,
      agent_session_step_id: runtime.stepIds[3],
    })
  })

  it('refuses a stale finalize with the unchanged OCC envelope and no second write', async () => {
    const resultId = await createResultDraft()
    const created = await resultRow(resultId)

    const finalizedRaw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_result_finalize',
        payload: {
          task_id: taskId,
          result_id: resultId,
          expected_task_updated_at: await taskUpdatedAt(),
          expected_result_updated_at: created.updated_at.toISOString(),
        },
      },
      db
    )
    expect(finalizedRaw.startsWith('OK:')).toBe(true)

    // Deterministischer Stale-Anker statt Timing-Roulette: updated_at explicit vorziehen, dann
    // mit dem überholten expect erneut finalize — assertOcc muss denselben Envelope werfen wie
    // vor dem Rename.
    const bumped = new Date(Date.now() + 5_000)
    await db
      .updateTable('task_result')
      .set({ updated_at: bumped })
      .where('id', '=', resultId)
      .execute()

    const staleRaw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_result_finalize',
        payload: {
          task_id: taskId,
          result_id: resultId,
          expected_task_updated_at: await taskUpdatedAt(),
          expected_result_updated_at: created.updated_at.toISOString(),
        },
      },
      db
    )
    expect(staleRaw).toContain('changed during generation')

    const after = await resultRow(resultId)
    expect(after.status).toBe('final')
    expect(after.updated_at.toISOString()).toBe(bumped.toISOString())
    const rows = await db
      .selectFrom('task_result')
      .select('id')
      .where('task_id', '=', taskId)
      .execute()
    expect(rows).toHaveLength(1)
  })

  it('creates an ordinary final result without a delegated delivery event', async () => {
    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_result_create',
        payload: {
          task_id: taskId,
          result_type: 'markdown',
          title: 'Ordinary final result',
          content: 'This task has no delegation.',
          status: 'final',
          expected_task_updated_at: await taskUpdatedAt(),
        },
      },
      db
    )
    expect(raw.startsWith('OK:')).toBe(true)

    const finalResult = await db
      .selectFrom('task_result')
      .select(['id', 'status'])
      .where('task_id', '=', taskId)
      .where('title', '=', 'Ordinary final result')
      .executeTakeFirstOrThrow()
    expect(finalResult.status).toBe('final')

    const deliveryEvents = await db
      .selectFrom('agent_session_pending_event')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('event_type', '=', 'employee_delegation.task_result_available')
      .execute()
    expect(deliveryEvents).toHaveLength(0)
  })

  it('allows only the persisted response owner to finalize a delegated root Task result', async () => {
    await seedDelegation()

    const delegatedRootCreate = async (actorId: string, title: string, subprocessId?: string) =>
      executeCanonicalAgentTool(
        {
          tenantId,
          agentId: actorId,
          toolName: 'task_result_create',
          payload: {
            task_id: parentTaskId,
            result_type: 'markdown',
            title,
            content: 'complete delegated root report',
            status: 'final',
            expected_task_updated_at: await taskUpdatedAt(parentTaskId),
          },
          ...(subprocessId
            ? {
                runtime: {
                  sessionId: parentSessionId,
                  runId: parentRunId,
                  subprocessId,
                } as CanonicalAgentExecutorInput['runtime'],
              }
            : {}),
          runtime: {
            ...(await parentResultRuntime('task_result_create')),
            ...(subprocessId ? { subprocessId } : {}),
          } as CanonicalAgentExecutorInput['runtime'],
        },
        db
      )

    const delegateCreate = await delegatedRootCreate(agentId, 'Delegate cannot report')
    expect(delegateCreate).toContain('FINAL_OUTPUT_RESPONSE_OWNER_REQUIRED')
    const peerCreate = await delegatedRootCreate(peerAgentId, 'Peer cannot report')
    expect(peerCreate).toContain('FINAL_OUTPUT_RESPONSE_OWNER_REQUIRED')
    const subprocessCreate = await delegatedRootCreate(
      responseOwnerAgentId,
      'Subprocess cannot report',
      id()
    )
    expect(subprocessCreate).toContain('FINAL_OUTPUT_SUBPROCESS_PROHIBITED')

    const ownerCreate = await delegatedRootCreate(responseOwnerAgentId, 'Owner final report')
    expect(ownerCreate).toContain('DELEGATED_ROOT_RESULT_CHILD_NOT_READY')
    const ownerFinalRows = await db
      .selectFrom('task_result')
      .select(['id', 'status'])
      .where('task_id', '=', parentTaskId)
      .where('title', '=', 'Owner final report')
      .execute()
    expect(ownerFinalRows).toHaveLength(0)

    const updateResultId = await createResultDraft(
      'Delegated root update final',
      parentTaskId,
      responseOwnerAgentId
    )
    const updateDraft = await resultRow(updateResultId, parentTaskId)
    const deniedUpdate = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_result_update',
        payload: {
          task_id: parentTaskId,
          result_id: updateResultId,
          status: 'final',
          expected_task_updated_at: await taskUpdatedAt(parentTaskId),
          expected_result_updated_at: updateDraft.updated_at.toISOString(),
        },
      },
      db
    )
    expect(deniedUpdate).toContain('FINAL_OUTPUT_RESPONSE_OWNER_REQUIRED')
    expect((await resultRow(updateResultId, parentTaskId)).status).toBe('draft')

    const ownerUpdate = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId: responseOwnerAgentId,
        toolName: 'task_result_update',
        payload: {
          task_id: parentTaskId,
          result_id: updateResultId,
          status: 'final',
          expected_task_updated_at: await taskUpdatedAt(parentTaskId),
          expected_result_updated_at: updateDraft.updated_at.toISOString(),
        },
        runtime: await parentResultRuntime('task_result_update'),
      },
      db
    )
    expect(ownerUpdate).toContain('DELEGATED_ROOT_RESULT_CHILD_NOT_READY')
    expect((await resultRow(updateResultId, parentTaskId)).status).toBe('draft')

    const finalizeResultId = await createResultDraft(
      'Delegated root finalize final',
      parentTaskId,
      responseOwnerAgentId
    )
    const finalizeDraft = await resultRow(finalizeResultId, parentTaskId)
    const deniedFinalize = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId: peerAgentId,
        toolName: 'task_result_finalize',
        payload: {
          task_id: parentTaskId,
          result_id: finalizeResultId,
          expected_task_updated_at: await taskUpdatedAt(parentTaskId),
          expected_result_updated_at: finalizeDraft.updated_at.toISOString(),
        },
      },
      db
    )
    expect(deniedFinalize).toContain('FINAL_OUTPUT_RESPONSE_OWNER_REQUIRED')
    expect((await resultRow(finalizeResultId, parentTaskId)).status).toBe('draft')

    const deniedSubprocessFinalize = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId: responseOwnerAgentId,
        toolName: 'task_result_finalize',
        payload: {
          task_id: parentTaskId,
          result_id: finalizeResultId,
          expected_task_updated_at: await taskUpdatedAt(parentTaskId),
          expected_result_updated_at: finalizeDraft.updated_at.toISOString(),
        },
        runtime: {
          sessionId: parentSessionId,
          runId: parentRunId,
          subprocessId: id(),
        } as CanonicalAgentExecutorInput['runtime'],
      },
      db
    )
    expect(deniedSubprocessFinalize).toContain('FINAL_OUTPUT_SUBPROCESS_PROHIBITED')
    expect((await resultRow(finalizeResultId, parentTaskId)).status).toBe('draft')

    const ownerFinalize = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId: responseOwnerAgentId,
        toolName: 'task_result_finalize',
        payload: {
          task_id: parentTaskId,
          result_id: finalizeResultId,
          expected_task_updated_at: await taskUpdatedAt(parentTaskId),
          expected_result_updated_at: finalizeDraft.updated_at.toISOString(),
        },
        runtime: await parentResultRuntime('task_result_finalize'),
      },
      db
    )
    expect(ownerFinalize).toContain('DELEGATED_ROOT_RESULT_CHILD_NOT_READY')
    expect((await resultRow(finalizeResultId, parentTaskId)).status).toBe('draft')
  })

  it('binds current required child results on delegated-root create, update, and finalize', async () => {
    await seedDelegation({ type: 'object' }, { reviewerEmployeeId: null })
    const firstBinding = await createReadyDelegatedChildResult('First required child result')

    const missingCreate = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId: responseOwnerAgentId,
        toolName: 'task_result_create',
        payload: {
          task_id: parentTaskId,
          result_type: 'markdown',
          title: 'Missing child binding',
          content: 'This write must not happen.',
          status: 'final',
          expected_task_updated_at: await taskUpdatedAt(parentTaskId),
        },
        runtime: await parentResultRuntime('task_result_create'),
      },
      db
    )
    const missingCreateError = JSON.parse(missingCreate) as Record<string, any>
    expect(missingCreateError).toMatchObject({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      planner_retryable: true,
      detected: {
        delegated_root_binding_error: 'missing_or_stale_child_result_bindings',
        current_child_result_bindings: [firstBinding],
      },
    })
    expect(
      await db
        .selectFrom('task_result')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('task_id', '=', parentTaskId)
        .where('title', '=', 'Missing child binding')
        .execute()
    ).toHaveLength(0)

    const forgedMetadata = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId: responseOwnerAgentId,
        toolName: 'task_result_create',
        payload: {
          task_id: parentTaskId,
          result_type: 'markdown',
          title: 'Forged metadata binding',
          content: 'A model cannot populate the server-owned receipt.',
          metadata_json: { [DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY]: { forged: true } },
          status: 'final',
          expected_task_updated_at: await taskUpdatedAt(parentTaskId),
        },
        runtime: await parentResultRuntime('task_result_create'),
      },
      db
    )
    expect(JSON.parse(forgedMetadata)).toMatchObject({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      planner_retryable: true,
    })

    const staleCreate = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId: responseOwnerAgentId,
        toolName: 'task_result_create',
        payload: {
          task_id: parentTaskId,
          result_type: 'markdown',
          title: 'Stale child binding',
          content: 'A stale digest must not finalize.',
          status: 'final',
          child_result_bindings: [{ ...firstBinding, content_hash: '0'.repeat(64) }],
          expected_task_updated_at: await taskUpdatedAt(parentTaskId),
        },
        runtime: await parentResultRuntime('task_result_create'),
      },
      db
    )
    expect(JSON.parse(staleCreate)).toMatchObject({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      planner_retryable: true,
      detected: { current_child_result_bindings: [firstBinding] },
    })

    const created = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId: responseOwnerAgentId,
        toolName: 'task_result_create',
        payload: {
          task_id: parentTaskId,
          result_type: 'markdown',
          title: 'Bound parent result',
          content: 'This result records the exact required child result consumed.',
          metadata_json: { source_label: 'parent-result-test' },
          status: 'final',
          child_result_bindings: [firstBinding],
          expected_task_updated_at: await taskUpdatedAt(parentTaskId),
        },
        runtime: await parentResultRuntime('task_result_create'),
      },
      db
    )
    expect(created.startsWith('OK:')).toBe(true)
    const parentResultId = (
      await db
        .selectFrom('task_result')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .where('task_id', '=', parentTaskId)
        .where('title', '=', 'Bound parent result')
        .executeTakeFirstOrThrow()
    ).id
    const persistedParent = await db
      .selectFrom('task_result')
      .select(['status', 'metadata_json'])
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', parentTaskId)
      .where('id', '=', parentResultId)
      .executeTakeFirstOrThrow()
    expect(persistedParent.status).toBe('final')
    expect(persistedParent.metadata_json).toMatchObject({
      source_label: 'parent-result-test',
      [DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY]: {
        schema: 'sara.delegated-root-result-bindings.v2',
        tenant_id: tenantId,
        parent_task_id: parentTaskId,
        parent_session_id: parentSessionId,
        parent_run_id: parentRunId,
        actor_employee_id: responseOwnerAgentId,
        child_results: [firstBinding],
        subprocess_results: [],
      },
    })

    const newerBinding = await createReadyDelegatedChildResult('New current child result')
    const currentParentRow = await resultRow(parentResultId, parentTaskId)
    const staleUpdate = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId: responseOwnerAgentId,
        toolName: 'task_result_update',
        payload: {
          task_id: parentTaskId,
          result_id: parentResultId,
          status: 'final',
          content: 'Stale child references must not be accepted.',
          child_result_bindings: [firstBinding],
          expected_task_updated_at: await taskUpdatedAt(parentTaskId),
          expected_result_updated_at: currentParentRow.updated_at.toISOString(),
        },
        runtime: await parentResultRuntime('task_result_update'),
      },
      db
    )
    expect(JSON.parse(staleUpdate)).toMatchObject({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      planner_retryable: true,
      detected: { current_child_result_bindings: [newerBinding] },
    })
    expect((await resultRow(parentResultId, parentTaskId)).content).toBe(
      'This result records the exact required child result consumed.'
    )

    const currentParentRowForUpdate = await resultRow(parentResultId, parentTaskId)
    const updated = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId: responseOwnerAgentId,
        toolName: 'task_result_update',
        payload: {
          task_id: parentTaskId,
          result_id: parentResultId,
          status: 'final',
          content: 'Updated with the current child result.',
          child_result_bindings: [newerBinding],
          expected_task_updated_at: await taskUpdatedAt(parentTaskId),
          expected_result_updated_at: currentParentRowForUpdate.updated_at.toISOString(),
        },
        runtime: await parentResultRuntime('task_result_update'),
      },
      db
    )
    expect(updated.startsWith('OK:')).toBe(true)

    const updatedParentRow = await resultRow(parentResultId, parentTaskId)
    const refinalized = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId: responseOwnerAgentId,
        toolName: 'task_result_finalize',
        payload: {
          task_id: parentTaskId,
          result_id: parentResultId,
          child_result_bindings: [newerBinding],
          expected_task_updated_at: await taskUpdatedAt(parentTaskId),
          expected_result_updated_at: updatedParentRow.updated_at.toISOString(),
        },
        runtime: await parentResultRuntime('task_result_finalize'),
      },
      db
    )
    expect(refinalized.startsWith('OK:')).toBe(true)
    expect((await resultRow(parentResultId, parentTaskId)).metadata_json).toMatchObject({
      [DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY]: {
        child_results: [newerBinding],
      },
    })

    const draftId = await createResultDraft(
      'Bound parent finalize',
      parentTaskId,
      responseOwnerAgentId
    )
    const draftRow = await resultRow(draftId, parentTaskId)
    const missingFinalize = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId: responseOwnerAgentId,
        toolName: 'task_result_finalize',
        payload: {
          task_id: parentTaskId,
          result_id: draftId,
          expected_task_updated_at: await taskUpdatedAt(parentTaskId),
          expected_result_updated_at: draftRow.updated_at.toISOString(),
        },
        runtime: await parentResultRuntime('task_result_finalize'),
      },
      db
    )
    expect(JSON.parse(missingFinalize)).toMatchObject({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      planner_retryable: true,
      detected: { current_child_result_bindings: [newerBinding] },
    })
    expect((await resultRow(draftId, parentTaskId)).status).toBe('draft')

    const finalDraftRow = await resultRow(draftId, parentTaskId)
    const finalized = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId: responseOwnerAgentId,
        toolName: 'task_result_finalize',
        payload: {
          task_id: parentTaskId,
          result_id: draftId,
          child_result_bindings: [newerBinding],
          expected_task_updated_at: await taskUpdatedAt(parentTaskId),
          expected_result_updated_at: finalDraftRow.updated_at.toISOString(),
        },
        runtime: await parentResultRuntime('task_result_finalize'),
      },
      db
    )
    expect(finalized.startsWith('OK:')).toBe(true)
    expect((await resultRow(draftId, parentTaskId)).status).toBe('final')
  })

  it('binds only the exact delivered subprocess results visible to the delegated root model', async () => {
    await seedDelegation({ type: 'object' }, { reviewerEmployeeId: null })
    const taskBinding = await createReadyDelegatedChildResult('Subprocess-bound child Task')
    const subprocessBinding = await seedReadySubprocessResultForParent()

    const submitRootCreate = async (title: string, subprocessResultBindings?: unknown) =>
      executeCanonicalAgentTool(
        {
          tenantId,
          agentId: responseOwnerAgentId,
          toolName: 'task_result_create',
          payload: {
            task_id: parentTaskId,
            result_type: 'markdown',
            title,
            content: 'This final report explicitly consumes its exact child sources.',
            status: 'final',
            child_result_bindings: [taskBinding],
            ...(subprocessResultBindings === undefined
              ? {}
              : { subprocess_result_bindings: subprocessResultBindings }),
            expected_task_updated_at: await taskUpdatedAt(parentTaskId),
          },
          runtime: await parentResultRuntime('task_result_create'),
        },
        db
      )

    const missing = await submitRootCreate('Missing subprocess binding')
    expect(JSON.parse(missing)).toMatchObject({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      planner_retryable: true,
      detected: {
        delegated_root_binding_error: 'missing_or_stale_subprocess_result_bindings',
        current_subprocess_result_bindings: [subprocessBinding],
      },
    })

    const forged = await submitRootCreate('Forged subprocess hash', [
      { ...subprocessBinding, content_hash: `sha256:${'0'.repeat(64)}` },
    ])
    expect(JSON.parse(forged)).toMatchObject({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      planner_retryable: true,
      detected: { current_subprocess_result_bindings: [subprocessBinding] },
    })

    const created = await submitRootCreate('Bound subprocess result', [subprocessBinding])
    expect(created.startsWith('OK:')).toBe(true)
    const parentResultId = (
      await db
        .selectFrom('task_result')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('task_id', '=', parentTaskId)
        .where('title', '=', 'Bound subprocess result')
        .executeTakeFirstOrThrow()
    ).id
    expect((await resultRow(parentResultId, parentTaskId)).status).toBe('final')
    const createdMetadata = await db
      .selectFrom('task_result')
      .select('metadata_json')
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', parentTaskId)
      .where('id', '=', parentResultId)
      .executeTakeFirstOrThrow()
    expect(createdMetadata.metadata_json).toMatchObject({
      [DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY]: {
        schema: 'sara.delegated-root-result-bindings.v2',
        subprocess_results: [subprocessBinding],
      },
    })

    const createdRow = await resultRow(parentResultId, parentTaskId)
    const updated = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId: responseOwnerAgentId,
        toolName: 'task_result_update',
        payload: {
          task_id: parentTaskId,
          result_id: parentResultId,
          status: 'final',
          content: 'Updated while preserving the exact consumed subprocess result.',
          child_result_bindings: [taskBinding],
          subprocess_result_bindings: [subprocessBinding],
          expected_task_updated_at: await taskUpdatedAt(parentTaskId),
          expected_result_updated_at: createdRow.updated_at.toISOString(),
        },
        runtime: await parentResultRuntime('task_result_update'),
      },
      db
    )
    expect(updated.startsWith('OK:')).toBe(true)

    const updatedRow = await resultRow(parentResultId, parentTaskId)
    const refinalized = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId: responseOwnerAgentId,
        toolName: 'task_result_finalize',
        payload: {
          task_id: parentTaskId,
          result_id: parentResultId,
          child_result_bindings: [taskBinding],
          subprocess_result_bindings: [subprocessBinding],
          expected_task_updated_at: await taskUpdatedAt(parentTaskId),
          expected_result_updated_at: updatedRow.updated_at.toISOString(),
        },
        runtime: await parentResultRuntime('task_result_finalize'),
      },
      db
    )
    expect(refinalized.startsWith('OK:')).toBe(true)
    const finalMetadata = await db
      .selectFrom('task_result')
      .select('metadata_json')
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', parentTaskId)
      .where('id', '=', parentResultId)
      .executeTakeFirstOrThrow()
    expect(finalMetadata.metadata_json).toMatchObject({
      [DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY]: {
        child_results: [taskBinding],
        subprocess_results: [subprocessBinding],
      },
    })

    const completed = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId: responseOwnerAgentId,
        toolName: 'task_status_move',
        payload: {
          task_ids: [parentTaskId],
          status: 'done',
          expected_task_updated_at_by_task_id: {
            [parentTaskId]: await taskUpdatedAt(parentTaskId),
          },
        },
        runtime: await parentResultRuntime('task_status_move'),
      },
      db
    )
    expect(completed).toBe('OK: moved 1 task(s) to done')
    expect(
      await db
        .selectFrom('task')
        .select('status')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', parentTaskId)
        .executeTakeFirstOrThrow()
    ).toEqual({ status: 'done' })
  })

  it('requires the current final subprocess binding envelope before an ordinary root Task can complete', async () => {
    const runtime = await seedTaskResultRuntime(taskId, agentId)
    const subprocessBinding = await seedReadySubprocessResultForParent({
      parentRuntime: runtime,
      ownerEmployeeId: agentId,
    })
    const created = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_result_create',
        payload: {
          task_id: taskId,
          result_type: 'markdown',
          title: 'Research-only root result',
          content: 'This result consumes the current Research output.',
          status: 'final',
          subprocess_result_bindings: [subprocessBinding],
          expected_task_updated_at: await taskUpdatedAt(),
        },
        runtime,
      },
      db
    )
    expect(created.startsWith('OK:')).toBe(true)

    const result = await db
      .selectFrom('task_result')
      .select(['id', 'metadata_json'])
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', taskId)
      .where('title', '=', 'Research-only root result')
      .executeTakeFirstOrThrow()
    const originalMetadata = result.metadata_json as Record<string, unknown>
    const bindingEnvelope = originalMetadata[DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY] as Record<
      string,
      unknown
    >

    const { [DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY]: _removedBinding, ...unboundMetadata } =
      originalMetadata
    await db
      .updateTable('task_result')
      .set({ metadata_json: unboundMetadata })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', result.id)
      .execute()
    const missingBinding = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_status_move',
        payload: {
          task_ids: [taskId],
          status: 'done',
          expected_task_updated_at_by_task_id: { [taskId]: await taskUpdatedAt() },
        },
        runtime: await parentResultRuntime('task_status_move', runtime),
      },
      db
    )
    expect(JSON.parse(missingBinding)).toMatchObject({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      planner_retryable: true,
      detected: {
        delegated_root_binding_error: 'missing_or_stale_subprocess_result_bindings',
        current_subprocess_result_bindings: [subprocessBinding],
      },
    })
    expect(
      await db
        .selectFrom('task')
        .select('status')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', taskId)
        .executeTakeFirstOrThrow()
    ).toEqual({ status: 'in_progress' })

    const wrongSessionMetadata = {
      ...originalMetadata,
      [DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY]: {
        ...bindingEnvelope,
        parent_session_id: id(),
      },
    }
    await db
      .updateTable('task_result')
      .set({ metadata_json: wrongSessionMetadata })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', result.id)
      .execute()
    const wrongSession = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_status_move',
        payload: {
          task_ids: [taskId],
          status: 'done',
          expected_task_updated_at_by_task_id: { [taskId]: await taskUpdatedAt() },
        },
        runtime: await parentResultRuntime('task_status_move', runtime),
      },
      db
    )
    expect(JSON.parse(wrongSession)).toMatchObject({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      planner_retryable: true,
      detected: { delegated_root_binding_error: 'final_result_parent_binding_mismatch' },
    })

    await db
      .updateTable('task_result')
      .set({ metadata_json: originalMetadata })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', result.id)
      .execute()
    const completed = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_status_move',
        payload: {
          task_ids: [taskId],
          status: 'done',
          expected_task_updated_at_by_task_id: { [taskId]: await taskUpdatedAt() },
        },
        runtime: await parentResultRuntime('task_status_move', runtime),
      },
      db
    )
    expect(completed).toBe('OK: moved 1 task(s) to done')
  })

  it('binds a delegated Task subprocess result without imposing its incoming response owner', async () => {
    await seedDelegation()
    const runtime = await seedTaskResultRuntime(taskId, agentId)
    const subprocessBinding = await seedReadySubprocessResultForParent({
      parentRuntime: runtime,
      ownerEmployeeId: agentId,
    })
    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_result_create',
        payload: {
          task_id: taskId,
          result_type: 'markdown',
          title: 'Subprocess-only delegated Task result',
          content: 'This delegated Task consumes its exact Research subprocess result.',
          status: 'final',
          child_result_bindings: [],
          subprocess_result_bindings: [subprocessBinding],
          expected_task_updated_at: await taskUpdatedAt(taskId),
        },
        runtime,
      },
      db
    )

    expect(raw.startsWith('OK:')).toBe(true)
    const metadata = await db
      .selectFrom('task_result')
      .select('metadata_json')
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', taskId)
      .where('title', '=', 'Subprocess-only delegated Task result')
      .executeTakeFirstOrThrow()
    expect(metadata.metadata_json).toMatchObject({
      [DELEGATED_CHILD_RESULT_BINDING_METADATA_KEY]: {
        schema: 'sara.delegated-root-result-bindings.v2',
        child_results: [],
        subprocess_results: [subprocessBinding],
      },
    })
  })

  it('requires the current runtime for a delegated Task with a subprocess but no outgoing Task child', async () => {
    await seedDelegation()
    const runtime = await seedTaskResultRuntime(taskId, agentId)
    await seedReadySubprocessResultForParent({ parentRuntime: runtime, ownerEmployeeId: agentId })
    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_result_create',
        payload: {
          task_id: taskId,
          result_type: 'markdown',
          title: 'Missing delegated Task runtime',
          content: 'This must not finalize without the current session authority.',
          status: 'final',
          expected_task_updated_at: await taskUpdatedAt(taskId),
        },
      },
      db
    )

    expect(raw).toContain('DELEGATED_ROOT_RESULT_RUNTIME_REQUIRED')
    expect(
      await db
        .selectFrom('task_result')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('task_id', '=', taskId)
        .where('title', '=', 'Missing delegated Task runtime')
        .execute()
    ).toHaveLength(0)
  })

  it('denies foreign-owner and wrong-parent-session subprocess-only assertions', async () => {
    await seedDelegation()
    const runtime = await seedTaskResultRuntime(taskId, agentId)
    const subprocessBinding = await seedReadySubprocessResultForParent({
      parentRuntime: runtime,
      ownerEmployeeId: agentId,
    })
    const foreign = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId: peerAgentId,
        toolName: 'task_result_create',
        payload: {
          task_id: taskId,
          result_type: 'markdown',
          title: 'Foreign subprocess-only actor',
          content: 'A different employee cannot bind this subprocess.',
          status: 'final',
          subprocess_result_bindings: [subprocessBinding],
          expected_task_updated_at: await taskUpdatedAt(taskId),
        },
        runtime,
      },
      db
    )
    expect(foreign).toContain('DELEGATED_ROOT_RESULT_SUBPROCESS_BINDING_INVALID')

    const wrongSourceRuntime = await seedTaskResultRuntime(taskId, agentId, parentTaskId)
    const wrongSourceBinding = await seedReadySubprocessResultForParent({
      parentRuntime: wrongSourceRuntime,
      ownerEmployeeId: agentId,
    })
    const wrongSource = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_result_create',
        payload: {
          task_id: taskId,
          result_type: 'markdown',
          title: 'Wrong subprocess parent session',
          content: 'A session for another Task cannot authorize this result.',
          status: 'final',
          subprocess_result_bindings: [wrongSourceBinding],
          expected_task_updated_at: await taskUpdatedAt(taskId),
        },
        runtime: wrongSourceRuntime,
      },
      db
    )
    expect(wrongSource).toContain('DELEGATED_ROOT_RESULT_PARENT_SESSION_INVALID')
  })

  it('requires a current accepted Review when the outgoing delegation names a reviewer', async () => {
    await seedDelegation()
    const binding = await createReadyDelegatedChildResult('Reviewed child result required')
    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId: responseOwnerAgentId,
        toolName: 'task_result_create',
        payload: {
          task_id: parentTaskId,
          result_type: 'markdown',
          title: 'Missing accepted Review',
          content: 'A reviewer was assigned, so this must stay unfinalized.',
          status: 'final',
          child_result_bindings: [binding],
          expected_task_updated_at: await taskUpdatedAt(parentTaskId),
        },
        runtime: await parentResultRuntime('task_result_create'),
      },
      db
    )
    expect(raw).toContain('DELEGATED_ROOT_RESULT_CHILD_REVIEW_REQUIRED')
    expect(
      await db
        .selectFrom('task_result')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('task_id', '=', parentTaskId)
        .where('title', '=', 'Missing accepted Review')
        .execute()
    ).toHaveLength(0)
  })

  it('keeps a delivered legacy subprocess result readable but never fabricates its missing hash', async () => {
    await seedDelegation({ type: 'object' }, { reviewerEmployeeId: null })
    const taskBinding = await createReadyDelegatedChildResult('Legacy subprocess child Task')
    const unavailable = await seedReadySubprocessResultForParent({
      terminalStatus: 'needs_input',
      resultJson: { question_ref: 'question:legacy' },
    })
    expect(unavailable.content_hash).toBeNull()

    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId: responseOwnerAgentId,
        toolName: 'task_result_create',
        payload: {
          task_id: parentTaskId,
          result_type: 'markdown',
          title: 'No fabricated subprocess hash',
          content: 'A delivered result without a canonical identity cannot be bound.',
          status: 'final',
          child_result_bindings: [taskBinding],
          expected_task_updated_at: await taskUpdatedAt(parentTaskId),
        },
        runtime: await parentResultRuntime('task_result_create'),
      },
      db
    )
    expect(raw).toContain('DELEGATED_ROOT_RESULT_SUBPROCESS_HASH_UNAVAILABLE')
    expect(
      await db
        .selectFrom('task_result')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('task_id', '=', parentTaskId)
        .where('title', '=', 'No fabricated subprocess hash')
        .execute()
    ).toHaveLength(0)
  })

  it('validates delegated final result JSON before delivery across executor and TaskService writes', async () => {
    await seedDelegation({
      type: 'object',
      properties: { summary: { type: 'string' } },
      required: ['summary'],
      additionalProperties: false,
    })

    const schemaFailure = async (raw: string) => {
      const parsed = JSON.parse(raw) as {
        error_code: string
        detected?: { issue_refs?: string[] }
        runtime_retryable: boolean
        planner_retryable: boolean
      }
      expect(parsed).toMatchObject({
        error_code: 'SCHEMA_VALIDATION_FAILED',
        runtime_retryable: false,
        planner_retryable: true,
      })
      return parsed
    }

    const beforeCreate = await taskUpdatedAt()
    const missingJson = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_result_create',
        payload: {
          task_id: taskId,
          result_type: 'markdown',
          title: 'Delegated final missing JSON',
          content: 'Plain text must not satisfy this delegation.',
          status: 'final',
          expected_task_updated_at: beforeCreate,
        },
      },
      db
    )
    expect((await schemaFailure(missingJson)).detected?.issue_refs).toContain(
      'content_json:required'
    )

    const invalidJson = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_result_create',
        payload: {
          task_id: taskId,
          result_type: 'markdown',
          title: 'Delegated final invalid JSON',
          content: 'This text does not repair its invalid structured result.',
          content_json: { detail: 'summary is missing' },
          status: 'final',
          expected_task_updated_at: beforeCreate,
        },
      },
      db
    )
    expect((await schemaFailure(invalidJson)).detected?.issue_refs).toContain('/:required')
    expect(await taskUpdatedAt()).toBe(beforeCreate)

    const rejectedRows = await db
      .selectFrom('task_result')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', taskId)
      .where('title', 'in', ['Delegated final missing JSON', 'Delegated final invalid JSON'])
      .execute()
    expect(rejectedRows).toHaveLength(0)
    const noRejectedDelivery = await db
      .selectFrom('agent_session_pending_event')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('event_type', '=', 'employee_delegation.task_result_available')
      .execute()
    expect(noRejectedDelivery).toHaveLength(0)

    const validToolResult = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_result_create',
        payload: {
          task_id: taskId,
          result_type: 'markdown',
          title: 'Delegated final valid JSON',
          content: 'Readable prose remains available alongside the structured result.',
          content_json: { summary: 'valid child result' },
          status: 'final',
          expected_task_updated_at: await taskUpdatedAt(),
        },
      },
      db
    )
    expect(validToolResult.startsWith('OK:')).toBe(true)

    const taskService = new TaskService(db)
    const actorContext = {
      actorType: 'ai_employee' as const,
      actorId: agentId,
      tenantId,
      source: 'api' as const,
      traceId: 'delegated-result-schema-test',
    }
    await expect(
      taskService.createResult(
        {
          taskId,
          tenantId,
          resultType: 'markdown',
          title: 'TaskService delegated final invalid create',
          contentJson: { detail: 'summary is missing' },
          status: 'final',
        },
        actorContext
      )
    ).rejects.toMatchObject({ code: 'SCHEMA_VALIDATION_FAILED', statusCode: 400 })
    const rejectedServiceCreate = await db
      .selectFrom('task_result')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', taskId)
      .where('title', '=', 'TaskService delegated final invalid create')
      .execute()
    expect(rejectedServiceCreate).toHaveLength(0)

    const validServiceResult = await taskService.createResult(
      {
        taskId,
        tenantId,
        resultType: 'markdown',
        title: 'TaskService delegated final valid create',
        content: 'The service accepts schema-valid JSON.',
        contentJson: { summary: 'valid service result' },
        status: 'final',
      },
      actorContext
    )
    expect(validServiceResult.status).toBe('final')

    const updateDraft = await taskService.createResult(
      {
        taskId,
        tenantId,
        resultType: 'markdown',
        title: 'TaskService delegated update draft',
        contentJson: { summary: 'draft value' },
        status: 'draft',
      },
      actorContext
    )
    await expect(
      taskService.updateResult(updateDraft.id, tenantId, {
        contentJson: { detail: 'summary is missing' },
        status: 'final',
        expectedUpdatedAt: updateDraft.updated_at,
      })
    ).rejects.toMatchObject({ code: 'SCHEMA_VALIDATION_FAILED', statusCode: 400 })
    const updateAfter = await db
      .selectFrom('task_result')
      .select(['status', 'content_json'])
      .where('id', '=', updateDraft.id)
      .executeTakeFirstOrThrow()
    expect(updateAfter).toMatchObject({ status: 'draft', content_json: { summary: 'draft value' } })

    const finalizeDraft = await taskService.createResult(
      {
        taskId,
        tenantId,
        resultType: 'markdown',
        title: 'TaskService delegated finalize draft',
        status: 'draft',
      },
      actorContext
    )
    await expect(
      taskService.finalizeResult(finalizeDraft.id, tenantId, {
        expectedUpdatedAt: finalizeDraft.updated_at,
      })
    ).rejects.toMatchObject({ code: 'SCHEMA_VALIDATION_FAILED', statusCode: 400 })
    const finalizeAfter = await db
      .selectFrom('task_result')
      .select(['status', 'content_json'])
      .where('id', '=', finalizeDraft.id)
      .executeTakeFirstOrThrow()
    expect(finalizeAfter).toMatchObject({ status: 'draft', content_json: null })

    const deliveredEvents = await db
      .selectFrom('agent_session_pending_event')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('event_type', '=', 'employee_delegation.task_result_available')
      .execute()
    expect(deliveredEvents).toHaveLength(2)
  })

  it('preserves non-delegated final result behavior without structured JSON', async () => {
    const raw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_result_create',
        payload: {
          task_id: taskId,
          result_type: 'markdown',
          title: 'Non-delegated final text-only result',
          content: 'Existing non-delegated text-only behavior is preserved.',
          status: 'final',
          expected_task_updated_at: await taskUpdatedAt(),
        },
      },
      db
    )
    expect(raw.startsWith('OK:')).toBe(true)

    const taskService = new TaskService(db)
    const serviceResult = await taskService.createResult({
      taskId,
      tenantId,
      resultType: 'markdown',
      title: 'Non-delegated TaskService text-only final result',
      content: 'Service behavior is preserved too.',
      status: 'final',
    })
    expect(serviceResult.status).toBe('final')
    expect(serviceResult.content_json).toBeNull()

    const parentEvents = await db
      .selectFrom('agent_session_pending_event')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('event_type', '=', 'employee_delegation.task_result_available')
      .execute()
    expect(parentEvents).toHaveLength(0)
  })

  it('delivers each delegated result final transition once into the live parent-session wake inbox', async () => {
    await seedDelegation()
    const fullBody = `begin-${'x'.repeat(64 * 1024 + 17)}-end`

    const createFinalRaw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_result_create',
        payload: {
          task_id: taskId,
          result_type: 'markdown',
          title: 'Final at create',
          content: fullBody,
          content_json: { entire_body: fullBody, evidence: ['complete'] },
          metadata_json: { source_label: 'task_result.final' },
          status: 'final',
          expected_task_updated_at: await taskUpdatedAt(),
        },
      },
      db
    )
    expect(createFinalRaw.startsWith('OK:')).toBe(true)
    const createFinalId = (
      await db
        .selectFrom('task_result')
        .select(['id'])
        .where('task_id', '=', taskId)
        .where('title', '=', 'Final at create')
        .executeTakeFirstOrThrow()
    ).id

    const updateFinalId = await createResultDraft('Update final result')
    const updateDraft = await resultRow(updateFinalId)
    const updateFinalRaw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_result_update',
        payload: {
          task_id: taskId,
          result_id: updateFinalId,
          content: 'finalized by update',
          content_json: { complete: true },
          status: 'final',
          expected_task_updated_at: await taskUpdatedAt(),
          expected_result_updated_at: updateDraft.updated_at.toISOString(),
        },
      },
      db
    )
    expect(updateFinalRaw.startsWith('OK:')).toBe(true)

    const finalizeId = await createResultDraft('Finalize final result')
    let finalizeDraft = await resultRow(finalizeId)
    const structureFinalizeRaw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_result_update',
        payload: {
          task_id: taskId,
          result_id: finalizeId,
          content_json: { complete: true },
          expected_task_updated_at: await taskUpdatedAt(),
          expected_result_updated_at: finalizeDraft.updated_at.toISOString(),
        },
      },
      db
    )
    expect(structureFinalizeRaw.startsWith('OK:')).toBe(true)
    finalizeDraft = await resultRow(finalizeId)
    const finalizeRaw = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_result_finalize',
        payload: {
          task_id: taskId,
          result_id: finalizeId,
          expected_task_updated_at: await taskUpdatedAt(),
          expected_result_updated_at: finalizeDraft.updated_at.toISOString(),
        },
      },
      db
    )
    expect(finalizeRaw.startsWith('OK:')).toBe(true)

    const retryOutcome = await db.transaction().execute((trx) =>
      deliverFinalDelegatedTaskResultInTransaction({
        db: trx,
        tenantId,
        taskId,
        resultId: createFinalId,
      })
    )
    expect(retryOutcome).toBe('already_delivered')

    const liveInbox = await loadDueSessionWakeCausesForRun({
      db,
      tenantId,
      sessionId: parentSessionId,
      runId: parentRunId,
      runLeaseOwner: parentRunLeaseOwner,
      runLeaseGeneration: parentRunLeaseGeneration,
      now: () => new Date(Date.now() + 1_000),
    })
    expect(liveInbox.outcome).toBe('ready')
    if (liveInbox.outcome !== 'ready') throw new Error('Expected delegated result wake causes.')
    expect(liveInbox.causes).toHaveLength(3)
    expect(liveInbox.causes.map((cause) => cause.eventType)).toEqual([
      'employee_delegation.task_result_available',
      'employee_delegation.task_result_available',
      'employee_delegation.task_result_available',
    ])

    const deliveredByResultId = new Map(
      liveInbox.causes.map((cause) => {
        const payload = cause.payload as {
          schema: string
          source_label: string
          delegation_id: string
          requester_employee_id: string
          response_owner_employee_id: string
          reviewer_employee_id: string | null
          task_result: { id: string; status: string; content: string | null; content_json: unknown }
        }
        expect(payload.schema).toBe('sara.employee-delegation-task-result.v1')
        expect(payload.source_label).toBe('task_result.final')
        expect(payload.delegation_id).toBe(delegationId)
        expect(payload.requester_employee_id).toBe(responseOwnerAgentId)
        expect(payload.response_owner_employee_id).toBe(responseOwnerAgentId)
        expect(payload.reviewer_employee_id).toBe(responseOwnerAgentId)
        expect(payload.task_result.status).toBe('final')
        return [payload.task_result.id, payload] as const
      })
    )
    expect(deliveredByResultId.get(createFinalId)?.task_result).toMatchObject({
      content: fullBody,
      content_json: { entire_body: fullBody, evidence: ['complete'] },
    })
    expect(deliveredByResultId.has(updateFinalId)).toBe(true)
    expect(deliveredByResultId.has(finalizeId)).toBe(true)

    const transcript = buildSessionWakeCauseTranscript(liveInbox.causes)
    expect(transcript).toHaveLength(3)
    expect(transcript[0]?.message.content).toContain('employee_delegation.task_result_available')
    expect(transcript[0]?.message.content).toContain(fullBody)
    expect(transcript[0]?.sourceIdentity).toBe(`session_wake_cause:${liveInbox.causes[0]!.causeId}`)

    const updateFinal = await resultRow(updateFinalId)
    await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_result_update',
        payload: {
          task_id: taskId,
          result_id: updateFinalId,
          title: 'Still the same final result',
          expected_task_updated_at: await taskUpdatedAt(),
          expected_result_updated_at: updateFinal.updated_at.toISOString(),
        },
      },
      db
    )
    const persistedCauseCount = await db
      .selectFrom('agent_session_pending_event')
      .select((eb) => eb.fn.countAll<number>().as('count'))
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', parentSessionId)
      .where('event_type', '=', 'employee_delegation.task_result_available')
      .executeTakeFirstOrThrow()
    expect(Number(persistedCauseCount.count)).toBe(3)
  })
})
