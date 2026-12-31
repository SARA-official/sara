import { Buffer } from 'node:buffer'
import { createHash, randomUUID } from 'node:crypto'

import { sql } from 'kysely'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

vi.hoisted(() => {
  process.env.SARA_RUNTIME_ENVIRONMENT = 'dev'
  process.env.BUILD_COMMIT = 'a'.repeat(40)
})

import {
  EVIDENCE_RESEARCH_CHILD_CAPABILITY_ID,
  EVIDENCE_RESEARCH_CHILD_CAPABILITY_VERSION,
  type EvidenceResearchChildBinding,
} from '../ai-employees/canonical/subprocess/contracts'
import { commitResearchChildTerminalResult } from '../ai-employees/canonical/subprocess/childTerminalization'
import * as resultDelivery from '../ai-employees/canonical/subprocess/resultDelivery'
import { parkCanonicalSessionForWait } from '../ai-employees/canonical/runtime/loopLifecycle'
import { ChatTurnLifecycleService } from '../services/chat/ChatTurnLifecycleService'
import { EvidenceResearchRunService } from '../services/EvidenceResearchRunService'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { createTenantContextTestDb, createTestDb } from '../tests/heartbeat/test-fixtures'
import { ToolBrokerRunService } from '../toolbroker/ToolBrokerRunService'
import type {
  WorkPlannerNodeExecutionContext,
  WorkPlannerNodeExecutor,
} from './EmailRetrievalWorkPlannerNodeExecutor'
import { WorkPlannerChatHandoffService } from './WorkPlannerChatHandoffService'
import { WorkPlannerService } from './WorkPlannerService'
import { buildEvidenceResearchPlan } from './EvidenceResearchPlanBuilder'
import { EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA } from './EvidenceResearchWorkPlannerNodeExecutors'
import {
  EVIDENCE_RESEARCH_ADAPTER_ID,
  EVIDENCE_RESEARCH_ADAPTER_VERSION,
  EvidenceResearchBrokerService,
} from '../toolbroker/EvidenceResearchBrokerService'
import { WORKPLANNER_PLAN_VERSION, type WorkPlannerPlan } from './types'

const db = createTestDb()
const tenantDb = createTenantContextTestDb()
const tenantId = randomUUID()
const agentId = randomUUID()
const threadId = randomUUID()
const sessionId = randomUUID()
const originRunId = randomUUID()
const userMessageId = randomUUID()
const turnId = randomUUID()
let ownerUserId: string
let previousDurabilityActivation: string | undefined
const childDispatchIds: string[] = []
const childBrokerRunIds: string[] = []
const childPlannerRunIds: string[] = []
const childResearchRunIds: string[] = []
const childGraphSnapshotIds: string[] = []
const terminalResultCleanupIds = new Set<string>()

afterEach(async () => {
  const resultIds = [...terminalResultCleanupIds]
  try {
    for (const resultId of resultIds) {
      const result = await db
        .selectFrom('agent_subprocess_result')
        .select(['id', 'outbox_state'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', resultId)
        .executeTakeFirst()
      if (result && result.outbox_state !== 'delivered') {
        await db
          .deleteFrom('agent_subprocess_result')
          .where('tenant_id', '=', tenantId)
          .where('id', '=', resultId)
          .where('outbox_state', '=', result.outbox_state)
          .execute()
      }
    }
  } finally {
    for (const resultId of resultIds) terminalResultCleanupIds.delete(resultId)
  }
})

function agentRow(now: Date) {
  return {
    id: agentId,
    tenant_id: tenantId,
    name: 'workplanner-handoff-canary',
    agent_key: `workplanner-handoff-${agentId}`,
    display_name: 'WorkPlanner Handoff Canary',
    role: 'communicator',
    capabilities: [],
    active_projects: [],
    status: 'active' as const,
    default_role_id: null,
    policy_id: null,
    personality_profile_id: null,
    llm_profile_id: null,
    created_by: 'system' as const,
    hat_id: null,
    avatar_url: null,
    avatar_storage_bucket: null,
    avatar_storage_path: null,
    avatar_content_type: null,
    avatar_uploaded_at: null,
    prompt_fragment: null,
    department: null,
    role_name: null,
    reports_to_role_name: null,
    presence: null,
    created_at: now,
    updated_at: now,
  }
}

function sessionRunRow(id: string, now: Date, linkedSessionId = sessionId) {
  return {
    id,
    session_id: linkedSessionId,
    tenant_id: tenantId,
    run_type: 'chat',
    execution_mode: 'native',
    agent_loop_version: 'E',
    decision_state_before: null,
    decision_state_after: id === originRunId ? 'waiting_for_ai' : null,
    stop_reason: id === originRunId ? 'background_tool_handoff' : null,
    prompt_hash: null,
    policy_id: null,
    model_id: null,
    tool_scope_hash: null,
    tool_scope_snapshot_json: {},
    action_log_id: null,
    cumulative_prompt_tokens: 0,
    cumulative_completion_tokens: 0,
    executed_action_count: 0,
    error_json: null,
    chat_turn_id: null,
    started_at: now,
    finished_at: id === originRunId ? now : null,
    created_at: now,
    updated_at: now,
  }
}

async function insertAdditionalChatFixture() {
  const fixtureThreadId = randomUUID()
  const fixtureSessionId = randomUUID()
  const fixtureOriginRunId = randomUUID()
  const fixtureUserMessageId = randomUUID()
  const fixtureTurnId = randomUUID()
  const now = new Date()

  await db
    .insertInto('chat_threads')
    .values({
      id: fixtureThreadId,
      tenant_id: tenantId,
      owner_user_id: ownerUserId,
      visibility: 'private',
      context_type: 'none',
      context_id: null,
      detected_entities: [],
      hat_id: null,
      assigned_agent_id: agentId,
      agent_loop_version: 'E',
      last_agent_session_id: null,
      last_agent_run_id: null,
      last_processed_user_message_id: null,
      agent_status: 'yielding',
      agent_status_updated_at: now,
      current_mode: 'standard',
      title: 'WorkPlanner direct handoff fixture',
      is_archived: false,
      created_at: now,
      updated_at: now,
    })
    .execute()
  await db
    .insertInto('agent_session')
    .values({
      id: fixtureSessionId,
      tenant_id: tenantId,
      session_type: 'chat',
      source_entity_type: 'chat_thread',
      source_entity_id: fixtureThreadId,
      agent_id: agentId,
      agent_loop_version: 'E',
      policy_id: null,
      model_id: null,
      status: 'yielding',
      decision_state: 'waiting_for_ai',
      awaiting_input: false,
      last_prompt_hash: null,
      last_action_log_id: null,
      next_recheck_at: null,
      lock_status: 'idle',
      session_version: 1,
      active_run_id: null,
      lock_acquired_at: null,
      lock_expires_at: null,
      last_task_snapshot_hash: null,
      last_task_snapshot_at: null,
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      compaction_generation: 0,
      last_compacted_at: null,
      failure_fingerprint: null,
      consecutive_failures: 0,
      last_forced_yield_reason: 'background_tool_handoff',
      active_tool_scope_hash: null,
      focus_subtask_id: null,
      focus_subtask_title: null,
      created_at: now,
      updated_at: now,
    })
    .execute()
  await db
    .insertInto('chat_messages')
    .values({
      id: fixtureUserMessageId,
      thread_id: fixtureThreadId,
      role: 'user',
      content: 'Build a byte-identical evidence answer.',
      reasoning_content: null,
      used_snippets: [],
      sources: [],
      agent_session_id: fixtureSessionId,
      agent_session_run_id: null,
      chat_turn_id: null,
      ai_context_enabled: true,
      ai_context_toggled_at: null,
      ai_context_toggled_by: null,
      created_at: now,
    })
    .execute()
  await db
    .insertInto('agent_session_run')
    .values(sessionRunRow(fixtureOriginRunId, now, fixtureSessionId))
    .execute()
  await db
    .insertInto('chat_turn')
    .values({
      id: fixtureTurnId,
      tenant_id: tenantId,
      thread_id: fixtureThreadId,
      user_message_id: fixtureUserMessageId,
      requested_by_user_id: ownerUserId,
      agent_id: agentId,
      agent_loop_version: 'E',
      agent_session_id: fixtureSessionId,
      active_run_id: fixtureOriginRunId,
      queue_job_id: `workplanner-origin:${fixtureTurnId}`,
      final_message_id: null,
      status: 'background',
      terminal_reason: 'waiting_for_background_dependency',
      cancel_requested_at: null,
      completed_at: null,
      created_at: now,
      updated_at: now,
    })
    .execute()
  await db
    .updateTable('agent_session_run')
    .set({ chat_turn_id: fixtureTurnId })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', fixtureOriginRunId)
    .execute()
  await db
    .updateTable('agent_session')
    .set({ active_run_id: fixtureOriginRunId })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', fixtureSessionId)
    .execute()
  await db
    .updateTable('chat_threads')
    .set({
      last_agent_session_id: fixtureSessionId,
      last_agent_run_id: fixtureOriginRunId,
    })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', fixtureThreadId)
    .execute()

  return {
    threadId: fixtureThreadId,
    sessionId: fixtureSessionId,
    originRunId: fixtureOriginRunId,
    userMessageId: fixtureUserMessageId,
    turnId: fixtureTurnId,
  }
}

async function insertBoundEvidenceResearchChildFixture(
  options: {
    openWait?: boolean
    corruptWaitBinding?: boolean
    cancelRequested?: boolean
    deadlineElapsed?: boolean
    noOperationDeadline?: boolean
  } = {}
) {
  const parent = await insertAdditionalChatFixture()
  const now = new Date()
  const deadlineAt = new Date(now.getTime() + (options.deadlineElapsed ? -5 : 5) * 60_000)
  const dispatchId = randomUUID()
  const childSessionId = randomUUID()
  const childRunId = randomUUID()
  const parentStepId = randomUUID()
  const graphSnapshotId = randomUUID()
  const researchRunId = randomUUID()
  const callId = `evidence-research-child:${dispatchId}`
  const graphFingerprint = (kind: string) =>
    createHash('sha256').update(`evidence-research-child:${graphSnapshotId}:${kind}`).digest('hex')
  const budgetReserved = {
    input_tokens: 4_000,
    output_tokens: 1_000,
    tool_calls: 12,
    cost_micros: 20_000,
  }
  const dataScopes = ['messages', 'documents']
  const binding: EvidenceResearchChildBinding = {
    schema: 'sara.evidence-research.child-binding.v1',
    tenant_id: tenantId,
    agent_id: agentId,
    dispatch_id: dispatchId,
    child_session_id: childSessionId,
    child_run_id: childRunId,
    parent_session_id: parent.sessionId,
    parent_run_id: parent.originRunId,
    source_chat_turn_id: parent.turnId,
    requested_by_user_id: ownerUserId,
    capability_graph_snapshot_id: graphSnapshotId,
    capability_id: EVIDENCE_RESEARCH_CHILD_CAPABILITY_ID,
    capability_version: EVIDENCE_RESEARCH_CHILD_CAPABILITY_VERSION,
    data_scopes: dataScopes,
    budget_reserved: budgetReserved,
    deadline_at: deadlineAt.toISOString(),
  }
  const finalPack = {
    schema: EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA,
    status: 'partial',
    research_run_ref: `evidence_research_run:${researchRunId}`,
    dossier_ref: `evidence_research_run:${researchRunId}`,
    coverage_goal: 'sufficient',
    answer: 'A reviewed answer with the remaining coverage gap disclosed.',
    evidence_refs: ['web:https://example.test/source'],
    coverage: {
      requested_goal: 'sufficient',
      status: 'partial',
      completed: { count: 2, scopes: ['messages'] },
      pending: { count: 1, scopes: ['documents'] },
      blocked: { count: 0, scopes: [] },
      uncovered: { count: 1, scopes: ['remaining_partitions'] },
      next_cursors: [],
    },
    limitations: ['One document partition remains.'],
  }

  await db
    .insertInto('tool_broker_capability_graph_snapshot')
    .values({
      id: graphSnapshotId,
      tenant_id: tenantId,
      schema_version: 'sara.toolbroker.capability-graph.v1',
      source_fingerprint: graphFingerprint('source'),
      graph_hash: graphFingerprint('graph'),
      manifest_hash: graphFingerprint('manifest'),
      snapshot_json: {},
      model_manifest_json: {},
      input_versions_json: {},
      generated_at: now,
      created_at: now,
    } as any)
    .execute()
  await db
    .insertInto('agent_session')
    .values({
      id: childSessionId,
      tenant_id: tenantId,
      session_type: 'task',
      source_entity_type: 'agent_subprocess_dispatch',
      source_entity_id: dispatchId,
      agent_id: agentId,
      agent_loop_version: 'E',
      status: 'active',
      decision_state: 'executing',
      awaiting_input: false,
      lock_status: 'processing',
      session_version: 1,
      active_run_id: childRunId,
      next_recheck_at: null,
      last_forced_yield_reason: null,
      created_at: now,
      updated_at: now,
    } as any)
    .execute()
  await db
    .insertInto('agent_session_run')
    .values({
      id: childRunId,
      session_id: childSessionId,
      tenant_id: tenantId,
      run_type: 'task_execution',
      execution_mode: 'live',
      agent_loop_version: 'E',
      decision_state_before: 'executing',
      decision_state_after: null,
      stop_reason: null,
      tool_scope_snapshot_json: {},
      chat_turn_id: null,
      lease_owner: 'evidence-child-fixture-owner',
      lease_generation: 1,
      lease_expires_at: new Date(Math.max(deadlineAt.getTime(), now.getTime()) + 60_000),
      started_at: now,
      finished_at: null,
      created_at: now,
      updated_at: now,
    } as any)
    .execute()
  await db
    .insertInto('agent_session_step')
    .values({
      id: parentStepId,
      session_id: parent.sessionId,
      run_id: parent.originRunId,
      tenant_id: tenantId,
      step_index: 1,
      tool_call_id: callId,
      tool_key: 'helper_run_start',
      handler_kind: 'native',
      input_json: {},
      normalized_input_json: {},
      result_json: {},
      result_status: 'success',
      latency_ms: 0,
      token_usage_input: null,
      token_usage_output: null,
      action_log_id: null,
      error_json: null,
      created_at: now,
    } as any)
    .execute()
  await db
    .insertInto('agent_subprocess_dispatch')
    .values({
      id: dispatchId,
      tenant_id: tenantId,
      owner_employee_id: agentId,
      root_session_id: parent.sessionId,
      parent_session_id: parent.sessionId,
      parent_run_id: parent.originRunId,
      parent_step_id: parentStepId,
      parent_tool_call_id: callId,
      child_session_id: childSessionId,
      objective: 'Produce one exact Research final pack for the owning parent.',
      expected_output_schema_json: { type: 'object' },
      context_refs_json: sql`${JSON.stringify([
        { ref_type: 'source_chat_turn', ref_id: parent.turnId },
        { ref_type: 'capability_graph_snapshot', ref_id: graphSnapshotId },
      ])}::jsonb`,
      evidence_refs_json: sql`'[]'::jsonb`,
      allowed_tools_json: sql`${JSON.stringify(['evidence_search'])}::jsonb`,
      denied_tools_json: sql`${JSON.stringify(['chat_message_create'])}::jsonb`,
      write_scope_json: { data_scopes: dataScopes, write_scopes: [] },
      budget_reserved_json: budgetReserved,
      policy_snapshot_ref: 'policy:evidence-research-child:v1',
      idempotency_key: `evidence-child:${dispatchId}`,
      deadline_at: deadlineAt,
      created_at: now,
    } as any)
    .execute()

  const brokerRuns = new ToolBrokerRunService(db as any)
  const broker = await brokerRuns.create({
    tenantId,
    requestedBy: ownerUserId,
    agentSessionId: childSessionId,
    agentSessionRunId: childRunId,
    idempotencyKey: `evidence-child-broker:${dispatchId}`,
    surface: 'chat',
    capabilityId: EVIDENCE_RESEARCH_CHILD_CAPABILITY_ID,
    capabilityVersion: EVIDENCE_RESEARCH_CHILD_CAPABILITY_VERSION,
    adapterKey: EVIDENCE_RESEARCH_ADAPTER_ID,
    adapterVersion: EVIDENCE_RESEARCH_ADAPTER_VERSION,
    normalizedSchemaVersion: EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA,
    capabilityGraphSnapshotId: graphSnapshotId,
    executionSnapshot: { child_binding: binding },
    intent: { question: 'What does the exact source say?' },
  })
  await brokerRuns.transition({ tenantId, runId: broker.id, from: ['created'], to: 'executing' })

  const plan = buildEvidenceResearchPlan({
    research_run_id: researchRunId,
    request: { question: 'What does the exact source say?' },
    coverage_goal: 'sufficient',
    operation_deadline_at: options.noOperationDeadline ? null : deadlineAt.toISOString(),
    child_binding: binding,
    now,
  })
  const planner = new WorkPlannerService(db as any, [])
  const plannerRun = await planner.createRun({
    tenantId,
    requestedBy: ownerUserId,
    parentBrokerRunId: broker.id,
    idempotencyKey: `evidence-child-planner:${dispatchId}`,
    plan,
  })
  for (const node of plan.nodes) {
    await db
      .updateTable('workplanner_node')
      .set({
        status: 'completed',
        output_json: node.node_type === 'final_pack' ? finalPack : { schema: 'fixture.completed' },
        started_at: now,
        finished_at: now,
        updated_at: now,
      })
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', plannerRun.id)
      .where('node_key', '=', node.node_key)
      .execute()
  }
  await db
    .insertInto('evidence_research_run')
    .values({
      id: researchRunId,
      tenant_id: tenantId,
      user_id: ownerUserId,
      thread_id: parent.threadId,
      source_message_id: parent.userMessageId,
      handoff_message_id: null,
      final_message_id: null,
      idempotency_key: `evidence-child-research:${dispatchId}`,
      mode: 'quick',
      question: 'What does the exact source say?',
      input_json: {},
      status: 'completed',
      status_message: 'Completed with partial coverage.',
      progress_key: 'completed',
      progress_label: 'Completed',
      result_json: finalPack,
      error_json: null,
      sources_json: [],
      report_markdown: null,
      report_note_id: null,
      report_pdf_asset_id: null,
      search_diagnostics_json: null,
      caps_json: {},
      started_at: now,
      completed_at: now,
      cancelled_at: null,
      tool_broker_run_id: broker.id,
      workplanner_run_id: plannerRun.id,
      chat_turn_id: parent.turnId,
      coverage_goal: 'sufficient',
      execution_strategy: 'workplanner_v2',
      coverage_status: 'partial',
      interim_result_json: null,
      coverage_json: finalPack.coverage,
      next_cursor_json: null,
      created_at: now,
      updated_at: now,
    } as any)
    .execute()

  let waitRequestId: string | null = null
  let producerParkOutcome: 'parked' | 'already_terminal' | null = null
  if (options.openWait) {
    const parked = await parkBoundEvidenceResearchChild({
      workplannerRunId: plannerRun.id,
      brokerRunId: broker.id,
      evidenceResearchRunId: researchRunId,
      dispatchId,
      childSessionId,
      childRunId,
    })
    producerParkOutcome = parked.outcome
    if (parked.outcome !== 'parked') {
      throw new Error(`Child fixture was not parked: ${parked.outcome}`)
    }
    const openWaits = await db
      .selectFrom('agent_session_wait')
      .select('request_id')
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', childSessionId)
      .where('run_id', '=', childRunId)
      .where('kind', '=', 'dependency')
      .where('status', '=', 'open')
      .execute()
    if (openWaits.length !== 1) {
      throw new Error(`Expected one producer-opened child wait, found ${openWaits.length}.`)
    }
    waitRequestId = openWaits[0]!.request_id
    if (options.corruptWaitBinding) {
      await db
        .updateTable('agent_session_wait')
        .set({
          payload_json: {
            reason: 'workplanner_dependency',
            workplanner_dependency: {
              schema: 'sara.agent-session-wait.workplanner-dependency.v1',
              workplanner_run_id: randomUUID(),
              broker_run_id: broker.id,
              evidence_research_run_id: researchRunId,
              dispatch_id: dispatchId,
              child_session_id: childSessionId,
              child_run_id: childRunId,
            },
          },
        })
        .where('tenant_id', '=', tenantId)
        .where('request_id', '=', waitRequestId)
        .execute()
    }
  }
  await db
    .updateTable('workplanner_run')
    .set({
      status: 'completed',
      status_message: 'Fixture DAG completed with an actual partial final pack.',
      final_result_json: { schema: EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA, status: 'partial' },
      coverage_json: finalPack.coverage,
      started_at: now,
      completed_at: now,
      updated_at: now,
    })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', plannerRun.id)
    .execute()
  if (options.cancelRequested) {
    await brokerRuns.transition({
      tenantId,
      runId: broker.id,
      from: ['executing'],
      to: 'cancel_requested',
    })
    await db
      .updateTable('workplanner_run')
      .set({ cancel_requested_at: now, status: 'cancelled', updated_at: now })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', plannerRun.id)
      .execute()
  }

  childDispatchIds.push(dispatchId)
  childBrokerRunIds.push(broker.id)
  childPlannerRunIds.push(plannerRun.id)
  childResearchRunIds.push(researchRunId)
  childGraphSnapshotIds.push(graphSnapshotId)
  return {
    parent,
    dispatchId,
    childSessionId,
    childRunId,
    graphSnapshotId,
    researchRunId,
    broker,
    brokerRuns,
    planner,
    plannerRun,
    finalPack,
    waitRequestId,
    producerParkOutcome,
  }
}

function createTenantRuntimeHandoff() {
  const planner = new WorkPlannerService(tenantDb as any, [])
  const brokerRuns = new ToolBrokerRunService(tenantDb as any)
  const lifecycle = new ChatTurnLifecycleService(tenantDb as any)
  return {
    planner,
    brokerRuns,
    handoff: new WorkPlannerChatHandoffService(tenantDb as any, planner, brokerRuns, lifecycle),
  }
}

function withOwnerTenantRuntime<T>(fn: () => Promise<T>): Promise<T> {
  return runWithDatabaseTenantContext(
    { tenantId, userId: ownerUserId, tenantRole: 'user', isPlatformAdmin: false },
    fn
  )
}

async function parkBoundEvidenceResearchChild(input: {
  workplannerRunId: string
  brokerRunId: string
  evidenceResearchRunId: string
  dispatchId: string
  childSessionId: string
  childRunId: string
}) {
  const [session, run] = await Promise.all([
    db
      .selectFrom('agent_session')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', input.childSessionId)
      .executeTakeFirstOrThrow(),
    db
      .selectFrom('agent_session_run')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', input.childRunId)
      .executeTakeFirstOrThrow(),
  ])

  return withOwnerTenantRuntime(() =>
    parkCanonicalSessionForWait({
      db: tenantDb as any,
      tenantId,
      state: {
        session,
        run,
        context: {
          task: { id: input.dispatchId, updated_at: session.updated_at },
          subtasks: [],
          comments: [],
          results: [],
        },
        systemPrompt: 'Evidence Research child fixture',
        toolCallsExecuted: 0,
      } as any,
      kind: 'dependency',
      payload: {
        reason: 'workplanner_dependency',
        workplanner_dependency: {
          schema: 'sara.agent-session-wait.workplanner-dependency.v1',
          workplanner_run_id: input.workplannerRunId,
          broker_run_id: input.brokerRunId,
          evidence_research_run_id: input.evidenceResearchRunId,
          dispatch_id: input.dispatchId,
          child_session_id: input.childSessionId,
          child_run_id: input.childRunId,
        },
      },
      stepId: null,
      callId: `evidence-research-child:${input.dispatchId}`,
      status: 'yielding',
      decisionState: 'waiting_for_dependency',
      awaitingInput: true,
      stopReason: 'wait_for_dependency',
      lastForcedYieldReason: 'workplanner_dependency',
      promptTokens: 0,
      completionTokens: 0,
      consecutiveFailures: session.consecutive_failures,
      failureFingerprint: session.failure_fingerprint ?? null,
      workplannerDependencyFence: { workplannerRunId: input.workplannerRunId },
      eventFanout: {},
    })
  )
}

describe('WorkPlanner canonical chat handoff', () => {
  beforeAll(async () => {
    previousDurabilityActivation = process.env.AGENT_RUNTIME_DURABILITY_ENABLED
    process.env.AGENT_RUNTIME_DURABILITY_ENABLED = '1'
    const authUser = await sql<{ id: string }>`
      SELECT id FROM auth.users ORDER BY created_at LIMIT 1
    `
      .execute(db)
      .then((result) => result.rows[0])
    if (!authUser) throw new Error('The WorkPlanner handoff test requires one auth user.')
    ownerUserId = authUser.id
    const now = new Date()
    await db
      .insertInto('tenant')
      .values({ id: tenantId, name: `workplanner-handoff-${tenantId.slice(0, 8)}` })
      .execute()
    await sql`
      INSERT INTO public.user_roles (id, user_id, tenant_id, role, assigned_by, assigned_at)
      VALUES (${randomUUID()}, ${authUser.id}, ${tenantId}, 'user', ${authUser.id}, ${now})
    `.execute(db)
    await db.insertInto('agent').values(agentRow(now)).execute()
    await db
      .insertInto('chat_threads')
      .values({
        id: threadId,
        tenant_id: tenantId,
        owner_user_id: authUser.id,
        visibility: 'private',
        context_type: 'none',
        context_id: null,
        detected_entities: [],
        hat_id: null,
        assigned_agent_id: agentId,
        agent_loop_version: 'E',
        last_agent_session_id: null,
        last_agent_run_id: null,
        last_processed_user_message_id: null,
        agent_status: 'yielding',
        agent_status_updated_at: now,
        current_mode: 'standard',
        title: 'WorkPlanner handoff fixture',
        is_archived: false,
        created_at: now,
        updated_at: now,
      })
      .execute()
    await db
      .insertInto('agent_session')
      .values({
        id: sessionId,
        tenant_id: tenantId,
        session_type: 'chat',
        source_entity_type: 'chat_thread',
        source_entity_id: threadId,
        agent_id: agentId,
        agent_loop_version: 'E',
        policy_id: null,
        model_id: null,
        status: 'yielding',
        decision_state: 'waiting_for_ai',
        awaiting_input: false,
        last_prompt_hash: null,
        last_action_log_id: null,
        next_recheck_at: null,
        lock_status: 'idle',
        session_version: 1,
        active_run_id: null,
        lock_acquired_at: null,
        lock_expires_at: null,
        last_task_snapshot_hash: null,
        last_task_snapshot_at: null,
        cumulative_prompt_tokens: 0,
        cumulative_completion_tokens: 0,
        compaction_generation: 0,
        last_compacted_at: null,
        failure_fingerprint: null,
        consecutive_failures: 0,
        last_forced_yield_reason: 'background_tool_handoff',
        active_tool_scope_hash: null,
        focus_subtask_id: null,
        focus_subtask_title: null,
        created_at: now,
        updated_at: now,
      })
      .execute()
    await db
      .insertInto('chat_messages')
      .values({
        id: userMessageId,
        thread_id: threadId,
        role: 'user',
        content: 'Build a durable evidence dossier.',
        reasoning_content: null,
        used_snippets: [],
        sources: [],
        agent_session_id: sessionId,
        agent_session_run_id: null,
        chat_turn_id: null,
        ai_context_enabled: true,
        ai_context_toggled_at: null,
        ai_context_toggled_by: null,
        created_at: now,
      })
      .execute()
    await db.insertInto('agent_session_run').values(sessionRunRow(originRunId, now)).execute()
    await db
      .insertInto('chat_turn')
      .values({
        id: turnId,
        tenant_id: tenantId,
        thread_id: threadId,
        user_message_id: userMessageId,
        requested_by_user_id: authUser.id,
        agent_id: agentId,
        agent_loop_version: 'E',
        agent_session_id: sessionId,
        active_run_id: originRunId,
        queue_job_id: 'workplanner-origin',
        final_message_id: null,
        status: 'background',
        terminal_reason: 'waiting_for_background_dependency',
        cancel_requested_at: null,
        completed_at: null,
        created_at: now,
        updated_at: now,
      })
      .execute()
    await db
      .updateTable('agent_session_run')
      .set({ chat_turn_id: turnId })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', originRunId)
      .execute()
    await db
      .updateTable('agent_session')
      .set({ active_run_id: originRunId })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sessionId)
      .execute()
    await db
      .updateTable('chat_threads')
      .set({ last_agent_session_id: sessionId, last_agent_run_id: originRunId })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', threadId)
      .execute()
  })

  afterAll(async () => {
    try {
      if (childDispatchIds.length > 0) {
        await db.transaction().execute(async (trx) => {
          await trx
            .deleteFrom('agent_subprocess_result')
            .where('subprocess_id', 'in', childDispatchIds)
            .execute()
          await trx
            .deleteFrom('evidence_research_run')
            .where('workplanner_run_id', 'in', childPlannerRunIds)
            .execute()
          await trx.deleteFrom('workplanner_run').where('id', 'in', childPlannerRunIds).execute()
          await trx.deleteFrom('tool_broker_run').where('id', 'in', childBrokerRunIds).execute()
          await sql`SET LOCAL session_replication_role = replica`.execute(trx)
          await trx
            .deleteFrom('agent_subprocess_dispatch')
            .where('id', 'in', childDispatchIds)
            .execute()
          await trx
            .deleteFrom('tool_broker_capability_graph_snapshot')
            .where('id', 'in', childGraphSnapshotIds)
            .execute()
        })
      }
      await sql`DELETE FROM public.user_roles WHERE tenant_id = ${tenantId}`.execute(db)
      await db.deleteFrom('tenant').where('id', '=', tenantId).execute()
      const leftovers = await db
        .selectFrom('chat_turn')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .execute()
      expect(leftovers).toEqual([])
    } finally {
      if (previousDurabilityActivation === undefined) {
        delete process.env.AGENT_RUNTIME_DURABILITY_ENABLED
      } else {
        process.env.AGENT_RUNTIME_DURABILITY_ENABLED = previousDurabilityActivation
      }
      await tenantDb.destroy()
      await db.destroy()
    }
  })

  it.each([[false, false, 'none'], [true, false, 'none'], [false, true, 'none'], [true, true, 'none'], [false, true, 'applied'], [false, true, 'sole'], [false, true, 'null']] as const)('recovers a lost handoff acknowledgement with the same reviewed final bytes and sources (retained card: %s, resumed delivery: %s, wake: %s)', async (retainedCard, resumedDelivery, wakeProof) => {
    const fixture = await insertAdditionalChatFixture()
    const evidenceResearchRunId = randomUUID()
    const handoffMessageId = retainedCard ? randomUUID() : null
    const approvedAnswer =
      'Résumé e\u0301vidence\r\n\r\n  Indented fact\twith internal spacing.\r\nFinal reviewed answer ✅'
    const finalPack = {
      schema: 'sara.evidence-research.final-pack.v2',
      status: 'completed',
      research_run_ref: `evidence_research_run:${evidenceResearchRunId}`,
      dossier_ref: `evidence_research_run:${evidenceResearchRunId}`,
      coverage_goal: 'exhaustive',
      answer: approvedAnswer,
      evidence_refs: ['email_message:11111111-1111-4111-8111-111111111111'],
      coverage: {
        completed: { count: 1, scopes: ['messages'] },
        pending: { count: 0, scopes: [] },
        blocked: { count: 0, scopes: [] },
        uncovered: { count: 0, scopes: [] },
      },
      limitations: [],
    }
    const brokerRuns = new ToolBrokerRunService(db as any)
    const broker = await brokerRuns.create({
      tenantId,
      requestedBy: ownerUserId,
      agentSessionId: fixture.sessionId,
      agentSessionRunId: fixture.originRunId,
      idempotencyKey: `handoff:${randomUUID()}`,
      surface: 'chat',
      capabilityId: 'case.research',
      capabilityVersion: '1.0.0',
      normalizedSchemaVersion: 'sara.toolbroker.case-research.v1',
      intent: { case_type: 'reviewed_evidence' },
    })
    await brokerRuns.transition({
      tenantId,
      runId: broker.id,
      from: ['created'],
      to: 'executing',
    })

    const executor: WorkPlannerNodeExecutor = {
      supports: (nodeType) => nodeType === 'final_pack',
      execute: async () => ({ status: 'completed', output: finalPack }),
    }
    const planner = new WorkPlannerService(db as any, [executor])
    const plan: WorkPlannerPlan = {
      version: WORKPLANNER_PLAN_VERSION,
      capability_id: 'case.research',
      capability_version: '1.0.0',
      budget_profile: 'deep',
      nodes: [
        {
          node_key: 'reviewed_final_pack',
          node_type: 'final_pack',
          input: { operation: 'fixture' },
        },
      ],
    }
    const plannerRun = await planner.createRun({
      tenantId,
      requestedBy: ownerUserId,
      parentBrokerRunId: broker.id,
      idempotencyKey: `handoff-planner:${randomUUID()}`,
      plan,
    })
    const processed = await planner.processQueuedRun({
      tenantId,
      runId: plannerRun.id,
      workerId: 'handoff-worker',
    })
    expect(processed.run.status).toBe('completed')

    const now = new Date()
    if (handoffMessageId) await db.insertInto('chat_messages').values({
      id: handoffMessageId, thread_id: fixture.threadId, role: 'system', content: null,
      reasoning_content: null, used_snippets: null, sources: [],
      semantic_type: 'evidence_research_handoff', message_key: 'chat.runtime.evidenceResearchHandoff',
      message_params: { runId: evidenceResearchRunId }, agent_session_id: null,
      agent_session_run_id: null, chat_turn_id: null, created_at: now,
    }).execute()
    await (db as any)
      .insertInto('evidence_research_run')
      .values({
        id: evidenceResearchRunId,
        tenant_id: tenantId,
        user_id: ownerUserId,
        thread_id: fixture.threadId,
        source_message_id: fixture.userMessageId,
        handoff_message_id: handoffMessageId,
        final_message_id: null,
        idempotency_key: `fixture:${evidenceResearchRunId}`,
        mode: 'quick',
        question: 'Build a byte-identical evidence answer.',
        input_json: {},
        status: 'completed',
        status_message: 'Completed.',
        progress_key: 'completed',
        progress_label: 'Completed',
        result_json: finalPack,
        error_json: null,
        sources_json: [],
        report_markdown: null,
        report_note_id: null,
        report_pdf_asset_id: null,
        search_diagnostics_json: null,
        caps_json: {},
        started_at: now,
        completed_at: now,
        cancelled_at: null,
        tool_broker_run_id: broker.id,
        workplanner_run_id: plannerRun.id,
        chat_turn_id: fixture.turnId,
        coverage_goal: 'exhaustive',
        execution_strategy: 'workplanner_v2',
        coverage_status: 'complete',
        interim_result_json: null,
        coverage_json: finalPack.coverage,
        next_cursor_json: null,
        created_at: now,
        updated_at: now,
      })
      .execute()

    if (handoffMessageId) await db.insertInto('chat_message_attachments').values({
      id: randomUUID(), tenant_id: tenantId, message_id: handoffMessageId,
      type: 'evidence_research', ref_id: evidenceResearchRunId, created_at: now,
    }).execute()
    if (resumedDelivery) {
      const deliveryRunId = randomUUID()
      await db.insertInto('agent_session_run').values({
        ...sessionRunRow(deliveryRunId, now, fixture.sessionId),
        chat_turn_id: fixture.turnId, decision_state_before: 'background_result_ready',
      }).execute()
      await db.updateTable('chat_turn').set({ status: 'running', active_run_id: deliveryRunId })
        .where('tenant_id', '=', tenantId).where('id', '=', fixture.turnId).execute()
      await db.updateTable('agent_session').set({ active_run_id: deliveryRunId })
        .where('tenant_id', '=', tenantId).where('id', '=', fixture.sessionId).execute()
    }
    const lifecycle = new ChatTurnLifecycleService(db)
    const handoff = new WorkPlannerChatHandoffService(db as any, planner, brokerRuns, lifecycle)
    const finalizeSnapshots: Array<{ content: string; sources?: unknown[] | null }> = []
    const finalizeNormally = lifecycle.finalizeBackgroundDependencyResult.bind(lifecycle)
    let loseFirstAcknowledgement = true
    const finalizeSpy = vi
      .spyOn(lifecycle, 'finalizeBackgroundDependencyResult')
      .mockImplementation(async (input) => {
        finalizeSnapshots.push(structuredClone({ content: input.content, sources: input.sources }))
        const result = await finalizeNormally(input)
        if (loseFirstAcknowledgement) {
          loseFirstAcknowledgement = false
          throw new Error('simulated lost acknowledgement after the real Chat commit')
        }
        return result
      })
    await expect(handoff.deliverForRun({ tenantId, runId: plannerRun.id })).rejects.toThrow(
      'simulated lost acknowledgement after the real Chat commit'
    )
    if (wakeProof !== 'none') {
      const delivered = await db.selectFrom('chat_messages').select(['id', 'agent_session_run_id'])
        .where('chat_turn_id', '=', fixture.turnId).where('role', '=', 'assistant').executeTakeFirstOrThrow()
      await db.deleteFrom('chat_message_attachments').where('tenant_id', '=', tenantId)
        .where('message_id', '=', delivered.id).where('type', '=', 'evidence_research').execute()
      await db.insertInto('agent_session_pending_event').values({
        id: randomUUID(), tenant_id: tenantId, session_id: fixture.sessionId,
        event_type: 'toolbroker.background.ready', event_payload: {
          schema: 'sara.chat.background-result.v1', dependency_type: 'workplanner',
          dependency_run_id: plannerRun.id, broker_run_id: broker.id, chat_turn_id: fixture.turnId,
          ...(wakeProof === 'applied' ? {
            session_wake_cause_application: { run_id: delivered.agent_session_run_id },
          } : wakeProof === 'null' ? { session_wake_cause_application: null } : {}),
        }, created_at: new Date(), processed_at: new Date(),
      }).execute()
    }
    const repairScope = { tenantId, workplannerRunId: plannerRun.id,
      createdBefore: new Date(Date.now() + 1000) }
    expect(await handoff.repairMissingFinalMessageLinks({ ...repairScope, apply: false }))
      .toEqual({ before: 1, repaired: 0, after: 1, ambiguous: 0 })
    expect(await handoff.repairMissingFinalMessageLinks({
      ...repairScope, tenantId: randomUUID(), apply: true,
    })).toEqual({ before: 0, repaired: 0, after: 0, ambiguous: 0 })
    const committedTurn = await db.selectFrom('chat_turn').select('final_message_id')
      .where('tenant_id', '=', tenantId).where('id', '=', fixture.turnId).executeTakeFirstOrThrow()
    // A real message in this thread still cannot substitute for the committed assistant reply.
    await db.updateTable('chat_turn').set({ final_message_id: fixture.userMessageId })
      .where('tenant_id', '=', tenantId).where('id', '=', fixture.turnId).execute()
    expect(await handoff.repairMissingFinalMessageLinks({ ...repairScope, apply: true }))
      .toEqual({ before: 1, repaired: 0, after: 1, ambiguous: 1 })
    await db.updateTable('chat_turn').set({ final_message_id: committedTurn.final_message_id })
      .where('tenant_id', '=', tenantId).where('id', '=', fixture.turnId).execute()
    await db.updateTable('tool_broker_run').set({ requested_by: null })
      .where('tenant_id', '=', tenantId).where('id', '=', broker.id).execute()
    expect(await handoff.repairMissingFinalMessageLinks({ ...repairScope, apply: true }))
      .toEqual({ before: 1, repaired: 0, after: 1, ambiguous: 1 })
    await db.updateTable('tool_broker_run').set({ requested_by: ownerUserId })
      .where('tenant_id', '=', tenantId).where('id', '=', broker.id).execute()
    const conflictingId = randomUUID()
    const originalResearch = await (db as any).selectFrom('evidence_research_run').selectAll()
      .where('tenant_id', '=', tenantId).where('id', '=', evidenceResearchRunId).executeTakeFirstOrThrow()
    await (db as any).insertInto('evidence_research_run').values({
      ...originalResearch, id: conflictingId, idempotency_key: `conflict:${conflictingId}`,
      workplanner_run_id: null, tool_broker_run_id: null, chat_turn_id: null,
      final_message_id: committedTurn.final_message_id,
    }).execute()
    expect(await handoff.repairMissingFinalMessageLinks({ ...repairScope, apply: true }))
      .toEqual({ before: 1, repaired: 0, after: 1, ambiguous: 1 })
    const retainedLink = await db.selectFrom('evidence_research_run').select('final_message_id')
      .where('tenant_id', '=', tenantId).where('id', '=', conflictingId).executeTakeFirstOrThrow()
    expect(retainedLink.final_message_id).toBe(committedTurn.final_message_id)
    await db.deleteFrom('evidence_research_run').where('tenant_id', '=', tenantId)
      .where('id', '=', conflictingId).execute()
    const recovered = await handoff.deliverForRun({ tenantId, runId: plannerRun.id })

    expect(recovered.kind).toBe('already_delivered')
    expect(finalizeSpy).toHaveBeenCalledTimes(1)
    expect(finalizeSnapshots).toHaveLength(1)
    const finalNode = await db
      .selectFrom('workplanner_node')
      .select('output_json')
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', plannerRun.id)
      .where('node_key', '=', 'reviewed_final_pack')
      .executeTakeFirstOrThrow()
    const finalizedBroker = await db
      .selectFrom('tool_broker_run')
      .select('result_json')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', broker.id)
      .executeTakeFirstOrThrow()
    const messages = await db
      .selectFrom('chat_messages')
      .select(['id', 'content', 'sources'])
      .where('chat_turn_id', '=', fixture.turnId)
      .where('role', '=', 'assistant')
      .execute()
    const research = await db
      .selectFrom('evidence_research_run')
      .select('final_message_id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', evidenceResearchRunId)
      .executeTakeFirstOrThrow()
    const nodeAnswer = (finalNode.output_json as any).answer as string
    const projectedAnswer = ((finalizedBroker.result_json as any).final_outputs[0] as any)
      .answer as string
    const deliveredContent = messages[0]?.content

    expect(messages).toHaveLength(1)
    expect(typeof deliveredContent).toBe('string')
    if (typeof deliveredContent !== 'string') throw new Error('Expected one delivered message.')
    expect(Buffer.from(nodeAnswer, 'utf8')).toEqual(Buffer.from(approvedAnswer, 'utf8'))
    expect(Buffer.from(projectedAnswer, 'utf8')).toEqual(Buffer.from(nodeAnswer, 'utf8'))
    expect(Buffer.from(deliveredContent, 'utf8')).toEqual(Buffer.from(projectedAnswer, 'utf8'))
    expect(finalizeSnapshots[0]).toEqual({
      content: approvedAnswer,
      sources: [
        {
          title: 'Email evidence 11111111',
          url: '/emails?message=11111111-1111-4111-8111-111111111111&timeframe=all',
          kind: 'evidence',
          entity_type: 'email_message',
          entity_id: '11111111-1111-4111-8111-111111111111',
          description: 'email_message:11111111-1111-4111-8111-111111111111',
          purpose: 'source',
        },
      ],
    })
    expect(messages[0]?.sources).toEqual(finalizeSnapshots[0]?.sources)
    expect(research.final_message_id).toBe(messages[0]!.id)
    expect(await handoff.repairMissingFinalMessageLinks({ ...repairScope, apply: true }))
      .toEqual({ before: 0, repaired: 0, after: 0, ambiguous: 0 })
    // The normal recovery sweep must also discover an already completed Chat with a lost link.
    await db.updateTable('evidence_research_run').set({ final_message_id: null })
      .where('tenant_id', '=', tenantId).where('id', '=', evidenceResearchRunId).execute()
    const deliverySpy = vi.spyOn(handoff, 'deliverForRun')
    await handoff.recoverReadyHandoffs({ tenantId })
    expect(deliverySpy).toHaveBeenCalledWith({ tenantId, runId: plannerRun.id })
    const repaired = await db.selectFrom('evidence_research_run').select('final_message_id')
      .where('tenant_id', '=', tenantId).where('id', '=', evidenceResearchRunId).executeTakeFirstOrThrow()
    expect(repaired.final_message_id).toBe(messages[0]!.id)
    expect(finalizeSpy).toHaveBeenCalledTimes(1)

  })

  it('recovers a blocked expired child result from its exact parked wait without rewriting its run', async () => {
    const fixture = await insertBoundEvidenceResearchChildFixture({
      openWait: true,
      deadlineElapsed: true,
    })
    const now = new Date()
    const partialResult = {
      schema: 'sara.workplanner.result.v1',
      status: 'timed_out',
      completed_nodes: ['research_sources'],
      failed_nodes: [],
      running_nodes: [],
      queued_nodes: [],
      usable_evidence: [
        { node_key: 'research_sources', refs: ['web:https://example.test/source'] },
      ],
      coverage_gaps: ['The deadline elapsed before final_pack.'],
      recommended_next_actions: ['Review the Research run before drawing conclusions.'],
    }
    const deadlineFailure = {
      schema: 'sara.evidence-research.child-terminal-failure.v1',
      status: 'deadline_exceeded',
      reason_code: 'dispatch_deadline_exceeded',
      research_run_ref: `evidence_research_run:${fixture.researchRunId}`,
    }

    await db
      .updateTable('workplanner_run')
      .set({
        status: 'timed_out',
        status_message: 'The WorkPlanner deadline elapsed.',
        final_result_json: partialResult,
        partial_result_json: partialResult,
        completed_at: now,
        updated_at: now,
      } as any)
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.plannerRun.id)
      .execute()
    await db
      .updateTable('evidence_research_run')
      .set({ status: 'queued', status_message: 'Waiting for WorkPlanner.', updated_at: now })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.researchRunId)
      .execute()
    await db
      .updateTable('agent_session')
      .set({
        status: 'completed',
        decision_state: 'done_candidate',
        lock_status: 'idle',
        awaiting_input: false,
        next_recheck_at: null,
        active_run_id: null,
        last_forced_yield_reason: null,
      } as any)
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.parent.sessionId)
      .execute()
    await db
      .updateTable('agent_session_run')
      .set({
        finished_at: now,
        stop_reason: 'chat_message_create',
        decision_state_after: 'done_candidate',
        updated_at: now,
      } as any)
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.parent.originRunId)
      .execute()
    await db
      .updateTable('chat_turn')
      .set({
        status: 'completed',
        terminal_reason: 'assistant_reply_persisted',
        completed_at: now,
        active_run_id: null,
        updated_at: now,
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.parent.turnId)
      .execute()

    const brokerRuns = new ToolBrokerRunService(tenantDb as any)
    await withOwnerTenantRuntime(() =>
      brokerRuns.transition({
        tenantId,
        runId: fixture.broker.id,
        from: ['executing'],
        to: 'timed_out',
        statusMessage: 'The child Research dispatch deadline elapsed.',
        result: { ...deadlineFailure, workplanner_run_id: fixture.plannerRun.id },
        metrics: { terminal_workplanner_run_id: fixture.plannerRun.id },
        error: { code: 'EVIDENCE_RESEARCH_CHILD_TIMED_OUT' },
      })
    )

    const dispatch = await db
      .selectFrom('agent_subprocess_dispatch')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.dispatchId)
      .executeTakeFirstOrThrow()
    const committed = await withOwnerTenantRuntime(() =>
      commitResearchChildTerminalResult({
        db: tenantDb as any,
        tenantId,
        sessionId: fixture.childSessionId,
        dispatch: dispatch as any,
        terminalStatus: 'deadline_exceeded',
        resultJson: deadlineFailure,
      })
    )
    terminalResultCleanupIds.add(committed.resultId)
    const parkedBeforeDelivery = await db
      .selectFrom('agent_session_run')
      .select(['finished_at', 'stop_reason'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.childRunId)
      .executeTakeFirstOrThrow()
    expect(parkedBeforeDelivery).toMatchObject({
      finished_at: expect.any(Date),
      stop_reason: 'wait_for_dependency',
    })

    const firstDelivery = await withOwnerTenantRuntime(() =>
      resultDelivery.processDueSubprocessResultDeliveries(tenantDb as any, {
        tenantId,
        resultId: committed.resultId,
        leaseOwner: `1998-pre-recovery-${randomUUID()}`,
      })
    )
    expect(firstDelivery).toMatchObject({ delivered: 0, deliveryBlocked: 1, errors: 0 })
    const blockedResult = await db
      .selectFrom('agent_subprocess_result')
      .select(['terminal_status', 'outbox_state', 'blocked_reason', 'result_json'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', committed.resultId)
      .executeTakeFirstOrThrow()
    expect(blockedResult).toMatchObject({
      terminal_status: 'deadline_exceeded',
      outbox_state: 'delivery_blocked',
      blocked_reason: 'parent_session_terminal',
      result_json: deadlineFailure,
    })
    const before = await Promise.all([
      db
        .selectFrom('agent_session')
        .select(['status', 'session_version', 'active_run_id', 'decision_state'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.parent.sessionId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_run')
        .select(['finished_at', 'stop_reason', 'tool_scope_snapshot_json', 'chat_turn_id'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.parent.originRunId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('chat_turn')
        .select(['status', 'active_run_id', 'final_message_id', 'completed_at'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.parent.turnId)
        .executeTakeFirstOrThrow(),
    ])
    const handoff = createTenantRuntimeHandoff().handoff
    const processDelivery = resultDelivery.processDueSubprocessResultDeliveries
    let afterProjectionFailureReached = false
    const deliverySweeps: Array<{
      delivered: number
      deferred: number
      deliveryBlocked: number
      errors: number
      retried: number
    }> = []
    const deliverySpy = vi
      .spyOn(resultDelivery, 'processDueSubprocessResultDeliveries')
      .mockImplementation(async (database, input = {}) => {
        const sweep = await processDelivery(database, {
          ...input,
          killBoundary: {
            checkpoint: async ({ checkpoint }) => {
              if (checkpoint === 'after_business_delivery_before_outbox_ack') {
                afterProjectionFailureReached = true
                throw new Error('TEST_AFTER_RESEARCH_PROJECTION_BEFORE_RECEIPT_ACK')
              }
            },
          },
        })
        deliverySweeps.push({
          delivered: sweep.delivered,
          deferred: sweep.deferred,
          deliveryBlocked: sweep.deliveryBlocked,
          errors: sweep.errors,
          retried: sweep.retried,
        })
        return sweep
      })
    const deliveryAttempts: Array<
      { kind: string; runId: string } | { error: { message: string; name: string }; runId: string }
    > = []
    const originalDeliverForRun = WorkPlannerChatHandoffService.prototype.deliverForRun
    const handoffSpy = vi
      .spyOn(WorkPlannerChatHandoffService.prototype, 'deliverForRun')
      .mockImplementation(async function (
        this: WorkPlannerChatHandoffService,
        input
      ): Promise<Awaited<ReturnType<typeof originalDeliverForRun>>> {
        try {
          const outcome = await originalDeliverForRun.call(this, input)
          if (input.runId === fixture.plannerRun.id) {
            deliveryAttempts.push({ kind: outcome.kind, runId: input.runId })
          }
          return outcome
        } catch (error) {
          if (input.runId === fixture.plannerRun.id) {
            deliveryAttempts.push({
              error: {
                name: error instanceof Error ? error.name : 'NonErrorThrow',
                message: error instanceof Error ? error.message.slice(0, 240) : 'Non-Error thrown',
              },
              runId: input.runId,
            })
          }
          throw error
        }
      })
    const terminalDeliveryAttempts: Array<
      | { activeTurnFound: boolean; kind: string; resultId: string }
      | { error: { message: string; name: string }; resultId: string }
    > = []
    const originalTerminalDelivery =
      ChatTurnLifecycleService.prototype.deliverTerminalSubprocessResultInTransaction
    const terminalDeliverySpy = vi
      .spyOn(ChatTurnLifecycleService.prototype, 'deliverTerminalSubprocessResultInTransaction')
      .mockImplementation(async function (this: ChatTurnLifecycleService, input) {
        try {
          const outcome = await originalTerminalDelivery.call(this, input)
          if (input.resultId === committed.resultId) {
            terminalDeliveryAttempts.push({
              activeTurnFound: outcome.kind === 'busy',
              kind: outcome.kind,
              resultId: input.resultId,
            })
          }
          return outcome
        } catch (error) {
          if (input.resultId === committed.resultId) {
            terminalDeliveryAttempts.push({
              error: {
                name: error instanceof Error ? error.name : 'NonErrorThrow',
                message: error instanceof Error ? error.message.slice(0, 240) : 'Non-Error thrown',
              },
              resultId: input.resultId,
            })
          }
          throw error
        }
      })
    let recovered: Awaited<ReturnType<typeof resultDelivery.processDueSubprocessResultDeliveries>>
    try {
      recovered = await runWithDatabaseTenantContext(
        { tenantId: null, userId: null, tenantRole: 'platform_worker', isPlatformAdmin: true },
        () =>
          resultDelivery.processDueSubprocessResultDeliveries(tenantDb as any, {
            limit: 100,
          })
      )
    } finally {
      deliverySpy.mockRestore()
      handoffSpy.mockRestore()
      terminalDeliverySpy.mockRestore()
    }
    const candidateState = await Promise.all([
      db
        .selectFrom('workplanner_run')
        .select('status')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.plannerRun.id)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('tool_broker_run')
        .select('status')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.broker.id)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('evidence_research_run')
        .select('status')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.researchRunId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_subprocess_result')
        .select([
          'terminal_status',
          'outbox_state',
          'blocked_reason',
          'lease_owner',
          'delivered_at',
        ])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', committed.resultId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session')
        .select(['status', 'active_run_id'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.childSessionId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_run')
        .select(['finished_at', 'stop_reason'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.childRunId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_wait')
        .select(['status', 'resolution_json'])
        .where('tenant_id', '=', tenantId)
        .where('request_id', '=', fixture.waitRequestId!)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('chat_turn')
        .select(['status', 'active_run_id'])
        .where('tenant_id', '=', tenantId)
        .where('thread_id', '=', fixture.parent.threadId)
        .where('status', 'in', ['queued', 'dispatching', 'running', 'background'])
        .execute(),
    ])
    expect(
      afterProjectionFailureReached,
      `#1998 recovery diagnostics: ${JSON.stringify({
        recovered,
        deliveryAttempts,
        deliverySweeps,
        terminalDeliveryAttempts,
        candidateState,
      })}`
    ).toBe(true)
    expect(recovered.scanned).toBeGreaterThanOrEqual(1)

    const afterProjectionFailure = await Promise.all([
      db
        .selectFrom('evidence_research_run')
        .select(['status', 'status_message', 'final_message_id', 'result_json'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.researchRunId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_subprocess_result')
        .select(['outbox_state', 'blocked_reason', 'lease_owner', 'delivered_at'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', committed.resultId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_wait')
        .select(['status', 'resolution_json'])
        .where('tenant_id', '=', tenantId)
        .where('request_id', '=', fixture.waitRequestId!)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_run')
        .select(['finished_at', 'stop_reason'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.childRunId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session')
        .select(['status', 'awaiting_input', 'active_run_id'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.childSessionId)
        .executeTakeFirstOrThrow(),
    ])
    expect(afterProjectionFailure[0]).toMatchObject({
      status: 'failed',
      status_message: expect.stringContaining('deadline elapsed'),
      final_message_id: null,
      result_json: partialResult,
    })
    expect(afterProjectionFailure[1]).toMatchObject({
      outbox_state: 'pending',
      blocked_reason: null,
      lease_owner: null,
      delivered_at: null,
    })
    expect(afterProjectionFailure[2]).toMatchObject({
      status: 'resolved',
      resolution_json: {
        schema: 'sara.agent-session-wait.workplanner-dependency.v1',
        dispatch_id: fixture.dispatchId,
        result_id: committed.resultId,
        terminal_status: 'deadline_exceeded',
      },
    })
    expect(afterProjectionFailure[3]).toEqual(parkedBeforeDelivery)
    expect(afterProjectionFailure[4]).toEqual({
      status: 'failed',
      awaiting_input: false,
      active_run_id: fixture.childRunId,
    })
    expect(
      await db
        .selectFrom('agent_session_run')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', fixture.parent.sessionId)
        .where(
          sql<boolean>`tool_scope_snapshot_json->'delivery_receipt'->>'result_id' = ${committed.resultId}`
        )
        .execute()
    ).toEqual([])
    expect(
      await db
        .selectFrom('chat_messages')
        .select('id')
        .where('thread_id', '=', fixture.parent.threadId)
        .where('role', '=', 'assistant')
        .where('agent_session_run_id', 'is not', null)
        .execute()
    ).toEqual([])

    const retry = await withOwnerTenantRuntime(() =>
      processDelivery(tenantDb as any, {
        tenantId,
        resultId: committed.resultId,
        now: new Date(Date.now() + 60_000),
        leaseOwner: `1998-retry-${randomUUID()}`,
      })
    )
    expect(retry).toMatchObject({ delivered: 1, deliveryBlocked: 0, errors: 0 })
    const [
      result,
      research,
      plannerAfter,
      parentAfter,
      parentRunAfter,
      turnAfter,
      messages,
      receipts,
    ] = await Promise.all([
      db
        .selectFrom('agent_subprocess_result')
        .select(['terminal_status', 'outbox_state', 'blocked_reason'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', committed.resultId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('evidence_research_run')
        .select(['status', 'status_message', 'final_message_id'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.researchRunId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('workplanner_run')
        .select('status_message')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.plannerRun.id)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session')
        .select(['status', 'session_version', 'active_run_id', 'decision_state'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.parent.sessionId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_run')
        .select(['finished_at', 'stop_reason', 'tool_scope_snapshot_json', 'chat_turn_id'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.parent.originRunId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('chat_turn')
        .select(['status', 'active_run_id', 'final_message_id', 'completed_at'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.parent.turnId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('chat_messages')
        .select(['id', 'content', 'thread_id', 'agent_session_run_id', 'chat_turn_id'])
        .where('thread_id', '=', fixture.parent.threadId)
        .where('role', '=', 'assistant')
        .execute(),
      db
        .selectFrom('agent_session_run')
        .select(['id', 'tool_scope_snapshot_json'])
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', fixture.parent.sessionId)
        .where(
          sql<boolean>`tool_scope_snapshot_json->'delivery_receipt'->>'result_id' = ${committed.resultId}`
        )
        .execute(),
    ])
    expect(result).toEqual({
      terminal_status: 'deadline_exceeded',
      outbox_state: 'delivered',
      blocked_reason: null,
    })
    expect(research).toMatchObject({
      status: 'failed',
      status_message:
        'The research deadline elapsed; partial evidence is preserved and the report is incomplete.',
    })
    expect(plannerAfter.status_message).toBe('chat_result_delivered')
    expect(research.final_message_id).toBe(messages[0]?.id)
    expect(messages).toHaveLength(1)
    expect(messages[0]).toMatchObject({
      thread_id: fixture.parent.threadId,
      chat_turn_id: null,
    })
    expect(messages[0]?.content).toContain('deadline before a final report was produced')
    expect(messages[0]?.content).toContain('1 usable evidence references were preserved')
    expect(receipts).toHaveLength(1)
    expect(receipts[0]?.tool_scope_snapshot_json).toMatchObject({
      delivery_receipt: {
        schema: 'sara.chat-subprocess-result-delivery-receipt.v1',
        result_id: committed.resultId,
        outcome: 'assistant_message',
        reason: null,
        message_id: messages[0]?.id,
      },
    })
    expect(parentAfter).toEqual(before[0])
    expect(parentRunAfter).toEqual(before[1])
    expect(turnAfter).toEqual(before[2])

    const repeated = await withOwnerTenantRuntime(() =>
      handoff.deliverForRun({ tenantId, runId: fixture.plannerRun.id })
    )
    expect(repeated.kind).toBe('already_delivered')
    expect(
      await db
        .selectFrom('chat_messages')
        .select('id')
        .where('thread_id', '=', fixture.parent.threadId)
        .where('role', '=', 'assistant')
        .execute()
    ).toHaveLength(1)
  })

  it('reaches the next unfinished terminal Research lineage on a later bounded platform sweep', async () => {
    const candidates: Array<
      Awaited<ReturnType<typeof insertBoundEvidenceResearchChildFixture>> & { resultId: string }
    > = []
    for (let index = 0; index < 2; index += 1) {
      const fixture = await insertBoundEvidenceResearchChildFixture({
        openWait: true,
        deadlineElapsed: true,
      })
      const now = new Date()
      const failure = {
        schema: 'sara.evidence-research.child-terminal-failure.v1',
        status: 'deadline_exceeded',
        reason_code: 'dispatch_deadline_exceeded',
        research_run_ref: `evidence_research_run:${fixture.researchRunId}`,
      }
      const partialResult = {
        schema: 'sara.workplanner.result.v1',
        status: 'timed_out',
        completed_nodes: ['research_sources'],
        failed_nodes: [],
        running_nodes: [],
        queued_nodes: [],
        usable_evidence: [],
        coverage_gaps: ['The deadline elapsed before final_pack.'],
        recommended_next_actions: ['Review the incomplete Research run.'],
      }
      await db
        .updateTable('workplanner_run')
        .set({
          status: 'timed_out',
          status_message: 'deadline elapsed',
          final_result_json: partialResult,
          partial_result_json: partialResult,
          completed_at: now,
          updated_at: now,
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.plannerRun.id)
        .execute()
      await db
        .updateTable('evidence_research_run')
        .set({ status: 'queued', status_message: 'Waiting for WorkPlanner.', updated_at: now })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.researchRunId)
        .execute()
      await db
        .updateTable('agent_session')
        .set({
          status: 'completed',
          decision_state: 'done_candidate',
          lock_status: 'idle',
          awaiting_input: false,
          next_recheck_at: null,
          active_run_id: null,
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.parent.sessionId)
        .execute()
      await db
        .updateTable('agent_session_run')
        .set({
          finished_at: now,
          stop_reason: 'chat_message_create',
          decision_state_after: 'done_candidate',
          updated_at: now,
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.parent.originRunId)
        .execute()
      await db
        .updateTable('chat_turn')
        .set({
          status: 'completed',
          terminal_reason: 'assistant_reply_persisted',
          completed_at: now,
          active_run_id: null,
          updated_at: now,
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.parent.turnId)
        .execute()
      await withOwnerTenantRuntime(() =>
        new ToolBrokerRunService(tenantDb as any).transition({
          tenantId,
          runId: fixture.broker.id,
          from: ['executing'],
          to: 'timed_out',
          result: { ...failure, workplanner_run_id: fixture.plannerRun.id },
          metrics: { terminal_workplanner_run_id: fixture.plannerRun.id },
          error: { code: 'EVIDENCE_RESEARCH_CHILD_TIMED_OUT' },
        })
      )
      const dispatch = await db
        .selectFrom('agent_subprocess_dispatch')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.dispatchId)
        .executeTakeFirstOrThrow()
      const committed = await withOwnerTenantRuntime(() =>
        commitResearchChildTerminalResult({
          db: tenantDb as any,
          tenantId,
          sessionId: fixture.childSessionId,
          dispatch: dispatch as any,
          terminalStatus: 'deadline_exceeded',
          resultJson: failure,
        })
      )
      terminalResultCleanupIds.add(committed.resultId)
      const parked = await withOwnerTenantRuntime(() =>
        resultDelivery.processDueSubprocessResultDeliveries(tenantDb as any, {
          tenantId,
          resultId: committed.resultId,
          limit: 1,
        })
      )
      expect(parked).toMatchObject({ delivered: 0, deliveryBlocked: 1, errors: 0 })
      candidates.push({ ...fixture, resultId: committed.resultId })
    }
    const readResults = () =>
      db
        .selectFrom('agent_subprocess_result')
        .select(['id', 'outbox_state'])
        .where('tenant_id', '=', tenantId)
        .where(
          'id',
          'in',
          candidates.map((candidate) => candidate.resultId)
        )
        .execute()
    expect(
      (await readResults()).filter((row) => row.outbox_state === 'delivery_blocked')
    ).toHaveLength(2)
    for (let sweepIndex = 0; sweepIndex < 2; sweepIndex += 1) {
      const sweep = await runWithDatabaseTenantContext(
        { tenantId: null, userId: null, tenantRole: 'platform_worker', isPlatformAdmin: true },
        () => resultDelivery.processDueSubprocessResultDeliveries(tenantDb as any, { limit: 1 })
      )
      expect(sweep).toMatchObject({ delivered: 1, errors: 0 })
      expect((await readResults()).filter((row) => row.outbox_state === 'delivered')).toHaveLength(
        sweepIndex + 1
      )
    }
    for (const candidate of candidates) {
      const messages = await db
        .selectFrom('chat_messages')
        .select('id')
        .where('thread_id', '=', candidate.parent.threadId)
        .where('role', '=', 'assistant')
        .execute()
      expect(messages).toHaveLength(1)
    }
  })

  it('resumes one canonical turn and persists exactly one final reply', async () => {
    const brokerRuns = new ToolBrokerRunService(db as any)
    const broker = await brokerRuns.create({
      tenantId,
      agentSessionId: sessionId,
      agentSessionRunId: originRunId,
      idempotencyKey: `handoff:${randomUUID()}`,
      surface: 'chat',
      capabilityId: 'case.research',
      capabilityVersion: '1.0.0',
      normalizedSchemaVersion: 'sara.toolbroker.case-research.v1',
      intent: { case_type: 'forensic_evidence' },
    })
    await brokerRuns.transition({
      tenantId,
      runId: broker.id,
      from: ['created'],
      to: 'executing',
    })

    const executor: WorkPlannerNodeExecutor = {
      supports: (nodeType) => nodeType === 'final_pack',
      execute: async (_context: WorkPlannerNodeExecutionContext) => ({
        status: 'completed',
        output: {
          schema: 'sara.evidence-dossier.v1',
          dossier_ref: 'evidence-dossier:fixture',
          dossier_status: 'completed',
        },
      }),
    }
    const planner = new WorkPlannerService(db as any, [executor])
    const plan: WorkPlannerPlan = {
      version: WORKPLANNER_PLAN_VERSION,
      capability_id: 'case.research',
      capability_version: '1.0.0',
      budget_profile: 'deep',
      nodes: [
        {
          node_key: 'persist_dossier',
          node_type: 'final_pack',
          input: { operation: 'fixture' },
        },
      ],
    }
    const plannerRun = await planner.createRun({
      tenantId,
      parentBrokerRunId: broker.id,
      idempotencyKey: `handoff-planner:${randomUUID()}`,
      plan,
    })
    const processed = await planner.processQueuedRun({
      tenantId,
      runId: plannerRun.id,
      workerId: 'handoff-worker',
    })
    expect(processed.run.status).toBe('completed')

    const lifecycle = new ChatTurnLifecycleService(db)
    const dispatch = vi.spyOn(lifecycle, 'dispatchNext').mockImplementation(async () => {
      const queued = await db
        .updateTable('chat_turn')
        .set({ status: 'dispatching', queue_job_id: 'handoff-dispatch' })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', turnId)
        .where('status', '=', 'queued')
        .returningAll()
        .executeTakeFirst()
      if (!queued) return null
      // `ChatTurnDispatchResult` gained `executionMode` and `jobData` in 32b7e9b8e; a stub that
      // returns the pre-32b7e9b8e shape is not the contract the caller is typed against.
      return {
        turn: queued,
        queueJobId: 'handoff-dispatch',
        executionMode: 'queue' as const,
        jobData: {
          tenant_id: tenantId,
          agent_id: agentId,
          version_id: 'E',
          source: 'system' as const,
          requested_by_user_id: null,
          trigger_id: null,
          reason: 'workplanner_handoff_fixture',
          override_version_id: null,
          queue_job_id: 'handoff-dispatch',
          session_type: 'chat' as const,
          chat_thread_id: threadId,
          chat_turn_id: turnId,
        },
      }
    })
    const handoff = new WorkPlannerChatHandoffService(db as any, planner, brokerRuns, lifecycle)
    const first = await handoff.deliverForRun({ tenantId, runId: plannerRun.id })
    const repeated = await handoff.deliverForRun({ tenantId, runId: plannerRun.id })

    expect(first.kind).toBe('delivered')
    expect(repeated.kind).toBe('already_delivered')
    expect(dispatch).toHaveBeenCalledTimes(1)
    await expect(
      db
        .selectFrom('agent_session_context_block')
        .select(['block_type', 'metadata'])
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .where('block_type', '=', 'background_dependency_result')
        .execute()
    ).resolves.toEqual([
      expect.objectContaining({
        metadata: expect.objectContaining({
          chat_turn_id: turnId,
          dependency_run_id: plannerRun.id,
          status: 'completed',
        }),
      }),
    ])
    await expect(
      db
        .selectFrom('agent_session_pending_event')
        .select(['event_type', 'processed_at'])
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .where('event_type', '=', 'toolbroker.background.ready')
        .execute()
    ).resolves.toEqual([
      expect.objectContaining({ event_type: 'toolbroker.background.ready', processed_at: null }),
    ])

    const finalRunId = randomUUID()
    await db.insertInto('agent_session_run').values(sessionRunRow(finalRunId, new Date())).execute()
    const claim = await lifecycle.claimRun({
      tenantId,
      turnId,
      sessionId,
      runId: finalRunId,
    })
    expect(claim.kind).toBe('claimed')
    const finalInput = {
      tenantId,
      turnId,
      sessionId,
      runId: finalRunId,
      content: 'The durable evidence dossier is ready.',
    }
    const final = await lifecycle.finalizeAssistantReply(finalInput)
    const duplicate = await lifecycle.finalizeAssistantReply(finalInput)
    expect(final.kind).toBe('created')
    expect(duplicate.kind).toBe('already_finalized')
    await expect(
      db
        .selectFrom('chat_messages')
        .select(['id'])
        .where('chat_turn_id', '=', turnId)
        .where('role', '=', 'assistant')
        .execute()
    ).resolves.toHaveLength(1)
    await expect(
      db
        .selectFrom('agent_session_pending_event')
        .select(['processed_at'])
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .where('event_type', '=', 'toolbroker.background.ready')
        .executeTakeFirstOrThrow()
    ).resolves.toEqual({ processed_at: expect.any(Date) })
  })

  it('preserves completed work but records an unavailable handoff when its destination thread is deleted', async () => {
    const fixture = await insertAdditionalChatFixture()
    const alternate = await insertAdditionalChatFixture()
    const answer = 'Reviewed evidence remains recoverable after destination deletion.'
    const finalPack = {
      schema: 'sara.evidence-research.final-pack.v2',
      status: 'completed',
      research_run_ref: `evidence_research_run:${randomUUID()}`,
      dossier_ref: `evidence_research_run:${randomUUID()}`,
      coverage_goal: 'exhaustive',
      answer,
      evidence_refs: ['email_message:aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
      coverage: {
        completed: { count: 1, scopes: ['messages'] },
        pending: { count: 0, scopes: [] },
        blocked: { count: 0, scopes: [] },
        uncovered: { count: 0, scopes: [] },
      },
      limitations: [],
    }
    const brokerRuns = new ToolBrokerRunService(db as any)
    const broker = await brokerRuns.create({
      tenantId,
      agentSessionId: fixture.sessionId,
      agentSessionRunId: fixture.originRunId,
      idempotencyKey: `handoff:${randomUUID()}`,
      surface: 'chat',
      capabilityId: 'case.research',
      capabilityVersion: '1.0.0',
      normalizedSchemaVersion: 'sara.toolbroker.case-research.v1',
      intent: { case_type: 'deleted_destination_thread' },
    })
    await brokerRuns.transition({
      tenantId,
      runId: broker.id,
      from: ['created'],
      to: 'executing',
    })

    const executor: WorkPlannerNodeExecutor = {
      supports: (nodeType) => nodeType === 'final_pack',
      execute: async () => ({ status: 'completed', output: finalPack }),
    }
    const planner = new WorkPlannerService(db as any, [executor])
    const plannerRun = await planner.createRun({
      tenantId,
      parentBrokerRunId: broker.id,
      idempotencyKey: `handoff-planner:${randomUUID()}`,
      plan: {
        version: WORKPLANNER_PLAN_VERSION,
        capability_id: 'case.research',
        capability_version: '1.0.0',
        budget_profile: 'deep',
        nodes: [
          {
            node_key: 'reviewed_final_pack',
            node_type: 'final_pack',
            input: { operation: 'deleted_destination_fixture' },
          },
        ],
      },
    })

    // Delete the exact original destination while its accepted WorkPlanner run is still pending.
    await db
      .deleteFrom('chat_threads')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.threadId)
      .execute()
    const unlinkedOrigin = await db
      .selectFrom('agent_session_run')
      .select('chat_turn_id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.originRunId)
      .executeTakeFirstOrThrow()
    expect(unlinkedOrigin.chat_turn_id).toBeNull()
    expect(
      await db
        .selectFrom('chat_turn')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.turnId)
        .execute()
    ).toEqual([])

    const processed = await planner.processQueuedRun({
      tenantId,
      runId: plannerRun.id,
      workerId: 'handoff-worker',
    })
    expect(processed.run.status).toBe('completed')

    const lifecycle = new ChatTurnLifecycleService(db)
    const handoff = new WorkPlannerChatHandoffService(db as any, planner, brokerRuns, lifecycle)
    const result = await handoff.deliverForRun({ tenantId, runId: plannerRun.id })
    const repeated = await handoff.deliverForRun({ tenantId, runId: plannerRun.id })
    const recovered = await handoff.recoverReadyHandoffs({ tenantId })
    const finalNode = await db
      .selectFrom('workplanner_node')
      .select(['status', 'output_json'])
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', plannerRun.id)
      .where('node_key', '=', 'reviewed_final_pack')
      .executeTakeFirstOrThrow()
    const finalizedBroker = await db
      .selectFrom('tool_broker_run')
      .select(['status', 'result_json'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', broker.id)
      .executeTakeFirstOrThrow()
    const terminalEvent = await db
      .selectFrom('tool_broker_progress_event')
      .select(['event_type', 'safe_detail_json'])
      .where('tenant_id', '=', tenantId)
      .where('broker_run_id', '=', broker.id)
      .where('event_type', '=', 'workplanner.handoff.completed')
      .executeTakeFirstOrThrow()
    const terminalEvents = await db
      .selectFrom('tool_broker_progress_event')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('broker_run_id', '=', broker.id)
      .where('event_type', '=', 'workplanner.handoff.completed')
      .execute()
    const alternateThread = await db
      .selectFrom('chat_threads')
      .select('owner_user_id')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', alternate.threadId)
      .executeTakeFirstOrThrow()
    const substituteMessages = await db
      .selectFrom('chat_messages as message')
      .innerJoin('chat_threads as thread', 'thread.id', 'message.thread_id')
      .select(['message.id', 'message.thread_id', 'message.content'])
      .where('thread.tenant_id', '=', tenantId)
      .where('message.role', '=', 'assistant')
      .where('message.content', '=', answer)
      .execute()
    const alternateContextBlocks = await db
      .selectFrom('agent_session_context_block')
      .select('session_id')
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', alternate.sessionId)
      .where('block_type', '=', 'background_dependency_result')
      .execute()
    const alternatePendingEvents = await db
      .selectFrom('agent_session_pending_event')
      .select('session_id')
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', alternate.sessionId)
      .where('event_type', '=', 'toolbroker.background.ready')
      .execute()

    expect(alternate.threadId).not.toBe(fixture.threadId)
    expect(alternateThread.owner_user_id).toBe(ownerUserId)
    expect(finalNode.status).toBe('completed')
    expect((finalNode.output_json as any).answer).toBe(answer)
    expect(finalizedBroker.status).toBe('completed')
    expect((finalizedBroker.result_json as any).final_outputs[0].answer).toBe(answer)
    expect(terminalEvent.safe_detail_json).toMatchObject({
      workplanner_run_id: plannerRun.id,
      chat_handoff_ready: false,
      chat_handoff_blocked_reason: 'origin_chat_turn_missing',
    })
    expect(recovered).toEqual({ scanned: 0, delivered: 0, failed: 0 })
    expect(substituteMessages).toEqual([])
    expect(alternateContextBlocks).toEqual([])
    expect(alternatePendingEvents).toEqual([])
    expect(terminalEvents).toHaveLength(1)

    expect(result).toMatchObject({
      kind: 'not_linked',
      workplanner_run_id: plannerRun.id,
      broker_run_id: broker.id,
      chat: null,
    })
    expect(repeated).toMatchObject({
      kind: 'not_linked',
      workplanner_run_id: plannerRun.id,
      broker_run_id: broker.id,
      chat: null,
    })
  })

  it('delivers and replays the exact partial final pack after admission expiry with no operation deadline under sara_app', async () => {
    const fixture = await insertBoundEvidenceResearchChildFixture({
      openWait: true,
      deadlineElapsed: true,
      noOperationDeadline: true,
    })
    expect(fixture.producerParkOutcome).toBe('parked')
    const queueName = 'queue.workplanner.run'
    const recoveryQueue = {
      name: queueName,
      add: vi.fn(async () => undefined),
    }
    const recoveryOutbox = {
      requestInitial: vi.fn(async () => ({
        intent_id: 'unused-recovery-intent',
        continuation_sequence: 0,
        delivered: true,
      })),
    }
    const evidenceResearchRecovery = new EvidenceResearchBrokerService(
      tenantDb as any,
      fixture.planner,
      fixture.brokerRuns,
      new EvidenceResearchRunService(
        tenantDb as any,
        fixture.planner,
        fixture.brokerRuns
      ),
      recoveryQueue as any,
      recoveryOutbox as any
    )
    const stagedRecovery = await withOwnerTenantRuntime(() =>
      evidenceResearchRecovery.recoverStagedOperations({ tenantId })
    )
    expect(stagedRecovery).toEqual({ scanned: 0, repaired: 0, failed: 0 })
    expect(recoveryQueue.add).not.toHaveBeenCalled()
    expect(recoveryOutbox.requestInitial).not.toHaveBeenCalled()
    const { handoff } = createTenantRuntimeHandoff()
    const runtimeIdentity = await withOwnerTenantRuntime(async () => {
      const result = await sql<{
        current_user: string
        tenant_id: string | null
      }>`SELECT current_user, public.app_current_tenant_id()::text AS tenant_id`.execute(tenantDb)
      return result.rows[0]
    })
    expect(runtimeIdentity).toEqual({ current_user: 'sara_app', tenant_id: tenantId })

    const first = await withOwnerTenantRuntime(() =>
      handoff.deliverForRun({ tenantId, runId: fixture.plannerRun.id })
    )
    const result = await db
      .selectFrom('agent_subprocess_result')
      .select(['id', 'terminal_status', 'result_json', 'schema_valid', 'outbox_state'])
      .where('tenant_id', '=', tenantId)
      .where('subprocess_id', '=', fixture.dispatchId)
      .executeTakeFirstOrThrow()
    const parkedRun = await db
      .selectFrom('agent_session_run')
      .select(['finished_at', 'stop_reason'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.childRunId)
      .executeTakeFirstOrThrow()
    const terminalSession = await db
      .selectFrom('agent_session')
      .select(['status', 'awaiting_input', 'next_recheck_at', 'active_run_id'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.childSessionId)
      .executeTakeFirstOrThrow()
    const resolvedWait = await db
      .selectFrom('agent_session_wait')
      .select(['status', 'resolution_json'])
      .where('tenant_id', '=', tenantId)
      .where('request_id', '=', fixture.waitRequestId!)
      .executeTakeFirstOrThrow()
    const parentInbox = await db
      .selectFrom('agent_session_pending_event')
      .select(['id', 'event_payload'])
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.parent.sessionId)
      .where('dedupe_key', '=', `subprocess.result:${result.id}`)
      .execute()
    const childEvents = await db
      .selectFrom('agent_session_pending_event')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.childSessionId)
      .execute()

    expect(first.kind).toBe('delivered')
    expect(result).toMatchObject({
      terminal_status: 'completed',
      result_json: fixture.finalPack,
      schema_valid: true,
      outbox_state: 'delivered',
    })
    expect(parkedRun.finished_at).not.toBeNull()
    expect(parkedRun.stop_reason).toBe('wait_for_dependency')
    expect(terminalSession).toEqual({
      status: 'completed',
      awaiting_input: false,
      next_recheck_at: null,
      active_run_id: fixture.childRunId,
    })
    expect(resolvedWait).toMatchObject({
      status: 'resolved',
      resolution_json: {
        schema: 'sara.agent-session-wait.workplanner-dependency.v1',
        dispatch_id: fixture.dispatchId,
        result_id: result.id,
        terminal_status: 'completed',
      },
    })
    expect(parentInbox).toHaveLength(1)
    expect(parentInbox[0]?.event_payload).toMatchObject({
      subprocess_ref: { ref_kind: 'subprocess', ref_id: fixture.dispatchId },
      result_ref: { ref_kind: 'subprocess_result', ref_id: result.id },
      terminal_status: 'completed',
    })
    expect(childEvents).toEqual([])

    const replay = await withOwnerTenantRuntime(() =>
      handoff.deliverForRun({ tenantId, runId: fixture.plannerRun.id })
    )
    const resultCount = await db
      .selectFrom('agent_subprocess_result')
      .select(({ fn }) => fn.countAll<number>().as('count'))
      .where('tenant_id', '=', tenantId)
      .where('subprocess_id', '=', fixture.dispatchId)
      .executeTakeFirstOrThrow()
    expect(replay.kind).toBe('already_delivered')
    expect(Number(resultCount.count)).toBe(1)

    const visitedRunIds: string[] = []
    vi.spyOn(handoff, 'deliverForRun').mockImplementation(async (input) => {
      visitedRunIds.push(input.runId)
      return {
        kind: 'not_ready',
        workplanner_run_id: input.runId,
        broker_run_id: null,
        chat: null,
      }
    })
    await withOwnerTenantRuntime(() => handoff.recoverReadyHandoffs({ tenantId, limit: 100 }))
    expect(visitedRunIds).not.toContain(fixture.plannerRun.id)
    await db
      .updateTable('agent_subprocess_result')
      .set({
        outbox_state: 'pending',
        next_attempt_at: new Date(),
        lease_owner: null,
        lease_until: null,
        delivered_at: null,
        blocked_reason: null,
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', result.id)
      .execute()
    visitedRunIds.length = 0
    await withOwnerTenantRuntime(() => handoff.recoverReadyHandoffs({ tenantId, limit: 100 }))
    expect(visitedRunIds).toContain(fixture.plannerRun.id)
  })

  it('rolls back a result when the parked wait binding is wrong and refuses an unjournalled cancel', async () => {
    const malformed = await insertBoundEvidenceResearchChildFixture({
      openWait: true,
      corruptWaitBinding: true,
    })
    const { handoff } = createTenantRuntimeHandoff()
    await expect(
      withOwnerTenantRuntime(() =>
        handoff.deliverForRun({ tenantId, runId: malformed.plannerRun.id })
      )
    ).rejects.toThrow('Child dependency wait is ambiguous or bound to another operation.')
    const rolledBackResult = await db
      .selectFrom('agent_subprocess_result')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('subprocess_id', '=', malformed.dispatchId)
      .execute()
    const stillOpenWait = await db
      .selectFrom('agent_session_wait')
      .select(['status', 'expected_session_version'])
      .where('tenant_id', '=', tenantId)
      .where('request_id', '=', malformed.waitRequestId!)
      .executeTakeFirstOrThrow()
    expect(rolledBackResult).toEqual([])
    expect(stillOpenWait).toEqual({ status: 'open', expected_session_version: 1 })

    const cancelled = await insertBoundEvidenceResearchChildFixture({ cancelRequested: true })
    const cancellationResult = await withOwnerTenantRuntime(() =>
      handoff.deliverForRun({ tenantId, runId: cancelled.plannerRun.id })
    )
    const noWinner = await db
      .selectFrom('agent_subprocess_result')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('subprocess_id', '=', cancelled.dispatchId)
      .execute()
    expect(cancellationResult.kind).toBe('not_ready')
    expect(noWinner).toEqual([])
  })

  it('replays a terminal transaction winner after a lost broker acknowledgement without rewriting the run', async () => {
    const fixture = await insertBoundEvidenceResearchChildFixture()
    const { handoff, brokerRuns } = createTenantRuntimeHandoff()
    const transition = vi
      .spyOn(brokerRuns, 'transition')
      .mockRejectedValueOnce(new Error('simulated lost broker acknowledgement'))
    await expect(
      withOwnerTenantRuntime(() =>
        handoff.deliverForRun({ tenantId, runId: fixture.plannerRun.id })
      )
    ).rejects.toThrow('simulated lost broker acknowledgement')
    const committedRun = await db
      .selectFrom('agent_session_run')
      .select(['finished_at', 'stop_reason'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.childRunId)
      .executeTakeFirstOrThrow()
    expect(committedRun.finished_at).not.toBeNull()
    expect(committedRun.stop_reason).toBe('completed')

    const replay = await withOwnerTenantRuntime(() =>
      handoff.deliverForRun({ tenantId, runId: fixture.plannerRun.id })
    )
    const resultRows = await db
      .selectFrom('agent_subprocess_result')
      .select(['id', 'outbox_state'])
      .where('tenant_id', '=', tenantId)
      .where('subprocess_id', '=', fixture.dispatchId)
      .execute()
    const runAfterReplay = await db
      .selectFrom('agent_session_run')
      .select(['finished_at', 'stop_reason'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.childRunId)
      .executeTakeFirstOrThrow()
    expect(replay.kind).toBe('delivered')
    expect(resultRows).toHaveLength(1)
    expect(resultRows[0]?.outbox_state).toBe('delivered')
    expect(runAfterReplay).toEqual(committedRun)
    expect(transition).toHaveBeenCalledTimes(2)

    const latePark = await parkBoundEvidenceResearchChild({
      workplannerRunId: fixture.plannerRun.id,
      brokerRunId: fixture.broker.id,
      evidenceResearchRunId: fixture.researchRunId,
      dispatchId: fixture.dispatchId,
      childSessionId: fixture.childSessionId,
      childRunId: fixture.childRunId,
    })
    const waitsAfterLatePark = await db
      .selectFrom('agent_session_wait')
      .select('request_id')
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.childSessionId)
      .where('run_id', '=', fixture.childRunId)
      .where('kind', '=', 'dependency')
      .execute()
    expect(latePark).toEqual({ outcome: 'already_terminal', plannerStatus: 'completed' })
    expect(waitsAfterLatePark).toEqual([])
    transition.mockRestore()

    const foreignTenantId = randomUUID()
    const foreignRead = await runWithDatabaseTenantContext(
      {
        tenantId: foreignTenantId,
        userId: ownerUserId,
        tenantRole: 'user',
        isPlatformAdmin: false,
      },
      () => handoff.deliverForRun({ tenantId: foreignTenantId, runId: fixture.plannerRun.id })
    )
    expect(foreignRead.kind).toBe('missing')
  })
})
