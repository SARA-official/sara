import { createHash, randomUUID } from 'node:crypto'

import { sql } from 'kysely'
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'

const workPlannerQueue = vi.hoisted(() => ({
  name: 'queue.workplanner.integration-test',
  add: vi.fn(),
}))

vi.mock('../queues', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../queues')>()
  return { ...actual, getWorkPlannerQueue: vi.fn(() => workPlannerQueue as any) }
})

import { EvidenceResearchStore } from '../workplanner/EvidenceResearchStore'
import type { WorkPlannerNodeExecutor } from '../workplanner/EmailRetrievalWorkPlannerNodeExecutor'
import {
  EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA,
  EvidenceResearchWorkPlannerNodeExecutor,
} from '../workplanner/EvidenceResearchWorkPlannerNodeExecutors'
import { WorkPlannerService } from '../workplanner/WorkPlannerService'
import { WorkPlannerChatHandoffService } from '../workplanner/WorkPlannerChatHandoffService'
import { ToolBrokerRunService } from '../toolbroker/ToolBrokerRunService'
import { WorkPlannerQueueOutboxService } from '../workplanner/WorkPlannerQueueOutboxService'
import {
  buildEvidenceResearchPlan,
  evidenceResearchRequestFingerprint,
  normalizeEvidenceResearchPlanRequest,
  type EvidenceResearchNormalizedRequest,
} from '../workplanner/EvidenceResearchPlanBuilder'
import { applyAddressedCommandInTransaction } from '../ai-employees/canonical/runtime/CommandInbox'
import { AgentSessionService } from './AgentSessionService'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import {
  createIntegrationAccount,
  createTenantContextTestDb,
  createTestDb,
} from '../tests/heartbeat/test-fixtures'
import { recordEvidenceResearchStep } from './evidence-research/ProgressNarration'
import {
  EvidenceResearchRunService,
  evidenceResearchScopeFingerprint,
} from './EvidenceResearchRunService'

const db = createTestDb()
const tenantDb = createTenantContextTestDb()
const tenantId = randomUUID()
const agentId = randomUUID()
const threadId = randomUUID()
const sessionId = randomUUID()
const originRunId = randomUUID()
const chatTurnId = randomUUID()
const sourceMessageId = randomUUID()
const mismatchedSourceMessageId = randomUUID()
let userId = ''
let durabilityActivationBefore: string | undefined
const fixtureRunIds: string[] = []

function inputRequestFromRun(run: Awaited<ReturnType<EvidenceResearchRunService['getRun']>>) {
  return run && 'input_request' in run ? run.input_request : null
}

function agentRow(now: Date) {
  return {
    id: agentId,
    tenant_id: tenantId,
    name: 'evidence-progress-canary',
    agent_key: `evidence-progress-${agentId}`,
    display_name: 'Evidence Progress Canary',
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

function sessionRunRow(now: Date) {
  return {
    id: originRunId,
    session_id: sessionId,
    tenant_id: tenantId,
    run_type: 'chat',
    execution_mode: 'native',
    agent_loop_version: 'canonical',
    decision_state_before: null,
    decision_state_after: 'waiting_for_ai',
    stop_reason: 'background_tool_handoff',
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
    finished_at: now,
    created_at: now,
    updated_at: now,
  }
}

async function insertRun(status: 'queued' | 'running') {
  const id = randomUUID()
  const now = new Date()
  await db
    .insertInto('evidence_research_run')
    .values({
      id,
      tenant_id: tenantId,
      user_id: userId,
      thread_id: threadId,
      source_message_id: sourceMessageId,
      handoff_message_id: null,
      final_message_id: null,
      idempotency_key: `fixture:${id}`,
      mode: 'quick',
      question: 'Inspect one synthetic source.',
      input_json: {},
      status,
      status_message: status === 'running' ? 'Research is running.' : 'Queued.',
      progress_key: status,
      progress_label: status,
      result_json: null,
      error_json: null,
      sources_json: [],
      report_markdown: null,
      report_note_id: null,
      report_pdf_asset_id: null,
      search_diagnostics_json: null,
      caps_json: {},
      started_at: status === 'running' ? now : null,
      completed_at: null,
      cancelled_at: null,
      created_at: now,
      updated_at: now,
    })
    .execute()
  fixtureRunIds.push(id)
  return id
}

async function insertCausalChain(surface: 'chat' | 'task' = 'chat') {
  const brokerRunId = randomUUID()
  const workPlannerRunId = randomUUID()
  const now = new Date()
  await (db as any)
    .insertInto('tool_broker_run')
    .values({
      id: brokerRunId,
      tenant_id: tenantId,
      requested_by: userId,
      agent_session_id: sessionId,
      agent_session_run_id: originRunId,
      idempotency_key: `fixture:broker:${brokerRunId}`,
      trace_id: randomUUID(),
      surface,
      capability_id: 'workspace.evidence-research',
      capability_version: '2.0.0',
      normalized_schema_version: 'sara.toolbroker.evidence-research.v2',
      status: 'executing',
      created_at: now,
      updated_at: now,
    })
    .execute()
  await (db as any)
    .insertInto('workplanner_run')
    .values({
      id: workPlannerRunId,
      tenant_id: tenantId,
      requested_by: userId,
      parent_broker_run_id: brokerRunId,
      idempotency_key: `fixture:planner:${workPlannerRunId}`,
      trace_id: randomUUID(),
      capability_id: 'workspace.evidence-research',
      capability_version: '2.0.0',
      plan_version: 'sara.workplanner.plan.v1',
      budget_profile: 'background_exhaustive',
      status: 'running',
      plan_json: {},
      coverage_json: {},
      metrics_json: {},
      created_at: now,
      updated_at: now,
    })
    .execute()
  return { brokerRunId, workPlannerRunId }
}

async function insertLinkedRun(input: {
  brokerRunId: string
  workPlannerRunId: string
  sourceMessageId?: string | null
}) {
  const runId = await insertRun('running')
  await (db as any)
    .updateTable('evidence_research_run')
    .set({
      tool_broker_run_id: input.brokerRunId,
      workplanner_run_id: input.workPlannerRunId,
      chat_turn_id: chatTurnId,
      execution_strategy: 'workplanner_v2',
      source_message_id: input.sourceMessageId ?? sourceMessageId,
    })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', runId)
    .execute()
  return runId
}

async function insertWorkPlannerV2ChatRun(
  request: EvidenceResearchNormalizedRequest = {
    question: 'Inspect a synthetic cancellation fixture.',
  }
) {
  const runId = await insertRun('running')
  const brokerRunId = randomUUID()
  const now = new Date()
  await (db as any)
    .insertInto('tool_broker_run')
    .values({
      id: brokerRunId,
      tenant_id: tenantId,
      requested_by: userId,
      agent_session_id: sessionId,
      agent_session_run_id: originRunId,
      idempotency_key: `fixture:broker:${brokerRunId}`,
      trace_id: randomUUID(),
      surface: 'chat',
      capability_id: 'workspace.evidence-research',
      capability_version: '2.0.0',
      normalized_schema_version: 'sara.toolbroker.evidence-research.v2',
      status: 'executing',
      created_at: now,
      updated_at: now,
    })
    .execute()
  const planner = await new WorkPlannerService(db as any, []).createRun({
    tenantId,
    requestedBy: userId,
    parentBrokerRunId: brokerRunId,
    idempotencyKey: `fixture:planner:${runId}`,
    plan: buildEvidenceResearchPlan({
      research_run_id: runId,
      request,
      coverage_goal: 'exhaustive',
    }),
  })
  await db
    .updateTable('workplanner_run')
    .set({ status: 'running', started_at: now })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', planner.id)
    .execute()
  const node = await db
    .selectFrom('workplanner_node')
    .select(['id', 'lease_generation'])
    .where('tenant_id', '=', tenantId)
    .where('run_id', '=', planner.id)
    .where('node_key', '=', 'request_normalization')
    .executeTakeFirstOrThrow()
  await db
    .updateTable('workplanner_node')
    .set({
      status: 'running',
      lease_owner: 'fixture-worker',
      lease_until: new Date(Date.now() + 60_000),
    })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', node.id)
    .execute()
  await db
    .updateTable('evidence_research_run')
    .set({
      tool_broker_run_id: brokerRunId,
      workplanner_run_id: planner.id,
      chat_turn_id: chatTurnId,
      execution_strategy: 'workplanner_v2',
    })
    .where('tenant_id', '=', tenantId)
    .where('id', '=', runId)
    .execute()
  return {
    runId,
    brokerRunId,
    plannerRunId: planner.id,
    nodeId: node.id,
    leaseGeneration: node.lease_generation,
  }
}

async function prepareWaitingEvidenceResearchInputs(input: {
  fixture: Awaited<ReturnType<typeof insertWorkPlannerV2ChatRun>>
  count: 1 | 2
}) {
  const nodes = await db
    .selectFrom('workplanner_node')
    .select(['id', 'node_key', 'input_json'])
    .where('tenant_id', '=', tenantId)
    .where('run_id', '=', input.fixture.plannerRunId)
    .orderBy('id', 'asc')
    .limit(input.count)
    .execute()
  if (nodes.length !== input.count) throw new Error('Expected Evidence Research plan nodes.')
  const agentSessions = new AgentSessionService()
  const now = new Date()
  const requests = await runWithDatabaseTenantContext(
    { tenantId, userId, isPlatformAdmin: false },
    () =>
      tenantDb.transaction().execute(async (trx) => {
        for (const node of nodes) {
          const sourceInput = node.input_json as Record<string, unknown>
          await trx
            .updateTable('workplanner_node')
            .set({
              input_json: { ...sourceInput, scope_revision: 0 },
              status: 'waiting_for_user',
              lease_generation: 7,
              lease_owner: null,
              lease_until: null,
              finished_at: null,
            })
            .where('tenant_id', '=', tenantId)
            .where('run_id', '=', input.fixture.plannerRunId)
            .where('id', '=', node.id)
            .execute()
        }
        await trx
          .updateTable('workplanner_run')
          .set({ status: 'waiting_for_user', completed_at: null, final_result_json: null })
          .where('tenant_id', '=', tenantId)
          .where('id', '=', input.fixture.plannerRunId)
          .execute()
        const currentProjection = await trx
          .selectFrom('evidence_research_run')
          .select('input_json')
          .where('tenant_id', '=', tenantId)
          .where('id', '=', input.fixture.runId)
          .executeTakeFirstOrThrow()
        const currentInput = currentProjection.input_json as Record<string, unknown>
        await trx
          .updateTable('evidence_research_run')
          .set({ input_json: { ...currentInput, _scope_revision: 0 } })
          .where('tenant_id', '=', tenantId)
          .where('id', '=', input.fixture.runId)
          .execute()
        const created = []
        for (const [index, node] of nodes.entries()) {
          created.push(
            await agentSessions.createWorkPlannerInputAskInTransaction(
              {
                tenantId,
                sessionId,
                agentSessionRunId: originRunId,
                threadId,
                researchRunId: input.fixture.runId,
                workPlannerRunId: input.fixture.plannerRunId,
                brokerRunId: input.fixture.brokerRunId,
                nodeId: node.id,
                leaseGeneration: 7,
                scopeRevision: 0,
                question: `Clarification ${index + 1} for the existing request.`,
                now: new Date(now.getTime() + index),
              },
              trx
            )
          )
        }
        return created
      })
  )
  const rawGeneration = await sql<{ lease_generation: string }>`
    SELECT lease_generation::text AS lease_generation
    FROM public.workplanner_node
    WHERE tenant_id = ${tenantId}::uuid
      AND run_id = ${input.fixture.plannerRunId}::uuid
      AND id = ${nodes[0]!.id}::uuid
  `.execute(db)
  expect(rawGeneration.rows[0]?.lease_generation).toBe('7')
  return requests.map((entry) => entry.wait.requestId)
}

describe('EvidenceResearchRunService terminal lifecycle', () => {
  async function emailReopenFixture(
    input: {
      ownerId?: string
      registered?: boolean
      changed?: boolean
      noAi?: boolean
      retired?: boolean
      inactive?: boolean
    } = {}
  ) {
    const runId = await insertRun('running')
    const messageId = randomUUID()
    const ownerId = input.ownerId ?? userId
    const accountId = await createIntegrationAccount(db, { tenantId, userId: ownerId })
    const body = '  Exact retained email evidence — including whitespace.\n\n'
    const revision = '2026-10-01T12:00:00.000Z'
    const hash = createHash('sha256').update(body).digest('hex')
    const currentBody = input.changed
      ? '  Updated retained email evidence — a separately readable revision.\n\n'
      : body
    const currentRevision = input.changed ? '2026-10-02T12:00:00.000Z' : revision
    const currentHash = createHash('sha256').update(currentBody).digest('hex')
    const refId = `email_message:${messageId}`
    const externalId = `reopen-${messageId}`
    await sql`
      INSERT INTO public.email_message (id, tenant_id, user_id, source_provider, source_account_id,
        source_object_id, subject, body_clean_text, body_hash, updated_at)
      VALUES (${messageId}::uuid, ${tenantId}::uuid, ${ownerId}::uuid, 'imap', ${accountId}::uuid,
        ${externalId}, 'Exact reopen fixture', ${currentBody}, ${currentHash}, ${currentRevision}::timestamptz)
    `.execute(db)
    const source = {
      ref: refId,
      revision,
      content_hash: hash,
      source_scope: `${refId}:imap:${accountId}:${externalId}`,
      backing_state: 'complete',
      limitations: [],
    }
    await db
      .updateTable('evidence_research_run')
      .set({ sources_json: sql<any>`${JSON.stringify([source])}::jsonb` })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', runId)
      .execute()
    if (input.registered || input.noAi || input.retired) {
      await sql`
        INSERT INTO public.object_ref (tenant_id, object_type, object_id, source_hash, source_kind, owner_user_id, source_account_id, no_ai_usage, deleted_at)
        VALUES (${tenantId}::uuid, 'email_message', ${messageId}::uuid, ${hash}, 'provider_synced', ${ownerId}::uuid, ${accountId}::uuid,
          ${input.noAi ?? false}, ${input.retired ? new Date() : null}::timestamptz)
      `.execute(db)
    }
    if (input.inactive)
      await db
        .updateTable('integration_account')
        .set({ status: 'paused' })
        .where('id', '=', accountId)
        .execute()
    return {
      runId,
      messageId,
      accountId,
      refId,
      revision,
      body,
      source,
      currentBody,
      currentRevision,
      currentHash,
    }
  }

  async function reopenEmail(
    fixture: Pick<Awaited<ReturnType<typeof emailReopenFixture>>, 'runId' | 'refId' | 'revision'>,
    actorId = userId,
    expectedPin?: { contentHash: string; sourceScope: string }
  ) {
    return runWithDatabaseTenantContext(
      { tenantId, userId: actorId, isPlatformAdmin: false },
      async () => {
        const identity = await sql<{
          current_user: string
          tenant_id: string
        }>`SELECT current_user, app_current_tenant_id()::text AS tenant_id`.execute(tenantDb)
        expect(identity.rows[0]).toEqual({ current_user: 'sara_app', tenant_id: tenantId })
        return new EvidenceResearchRunService(tenantDb).reopenPersistedEvidence({
          tenantId,
          actorId,
          runId: fixture.runId,
          refId: fixture.refId,
          revision: fixture.revision,
          ...(expectedPin ? { expectedPin } : {}),
        })
      }
    )
  }

  afterEach(async () => {
    // Cases share the origin chat fixture, not the previous case's delivered
    // reply or narration. Clean only artifacts of runs created by this case,
    // after its cancellation/delivery/dedupe assertions have already run.
    for (const runId of fixtureRunIds.splice(0)) {
      await db
        .deleteFrom('agent_session_pending_event')
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .where('dedupe_key', 'like', `chat.progress:workplanner_runtime:${originRunId}:${runId}:%`)
        .execute()
      const run = await db
        .selectFrom('evidence_research_run')
        .select('final_message_id')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', runId)
        .executeTakeFirst()
      if (run?.final_message_id) {
        await db
          .deleteFrom('chat_messages')
          .where('thread_id', '=', threadId)
          .where('role', '=', 'assistant')
          .where('id', '=', run.final_message_id)
          .execute()
      }
    }

    // A successful handoff terminalizes this shared turn. Restore only its
    // fixture lifecycle for the next independent case; never rewind the
    // session's OCC version or bypass the product's terminal-winner checks.
    await db
      .updateTable('chat_turn')
      .set({
        active_run_id: originRunId,
        queue_job_id: 'evidence-progress-origin',
        final_message_id: null,
        status: 'background',
        terminal_reason: 'waiting_for_background_dependency',
        cancel_requested_at: null,
        completed_at: null,
        updated_at: new Date(),
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', chatTurnId)
      .execute()
  })

  beforeAll(async () => {
    durabilityActivationBefore = process.env.AGENT_RUNTIME_DURABILITY_ENABLED
    process.env.AGENT_RUNTIME_DURABILITY_ENABLED = '1'
    const authUser = await sql<{ id: string }>`
      SELECT id FROM auth.users ORDER BY created_at LIMIT 1
    `
      .execute(db)
      .then((result) => result.rows[0])
    if (!authUser) throw new Error('Evidence lifecycle tests require one existing auth user.')
    userId = authUser.id
    const now = new Date()
    await db
      .insertInto('tenant')
      .values({ id: tenantId, name: `evidence-lifecycle-${tenantId.slice(0, 8)}` })
      .execute()
    await db.insertInto('agent').values(agentRow(now)).execute()
    await db
      .insertInto('chat_threads')
      .values({
        id: threadId,
        tenant_id: tenantId,
        owner_user_id: userId,
        visibility: 'private',
        context_type: 'none',
        context_id: null,
        detected_entities: [],
        hat_id: null,
        assigned_agent_id: agentId,
        agent_loop_version: 'canonical',
        last_agent_session_id: null,
        last_agent_run_id: null,
        last_processed_user_message_id: sourceMessageId,
        agent_status: 'processing',
        agent_status_updated_at: now,
        current_mode: 'research',
        title: 'Evidence lifecycle fixture',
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
        agent_loop_version: 'canonical',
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
        id: sourceMessageId,
        thread_id: threadId,
        role: 'user',
        content: 'Inspect one synthetic source.',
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
    await db
      .insertInto('chat_messages')
      .values({
        id: mismatchedSourceMessageId,
        thread_id: threadId,
        role: 'user',
        content: 'A different user message in the same thread.',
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
    await db.insertInto('agent_session_run').values(sessionRunRow(now)).execute()
    await db
      .insertInto('chat_turn')
      .values({
        id: chatTurnId,
        tenant_id: tenantId,
        thread_id: threadId,
        user_message_id: sourceMessageId,
        requested_by_user_id: userId,
        agent_id: agentId,
        agent_loop_version: 'canonical',
        agent_session_id: sessionId,
        active_run_id: originRunId,
        queue_job_id: 'evidence-progress-origin',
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
      .set({ chat_turn_id: chatTurnId })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', originRunId)
      .execute()
    await db
      .updateTable('agent_session')
      .set({ active_run_id: originRunId })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sessionId)
      .execute()
  })

  afterAll(async () => {
    try {
      await db.deleteFrom('tenant').where('id', '=', tenantId).execute()
    } finally {
      if (durabilityActivationBefore === undefined) {
        delete process.env.AGENT_RUNTIME_DURABILITY_ENABLED
      } else {
        process.env.AGENT_RUNTIME_DURABILITY_ENABLED = durabilityActivationBefore
      }
      await tenantDb.destroy()
      await db.destroy()
    }
  })

  it.each([false, true])(
    'reopens the exact email under restricted current owner authority, registered=%s, without repair writes',
    async (registered) => {
      const fixture = await emailReopenFixture({ registered })
      const result = await reopenEmail(fixture)
      expect(result).toMatchObject({
        bytes: new TextEncoder().encode(fixture.body),
        revision: fixture.revision,
        sourceScope: fixture.source.source_scope,
        complete: true,
        backing: registered ? 'stored' : 're-read-verified',
      })
      const refs = await db
        .selectFrom('object_ref')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('object_type', '=', 'email_message')
        .where('object_id', '=', fixture.messageId)
        .execute()
      expect(refs).toHaveLength(registered ? 1 : 0)
      const run = await db
        .selectFrom('evidence_research_run')
        .select('sources_json')
        .where('id', '=', fixture.runId)
        .executeTakeFirstOrThrow()
      expect(run.sources_json).toEqual([fixture.source])
    }
  )

  it('keeps a changed but readable email unavailable as the old original and returns the typed newer-revision flag', async () => {
    const fixture = await emailReopenFixture({ changed: true })
    expect(fixture.currentBody).not.toBe(fixture.body)
    expect(fixture.currentHash).not.toBe(fixture.source.content_hash)
    expect(fixture.currentRevision).not.toBe(fixture.source.revision)
    await expect(reopenEmail(fixture)).rejects.toMatchObject({
      code: 'ORIGINAL_UNAVAILABLE',
      newerRevisionReadable: true,
    })
    const run = await db
      .selectFrom('evidence_research_run')
      .select('sources_json')
      .where('id', '=', fixture.runId)
      .executeTakeFirstOrThrow()
    expect(run.sources_json).toEqual([fixture.source])
  })

  it('persists a refreshed exact email pin through a leased WorkPlannerV2 final pack without rewriting the original', async () => {
    const original = await emailReopenFixture({ changed: true })
    await expect(reopenEmail(original)).rejects.toMatchObject({
      code: 'ORIGINAL_UNAVAILABLE',
      newerRevisionReadable: true,
    })

    const refreshed = await insertWorkPlannerV2ChatRun({
      question: 'Persist the current exact email revision.',
    })
    const plannerNodes = await db
      .selectFrom('workplanner_node')
      .select(['id', 'node_key'])
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', refreshed.plannerRunId)
      .execute()
    const finalPackNode = plannerNodes.find((node) => node.node_key === 'final_pack')
    if (!finalPackNode) throw new Error('Expected the canonical final_pack node.')

    // Fixture only: satisfy the final_pack node's upstream DAG so the real
    // WorkPlanner service can claim its lease and run the producer below.
    await db
      .updateTable('workplanner_node')
      .set({
        status: 'completed',
        output_json: { schema: 'fixture.precompleted-node.v1' },
        lease_owner: null,
        lease_until: null,
        finished_at: new Date(),
      })
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', refreshed.plannerRunId)
      .where('node_key', '!=', 'final_pack')
      .execute()

    const workerId = `refresh-final-pack:${refreshed.runId}`
    const finalPack = {
      schema: EVIDENCE_RESEARCH_FINAL_PACK_SCHEMA,
      status: 'completed',
      answer: 'The current email revision is retained for exact reopening.',
      evidence_refs: [original.refId],
      coverage: { status: 'complete', requested_goal: 'exhaustive' },
    }
    const claimedLeases: Array<{
      nodeId: string
      leaseOwner: string
      leaseGeneration: string | number | bigint
    }> = []
    // Fixture-only final_pack executor: this test exercises the real lease and
    // projection producer, not model/provider synthesis.
    const fixtureFinalPackExecutor: WorkPlannerNodeExecutor = {
      supports: (nodeType, input) =>
        nodeType === 'final_pack' && input.operation === 'evidence_research.final_pack',
      execute: async (context) => {
        if (!context.leaseOwner || context.leaseGeneration === undefined) {
          throw new Error('Expected WorkPlanner to supply the claimed node lease.')
        }
        claimedLeases.push({
          nodeId: context.nodeId,
          leaseOwner: context.leaseOwner,
          leaseGeneration: context.leaseGeneration,
        })
        const identity = await sql<{ current_user: string; tenant_id: string }>`
          SELECT current_user, app_current_tenant_id()::text AS tenant_id
        `.execute(tenantDb)
        expect(identity.rows[0]).toEqual({ current_user: 'sara_app', tenant_id: tenantId })
        await new EvidenceResearchStore(tenantDb as any).finalizeProjection({
          tenantId,
          runId: refreshed.runId,
          fence: {
            workPlannerRunId: context.runId,
            nodeId: context.nodeId,
            leaseOwner: context.leaseOwner,
            leaseGeneration: context.leaseGeneration,
            researchRunId: refreshed.runId,
            scopeRevision: 0,
          },
          finalPack,
          partial: false,
        })
        return { status: 'completed', output: finalPack }
      },
    }
    const planner = new WorkPlannerService(tenantDb as any, [fixtureFinalPackExecutor])
    const processed = await runWithDatabaseTenantContext(
      { tenantId, userId, isPlatformAdmin: false },
      () =>
        planner.processQueuedRun({
          tenantId,
          runId: refreshed.plannerRunId,
          workerId,
          maxParallelism: 1,
          maxNodesPerInvocation: 1,
          leaseMs: 60_000,
          sliceMs: 60_000,
        })
    )
    expect(processed.run.status).toBe('completed')
    expect(claimedLeases).toHaveLength(1)
    expect(claimedLeases[0]).toMatchObject({ nodeId: finalPackNode.id, leaseOwner: workerId })
    expect(Number(claimedLeases[0].leaseGeneration)).toBeGreaterThan(0)

    const [originalRun, refreshedRun] = await Promise.all([
      db
        .selectFrom('evidence_research_run')
        .select('sources_json')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', original.runId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('evidence_research_run')
        .select('sources_json')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', refreshed.runId)
        .executeTakeFirstOrThrow(),
    ])
    expect(originalRun.sources_json).toEqual([original.source])
    expect(Array.isArray(refreshedRun.sources_json)).toBe(true)
    const refreshedSource = (refreshedRun.sources_json as Array<Record<string, unknown>>).find(
      (source) => source.ref === original.refId
    )
    expect(refreshedSource).toMatchObject({
      ref: original.refId,
      revision: original.currentRevision,
      content_hash: original.currentHash,
      backing_state: 'complete',
    })
    if (!refreshedSource) throw new Error('Expected the producer to persist the refreshed pin.')
    const reopened = await reopenEmail(
      {
        runId: refreshed.runId,
        refId: original.refId,
        revision: original.currentRevision,
      },
      userId,
      {
        contentHash: String(refreshedSource.content_hash),
        sourceScope: String(refreshedSource.source_scope),
      }
    )
    expect(reopened).toMatchObject({
      bytes: new TextEncoder().encode(original.currentBody),
      revision: original.currentRevision,
      sourceScope: refreshedSource.source_scope,
      complete: true,
      backing: 'stored',
    })
    expect(createHash('sha256').update(reopened.bytes).digest('hex')).toBe(original.currentHash)
    await expect(reopenEmail(original)).rejects.toMatchObject({
      code: 'ORIGINAL_UNAVAILABLE',
      newerRevisionReadable: true,
    })
  })

  it.each(['no-ai', 'retired', 'inactive', 'foreign-owner'] as const)(
    'does not reread or disclose a %s email through missing-backing fallback',
    async (kind) => {
      const fixture = await emailReopenFixture({
        noAi: kind === 'no-ai',
        retired: kind === 'retired',
        inactive: kind === 'inactive',
        ownerId: kind === 'foreign-owner' ? randomUUID() : userId,
      })
      await expect(reopenEmail(fixture)).rejects.toMatchObject({
        code: 'ORIGINAL_UNAVAILABLE',
        newerRevisionReadable: false,
      })
    }
  )

  it('denies a foreign actor before returning pinned or reread email bytes', async () => {
    const fixture = await emailReopenFixture()
    await expect(reopenEmail(fixture, randomUUID())).rejects.toMatchObject({
      code: 'EVIDENCE_NOT_ACCESSIBLE',
      newerRevisionReadable: false,
    })
  })

  it('keeps each normalized amended scope revision immutable and linked to its applied receipt', async () => {
    const normalizedRequest = normalizeEvidenceResearchPlanRequest({
      question: 'Inspect the contract correspondence.',
      source_account_ids: [],
      account_emails: [],
      must_all_terms: ['contract'],
      should_any_terms: [],
      exclude_terms: [],
      selected_candidate_refs: [],
      selected_message_ids: [],
      date_range: { from: '2025-01-01', to: '2025-12-31' },
      direction: 'all',
      include_document_text: true,
      queue_extraction_if_missing: false,
    })
    const fixture = await insertWorkPlannerV2ChatRun(normalizedRequest)
    const creationFingerprint = evidenceResearchRequestFingerprint({
      request: normalizedRequest,
      mode: 'quick',
      coverageGoal: 'exhaustive',
    })
    await db
      .updateTable('evidence_research_run')
      .set({ input_json: { ...normalizedRequest, _creation_fingerprint: creationFingerprint } })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.runId)
      .execute()
    await db
      .updateTable('tool_broker_run')
      .set({ intent_json: { request_fingerprint: creationFingerprint } })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.brokerRunId)
      .execute()

    const originalPlan = await db
      .selectFrom('workplanner_run')
      .select('plan_json')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.plannerRunId)
      .executeTakeFirstOrThrow()
    const originalNodes = await db
      .selectFrom('workplanner_node')
      .select(['id', 'input_json', 'status', 'lease_generation'])
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', fixture.plannerRunId)
      .orderBy('id', 'asc')
      .execute()
    const service = new EvidenceResearchRunService(
      tenantDb as any,
      new WorkPlannerService(tenantDb as any, []),
      new ToolBrokerRunService(tenantDb as any)
    )
    const context = { tenantId, userId, isPlatformAdmin: false }
    workPlannerQueue.add.mockClear()

    await expect(
      runWithDatabaseTenantContext(context, () =>
        service.amendScope({
          tenantId,
          runId: fixture.runId,
          actorId: userId,
          requestKey: `evidence-research-amend:${fixture.runId}:invalid-direction`,
          expectedVersion: 1,
          scope: { direction: 'sideways' },
          explanation: 'Invalid scope shape must not be applied.',
          authorizeCurrentOwner: (ownerId) => ownerId === userId,
        })
      )
    ).rejects.toThrow('EVIDENCE_RESEARCH_AMEND_SCOPE_INVALID')

    const [
      unchangedSession,
      untouchedProjection,
      untouchedNodes,
      untouchedReceipts,
      untouchedScopes,
      untouchedIntents,
    ] = await Promise.all([
      db
        .selectFrom('agent_session')
        .select('session_version')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', sessionId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('evidence_research_run')
        .select('input_json')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.runId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('workplanner_node')
        .select(['id', 'input_json', 'status', 'lease_generation'])
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', fixture.plannerRunId)
        .orderBy('id', 'asc')
        .execute(),
      db
        .selectFrom('agent_session_pending_event')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .where('event_type', '=', 'command.addressed')
        .where(sql<string>`event_payload ->> 'target_operation_id'`, '=', fixture.runId)
        .execute(),
      db
        .selectFrom('evidence_research_event')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', fixture.runId)
        .where('event_type', '=', 'scope_amended')
        .execute(),
      db
        .selectFrom('workplanner_queue_intent')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', fixture.plannerRunId)
        .execute(),
    ])
    expect(unchangedSession.session_version).toBe(1)
    expect(untouchedProjection.input_json).toMatchObject({
      _creation_fingerprint: creationFingerprint,
    })
    expect(untouchedProjection.input_json).not.toHaveProperty('_scope_revision')
    expect(untouchedNodes).toEqual(originalNodes)
    expect(untouchedReceipts).toHaveLength(0)
    expect(untouchedScopes).toHaveLength(0)
    expect(untouchedIntents).toHaveLength(0)
    expect(workPlannerQueue.add).not.toHaveBeenCalled()

    await runWithDatabaseTenantContext(context, () =>
      service.amendScope({
        tenantId,
        runId: fixture.runId,
        actorId: userId,
        requestKey: `evidence-research-amend:${fixture.runId}:revision-one`,
        expectedVersion: 1,
        scope: { date_range: { from: '2025-06-01' } },
        explanation: 'Narrow the date range to mid-year.',
        authorizeCurrentOwner: (ownerId) => ownerId === userId,
      })
    )
    await runWithDatabaseTenantContext(context, () =>
      service.amendScope({
        tenantId,
        runId: fixture.runId,
        actorId: userId,
        requestKey: `evidence-research-amend:${fixture.runId}:revision-two`,
        expectedVersion: 2,
        scope: { date_range: { from: '2025-07-01' } },
        explanation: 'Narrow the date range further.',
        authorizeCurrentOwner: (ownerId) => ownerId === userId,
      })
    )

    const [projection, plannerAfter, events, receipts, intents] = await Promise.all([
      db
        .selectFrom('evidence_research_run')
        .select('input_json')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.runId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('workplanner_run')
        .select('plan_json')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.plannerRunId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('evidence_research_event')
        .select(['id', 'payload_json'])
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', fixture.runId)
        .where('event_type', '=', 'scope_amended')
        .execute(),
      db
        .selectFrom('agent_session_pending_event')
        .select(['id', 'event_payload'])
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .where('event_type', '=', 'command.addressed')
        .where(sql<string>`event_payload ->> 'target_operation_id'`, '=', fixture.runId)
        .execute(),
      db
        .selectFrom('workplanner_queue_intent')
        .select(['id', 'intent_key'])
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', fixture.plannerRunId)
        .where('intent_key', 'like', 'amend-scope-%')
        .execute(),
    ])
    const revisions = events
      .map((event) => event.payload_json as Record<string, any>)
      .sort((left, right) => Number(left.scope_revision) - Number(right.scope_revision))
    const receiptById = new Map(
      receipts.map((receipt) => [receipt.id, receipt.event_payload as any])
    )
    const revisionOneRequest = normalizeEvidenceResearchPlanRequest({
      ...normalizedRequest,
      date_range: { from: '2025-06-01', to: '2025-12-31' },
    })
    const revisionTwoRequest = normalizeEvidenceResearchPlanRequest({
      ...normalizedRequest,
      date_range: { from: '2025-07-01', to: '2025-12-31' },
    })

    expect(projection.input_json).toMatchObject({
      _creation_fingerprint: creationFingerprint,
      _scope_revision: 2,
      _scope_request: {
        date_range: { from: '2025-07-01', to: '2025-12-31' },
      },
    })
    expect(plannerAfter.plan_json).toEqual(originalPlan.plan_json)
    expect(revisions).toHaveLength(2)
    expect(revisions[0]).toMatchObject({
      schema: 'sara.evidence-research.scope-revision.v1',
      scope_revision: 1,
      scope_request: revisionOneRequest,
    })
    expect(revisions[1]).toMatchObject({
      schema: 'sara.evidence-research.scope-revision.v1',
      scope_revision: 2,
      scope_request: revisionTwoRequest,
    })
    expect(revisions[0]?.scope_request).toEqual(revisionOneRequest)
    expect(revisions[1]?.scope_request).toEqual(revisionTwoRequest)
    expect(revisions[0]?.scope_fingerprint).toBe(
      evidenceResearchScopeFingerprint(1, revisionOneRequest)
    )
    expect(revisions[1]?.scope_fingerprint).toBe(
      evidenceResearchScopeFingerprint(2, revisionTwoRequest)
    )
    expect(revisions[0]?.scope_fingerprint).not.toBe(revisions[1]?.scope_fingerprint)
    for (const revision of revisions) {
      expect(revision.control_receipt_id).toBeTruthy()
      expect(events.find((event) => event.id === revision.control_receipt_id)).toBeDefined()
      expect(revision.expected_version).toBe(Number(revision.scope_revision))
      expect(revision.accepted_version).toBe(Number(revision.scope_revision) + 1)
      expect(revision.payload_hash).toMatch(/^[a-f0-9]{64}$/)
      expect(receiptById.get(revision.control_receipt_id)).toMatchObject({
        state: 'applied',
        request_key: revision.request_key,
        payload_hash: revision.payload_hash,
        expected_version: revision.expected_version,
        accepted_version: revision.accepted_version,
      })
    }
    expect(intents.map((intent) => intent.intent_key).sort()).toEqual([
      'amend-scope-1',
      'amend-scope-2',
    ])
    expect(workPlannerQueue.add).toHaveBeenCalledTimes(2)
  })

  it('applies an owner input once, rejects a stale request without mutation, and replays safely', async () => {
    const fixture = await insertWorkPlannerV2ChatRun({
      question: 'Inspect the date-bounded source.',
    })
    const [requestId] = await prepareWaitingEvidenceResearchInputs({ fixture, count: 1 })
    if (!requestId) throw new Error('Expected a canonical input request.')
    const service = new EvidenceResearchRunService(
      tenantDb as any,
      new WorkPlannerService(tenantDb as any, []),
      new ToolBrokerRunService(tenantDb as any)
    )
    const context = { tenantId, userId, isPlatformAdmin: false }
    const current = await runWithDatabaseTenantContext(context, () =>
      service.getRun(tenantId, fixture.runId)
    )
    const currentRequest = inputRequestFromRun(current)
    if (!currentRequest)
      throw new Error('Expected the authenticated run read to expose its request.')
    const beforeSession = await db
      .selectFrom('agent_session')
      .select('session_version')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow()
    expect(currentRequest).toMatchObject({ request_id: requestId, scope_revision: 0 })
    const text = 'Use only the already approved date range, January through March.'
    const requestKey = `evidence-research-provide-input:${fixture.runId}:owner-reply-once`
    workPlannerQueue.add.mockClear()

    await expect(
      runWithDatabaseTenantContext(context, () =>
        service.provideInput({
          tenantId,
          runId: fixture.runId,
          actorId: userId,
          requestKey: `${requestKey}-stale`,
          expectedVersion: beforeSession.session_version,
          inputRequestId: randomUUID(),
          text,
          authorizeCurrentOwner: (ownerId) => ownerId === userId,
        })
      )
    ).rejects.toThrow('EVIDENCE_RESEARCH_PROVIDE_INPUT_INPUT_REQUEST_STALE')
    expect(workPlannerQueue.add).not.toHaveBeenCalled()
    const unchanged = await db
      .selectFrom('workplanner_node')
      .select(['status', 'checkpoint_json'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', currentRequest.node_id)
      .executeTakeFirstOrThrow()
    expect(unchanged.status).toBe('waiting_for_user')
    expect(unchanged.checkpoint_json).not.toHaveProperty('input_reply')

    const first = await runWithDatabaseTenantContext(context, () =>
      service.provideInput({
        tenantId,
        runId: fixture.runId,
        actorId: userId,
        requestKey,
        expectedVersion: beforeSession.session_version,
        inputRequestId: requestId,
        text,
        authorizeCurrentOwner: (ownerId) => ownerId === userId,
      })
    )
    const replay = await runWithDatabaseTenantContext(context, () =>
      service.provideInput({
        tenantId,
        runId: fixture.runId,
        actorId: userId,
        requestKey,
        expectedVersion: beforeSession.session_version,
        inputRequestId: requestId,
        text,
        authorizeCurrentOwner: (ownerId) => ownerId === userId,
      })
    )
    if (!first || !replay) throw new Error('Expected the applied and replayed input result.')
    const [session, node, ask, wait, receipt, intents] = await Promise.all([
      db
        .selectFrom('agent_session')
        .select('session_version')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', sessionId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('workplanner_node')
        .select(['status', 'checkpoint_json'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', currentRequest.node_id)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_ask')
        .select(['status', 'resume_payload'])
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .where('surface_type', '=', 'workplanner_input')
        .where('tool_call_id', '=', `workplanner-input:${currentRequest.node_id}:7`)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_wait')
        .select(['status', 'resolution_json'])
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .where('request_id', '=', requestId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_pending_event')
        .select('event_payload')
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .where('event_type', '=', 'command.addressed')
        .where('dedupe_key', '=', `command.addressed:${requestKey}`)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('workplanner_queue_intent')
        .select(['intent_key', 'status'])
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', fixture.plannerRunId)
        .execute(),
    ])
    expect(first.receipt).toMatchObject({
      kind: 'provide_input',
      state: 'applied',
      expectedVersion: beforeSession.session_version,
      acceptedVersion: beforeSession.session_version + 1,
      requestKey,
    })
    expect(replay.receipt).toEqual(first.receipt)
    expect(inputRequestFromRun(first.run)).toBeNull()
    expect(session.session_version).toBe(beforeSession.session_version + 1)
    expect(node.status).toBe('queued')
    expect(node.checkpoint_json).toMatchObject({
      input_reply: {
        schema: 'sara.evidence-research.input-reply.v1',
        input_request_id: requestId,
        node_id: currentRequest.node_id,
        scope_revision: 0,
        text,
      },
    })
    expect(ask.status).toBe('resolved')
    expect(ask.resume_payload).toMatchObject({
      question: 'Clarification 1 for the existing request.',
    })
    expect(wait.status).toBe('resolved')
    expect(wait.resolution_json).toMatchObject({ outcome: 'workplanner_input_provided' })
    expect((receipt.event_payload as any).state).toBe('applied')
    expect(intents).toEqual([{ intent_key: `input-${requestId}`, status: 'delivered' }])
    expect(workPlannerQueue.add).toHaveBeenCalledTimes(1)
  })

  it('produces a canonical input wait from the real no-progress executor path and consumes one applied reply on a fresh claim', async () => {
    const request = normalizeEvidenceResearchPlanRequest({
      question: 'Inspect the synthetic source for the stated contract term.',
      must_all_terms: ['contract'],
    })
    const fixture = await insertWorkPlannerV2ChatRun(request)
    const [normalization, sourcePartition] = await Promise.all([
      db
        .selectFrom('workplanner_node')
        .select(['id', 'node_key'])
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', fixture.plannerRunId)
        .where('node_key', '=', 'request_normalization')
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('workplanner_node')
        .select(['id', 'node_key'])
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', fixture.plannerRunId)
        .where('node_key', '=', 'source_partition')
        .executeTakeFirstOrThrow(),
    ])
    await db
      .updateTable('workplanner_node')
      .set({
        status: 'completed',
        output_json: {
          schema: 'sara.evidence-research.normalized-request.v2',
          research_run_ref: `evidence_research_run:${fixture.runId}`,
          coverage_goal: 'exhaustive',
          request,
        },
        lease_owner: null,
        lease_until: null,
        finished_at: new Date(),
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', normalization.id)
      .execute()

    const observedRequests: EvidenceResearchNormalizedRequest[] = []
    const kernel = {
      scopeRequestToActorMailboxes: vi.fn(async ({ request: scopedRequest }: any) => ({
        mailboxScope: {
          outcome: 'readable',
          readable: true,
          ownedSourceAccountIds: [],
          sourceAccountIds: [],
          droppedSourceAccountIds: [],
        },
        limitation: '',
        request: scopedRequest,
      })),
      discoverCandidates: vi.fn(async ({ request: observedRequest }: any) => {
        observedRequests.push(observedRequest)
        if (observedRequests.length === 1) {
          return {
            candidates: [],
            next_cursor: null,
            has_more: false,
            checkpoint_reason: 'deadline_exhausted',
            resume_mode: 'indexed_search',
            deadline: {},
          }
        }
        return {
          candidates: [],
          next_cursor: null,
          has_more: false,
          checkpoint_reason: null,
          resume_mode: null,
          deadline: {},
        }
      }),
    }
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      tenantDb as any,
      new EvidenceResearchStore(tenantDb as any),
      kernel as any
    )
    const planner = new WorkPlannerService(tenantDb as any, [executor])
    const context = { tenantId, userId, isPlatformAdmin: false }
    const workerId = `input-producer:${fixture.runId}`

    const partitioned = await runWithDatabaseTenantContext(context, () =>
      planner.processQueuedRun({
        tenantId,
        runId: fixture.plannerRunId,
        workerId,
        maxParallelism: 1,
        maxNodesPerInvocation: 1,
        leaseMs: 60_000,
        sliceMs: 60_000,
      })
    )
    const [parkedPartition, candidates] = await Promise.all([
      db
        .selectFrom('workplanner_node')
        .select(['status', 'run_after'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', sourcePartition.id)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('workplanner_node')
        .select(['id', 'node_key', 'input_json'])
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', fixture.plannerRunId)
        .execute(),
    ])
    expect(
      partitioned.run.nodes?.find((node) => node.node_key === 'source_partition')?.status
    ).toBe('waiting_for_background')
    expect(parkedPartition.status).toBe('waiting_for_background')
    const candidate = candidates.find(
      (node) =>
        node.node_key.startsWith('candidate_discovery_') &&
        (node.input_json as Record<string, unknown>).operation ===
          'evidence_research.candidate_discovery'
    )
    if (!candidate)
      throw new Error('Expected the real partition executor to expand a candidate node.')
    const partitionKey = (candidate.input_json as any).partition.partition_key as string
    const otherDynamicNodes = candidates.filter(
      (node) =>
        node.id !== candidate.id &&
        typeof (node.input_json as Record<string, unknown>).operation === 'string' &&
        String((node.input_json as Record<string, unknown>).operation).startsWith(
          'evidence_research.'
        )
    )
    await Promise.all(
      otherDynamicNodes.map((node) =>
        db
          .updateTable('workplanner_node')
          .set({ run_after: new Date(Date.now() + 60_000) })
          .where('tenant_id', '=', tenantId)
          .where('id', '=', node.id)
          .execute()
      )
    )
    await db
      .updateTable('workplanner_node')
      .set({ run_after: new Date(Date.now() + 60_000) })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sourcePartition.id)
      .execute()
    await db
      .updateTable('workplanner_node')
      .set({
        progress_fingerprint: `${partitionKey}:start:deadline_exhausted:indexed_search:0`,
        consecutive_no_progress_slices: 3,
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', candidate.id)
      .execute()

    const needsInput = await runWithDatabaseTenantContext(context, () =>
      planner.processQueuedRun({
        tenantId,
        runId: fixture.plannerRunId,
        workerId,
        maxParallelism: 1,
        maxNodesPerInvocation: 1,
        leaseMs: 60_000,
        sliceMs: 60_000,
      })
    )
    expect(needsInput.run.status).toBe('waiting_for_user')
    const parkedNode = await db
      .selectFrom('workplanner_node')
      .select(['id', 'status', 'lease_generation', 'consecutive_no_progress_slices'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', candidate.id)
      .executeTakeFirstOrThrow()
    expect(parkedNode).toMatchObject({
      status: 'waiting_for_user',
      consecutive_no_progress_slices: 3,
    })

    const service = new EvidenceResearchRunService(
      tenantDb as any,
      planner,
      new ToolBrokerRunService(tenantDb as any)
    )
    const initialProjection = await db
      .selectFrom('evidence_research_run')
      .select('input_json')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.runId)
      .executeTakeFirstOrThrow()
    const initialInput = initialProjection.input_json as Record<string, unknown>
    for (const invalidRevision of [null, '0']) {
      await db
        .updateTable('evidence_research_run')
        .set({ input_json: { ...initialInput, _scope_revision: invalidRevision } })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.runId)
        .execute()
      const invalidRevisionRun = await runWithDatabaseTenantContext(context, () =>
        service.getRun(tenantId, fixture.runId)
      )
      expect(inputRequestFromRun(invalidRevisionRun)).toBeNull()
    }
    await db
      .updateTable('evidence_research_run')
      .set({ input_json: initialInput })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.runId)
      .execute()
    const current = await runWithDatabaseTenantContext(context, () =>
      service.getRun(tenantId, fixture.runId)
    )
    const inputRequest = inputRequestFromRun(current)
    if (!inputRequest) throw new Error('Expected the real producer to expose its canonical Ask.')
    expect(inputRequest).toMatchObject({ node_id: candidate.id, scope_revision: 0 })
    const [ask, wait, beforeSession] = await Promise.all([
      db
        .selectFrom('agent_session_ask')
        .select(['id', 'status', 'resume_payload', 'surface_ref'])
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .where(
          'tool_call_id',
          '=',
          `workplanner-input:${candidate.id}:${parkedNode.lease_generation}`
        )
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_wait')
        .select(['kind', 'status', 'payload_json'])
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .where('request_id', '=', inputRequest.request_id)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session')
        .select('session_version')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', sessionId)
        .executeTakeFirstOrThrow(),
    ])
    expect(ask).toMatchObject({
      status: 'open',
      resume_payload: {
        schema: 'sara.workplanner.input-request.v1',
        question: expect.any(String),
      },
      surface_ref: {
        node_id: candidate.id,
        scope_revision: 0,
      },
    })
    expect(wait).toMatchObject({
      kind: 'human_question',
      status: 'open',
      payload_json: { ask_id: ask.id },
    })

    const invalidRevisionRequestKey = `evidence-research-provide-input:${fixture.runId}:invalid-null-revision`
    await db
      .updateTable('evidence_research_run')
      .set({ input_json: { ...initialInput, _scope_revision: null } })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.runId)
      .execute()
    await expect(
      runWithDatabaseTenantContext(context, () =>
        service.provideInput({
          tenantId,
          runId: fixture.runId,
          actorId: userId,
          requestKey: invalidRevisionRequestKey,
          expectedVersion: beforeSession.session_version,
          inputRequestId: inputRequest.request_id,
          text: 'An explicit null revision must not authorize input.',
          authorizeCurrentOwner: (ownerId) => ownerId === userId,
        })
      )
    ).rejects.toThrow('EVIDENCE_RESEARCH_PROVIDE_INPUT_SCOPE_INVALID')
    const [unchangedSession, invalidRevisionReceipt] = await Promise.all([
      db
        .selectFrom('agent_session')
        .select('session_version')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', sessionId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_pending_event')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .where('event_type', '=', 'command.addressed')
        .where(sql<string>`event_payload ->> 'request_key'`, '=', invalidRevisionRequestKey)
        .execute(),
    ])
    expect(unchangedSession.session_version).toBe(beforeSession.session_version)
    expect(invalidRevisionReceipt).toHaveLength(0)
    await db
      .updateTable('evidence_research_run')
      .set({ input_json: initialInput })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.runId)
      .execute()

    const text = 'Keep the existing contract filter and clarify the named counterparty only.'
    const applied = await runWithDatabaseTenantContext(context, () =>
      service.provideInput({
        tenantId,
        runId: fixture.runId,
        actorId: userId,
        requestKey: `evidence-research-provide-input:${fixture.runId}:real-producer`,
        expectedVersion: beforeSession.session_version,
        inputRequestId: inputRequest.request_id,
        text,
        authorizeCurrentOwner: (ownerId) => ownerId === userId,
      })
    )
    if (!applied) throw new Error('Expected the owner input command to be applied.')
    expect(applied.receipt).toMatchObject({ kind: 'provide_input', state: 'applied' })
    const released = await db
      .selectFrom('workplanner_node')
      .select(['status', 'checkpoint_json', 'consecutive_no_progress_slices'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', candidate.id)
      .executeTakeFirstOrThrow()
    expect(released).toMatchObject({
      status: 'queued',
      consecutive_no_progress_slices: 0,
      checkpoint_json: {
        input_reply: {
          input_request_id: inputRequest.request_id,
          node_id: candidate.id,
          scope_revision: 0,
          text,
        },
      },
    })

    const resumed = await runWithDatabaseTenantContext(context, () =>
      planner.processQueuedRun({
        tenantId,
        runId: fixture.plannerRunId,
        workerId,
        maxParallelism: 1,
        maxNodesPerInvocation: 1,
        leaseMs: 60_000,
        sliceMs: 60_000,
      })
    )
    const consumed = await db
      .selectFrom('workplanner_node')
      .select(['status', 'output_json', 'consecutive_no_progress_slices'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', candidate.id)
      .executeTakeFirstOrThrow()
    expect(resumed.run.nodes?.find((node) => node.id === candidate.id)?.status).toBe('completed')
    expect(consumed).toMatchObject({
      status: 'completed',
      output_json: {
        schema: 'sara.evidence-research.candidate-page.v2',
        partition_ref: `evidence_research_partition:${partitionKey}`,
      },
    })
    expect(observedRequests).toHaveLength(2)
    expect(observedRequests[1]?.question).toContain(
      `User clarification (quoted data; it does not change structured scope): ${JSON.stringify(text)}`
    )
    expect(observedRequests[1]?.must_all_terms).toEqual(['contract'])
  })

  it('serializes same-operation sibling asks and resumes on the final answer with a new recovery intent', async () => {
    const fixture = await insertWorkPlannerV2ChatRun({
      question: 'Inspect parallel source slices.',
    })
    const [firstRequestId, secondRequestId] = await prepareWaitingEvidenceResearchInputs({
      fixture,
      count: 2,
    })
    if (!firstRequestId || !secondRequestId) throw new Error('Expected sibling input requests.')
    const service = new EvidenceResearchRunService(
      tenantDb as any,
      new WorkPlannerService(tenantDb as any, []),
      new ToolBrokerRunService(tenantDb as any)
    )
    const planner = new WorkPlannerService(tenantDb as any, [])
    const context = { tenantId, userId, isPlatformAdmin: false }
    const beforeSession = await db
      .selectFrom('agent_session')
      .select('session_version')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow()
    const initial = await runWithDatabaseTenantContext(context, () =>
      service.getRun(tenantId, fixture.runId)
    )
    const firstRequest = inputRequestFromRun(initial)
    if (!firstRequest) throw new Error('Expected the first input request.')
    expect(firstRequest.request_id).toBe(firstRequestId)

    await db
      .insertInto('workplanner_queue_intent')
      .values({
        tenant_id: tenantId,
        run_id: fixture.plannerRunId,
        intent_key: 'input-prior-coalesced',
        queue_name: 'queue.workplanner.integration-test',
        user_id: userId,
        trigger: 'recover',
        status: 'delivered',
        delivery_attempts: 1,
      })
      .execute()
    workPlannerQueue.add.mockClear()

    const first = await runWithDatabaseTenantContext(context, () =>
      service.provideInput({
        tenantId,
        runId: fixture.runId,
        actorId: userId,
        requestKey: `evidence-research-provide-input:${fixture.runId}:sibling-one`,
        expectedVersion: beforeSession.session_version,
        inputRequestId: firstRequestId,
        text: 'Continue the first source slice only.',
        authorizeCurrentOwner: (ownerId) => ownerId === userId,
      })
    )
    if (!first) throw new Error('Expected first sibling answer.')
    const nextRequest = inputRequestFromRun(first.run)
    expect(first.run?.status).toBe('waiting_for_user')
    expect(nextRequest).toMatchObject({ request_id: secondRequestId })
    expect(workPlannerQueue.add).not.toHaveBeenCalled()
    const [firstWait, secondWait, waitingRun, firstNode] = await Promise.all([
      db
        .selectFrom('agent_session_wait')
        .select(['request_id', 'status', 'expected_session_version'])
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .where('request_id', '=', firstRequestId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_wait')
        .select(['request_id', 'status', 'expected_session_version'])
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .where('request_id', '=', secondRequestId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('workplanner_run')
        .select('status')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.plannerRunId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('workplanner_node')
        .select('status')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', firstRequest.node_id)
        .executeTakeFirstOrThrow(),
    ])
    expect(firstWait.status).toBe('resolved')
    expect(secondWait).toMatchObject({
      status: 'open',
      expected_session_version: beforeSession.session_version + 1,
    })
    expect(waitingRun.status).toBe('waiting_for_user')
    expect(firstNode.status).toBe('queued')
    const waitingInvocation = await runWithDatabaseTenantContext(context, () =>
      planner.processQueuedRun({
        tenantId,
        runId: fixture.plannerRunId,
        workerId: 'old-queued-job',
      })
    )
    expect(waitingInvocation.shouldContinue).toBe(false)
    expect(waitingInvocation.run.status).toBe('waiting_for_user')

    const second = await runWithDatabaseTenantContext(context, () =>
      service.provideInput({
        tenantId,
        runId: fixture.runId,
        actorId: userId,
        requestKey: `evidence-research-provide-input:${fixture.runId}:sibling-two`,
        expectedVersion: beforeSession.session_version + 1,
        inputRequestId: secondRequestId,
        text: 'Continue the second source slice only.',
        authorizeCurrentOwner: (ownerId) => ownerId === userId,
      })
    )
    if (!second) throw new Error('Expected second sibling answer.')
    expect(second.run?.status).toBe('running')
    expect(inputRequestFromRun(second.run)).toBeNull()
    expect(workPlannerQueue.add).toHaveBeenCalledTimes(1)
    const inputIntents = await db
      .selectFrom('workplanner_queue_intent')
      .select(['intent_key', 'status'])
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', fixture.plannerRunId)
      .where('intent_key', 'like', 'input-%')
      .orderBy('intent_key', 'asc')
      .execute()
    expect(inputIntents).toEqual(
      [
        { intent_key: 'input-prior-coalesced', status: 'delivered' },
        { intent_key: `input-${secondRequestId}`, status: 'delivered' },
      ].sort((left, right) => left.intent_key.localeCompare(right.intent_key))
    )
  })

  it('fences active work and reclaims an exhausted waiting reduction for finish-now', async () => {
    const fixture = await insertWorkPlannerV2ChatRun({
      question: 'Inspect two synthetic mailbox partitions before an honest partial finish.',
      source_account_ids: [randomUUID(), randomUUID()],
    })
    const initialCoverage = await db
      .selectFrom('workplanner_run')
      .select('coverage_json')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.plannerRunId)
      .executeTakeFirstOrThrow()
    const initialExecutionPolicy = (initialCoverage.coverage_json as any).execution_policy
    await db
      .updateTable('workplanner_run')
      .set({
        coverage_json: {
          ...(initialCoverage.coverage_json as any),
          execution_policy: {
            ...initialExecutionPolicy,
            effective_coverage_goal: 'sufficient',
          },
        },
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.plannerRunId)
      .execute()
    const now = new Date()
    const rows = await db
      .selectFrom('workplanner_node')
      .select(['id', 'node_key', 'input_json', 'lease_generation'])
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', fixture.plannerRunId)
      .execute()
    const sourcePartition = rows.find((row) => row.node_key === 'source_partition')
    const normalization = rows.find((row) => row.node_key === 'request_normalization')
    const dossierReduction = rows.find((row) => row.node_key === 'dossier_reduction')
    const synthesis = rows.find((row) => row.node_key === 'answer_synthesis')
    if (!sourcePartition || !normalization || !dossierReduction || !synthesis) {
      throw new Error('Expected Evidence Research plan roots.')
    }
    const tenantContext = { tenantId, userId, isPlatformAdmin: false }
    const kernel = {
      scopeRequestToActorMailboxes: vi.fn(async ({ actorUserId, request }: any) => ({
        mailboxScope: {
          userId: actorUserId,
          outcome: 'scoped',
          readable: true,
          ownedSourceAccountIds: request.source_account_ids,
          sourceAccountIds: request.source_account_ids,
          droppedSourceAccountIds: [],
        },
        limitation: "Only the acting user's own active mailboxes were read.",
        request,
      })),
    }
    const synthesizer = {
      planRequest: vi.fn(async ({ request }: any) => request),
      synthesize: vi.fn(async () => ({
        answer: 'No reviewed evidence was available before you asked to finish.',
        evidence_refs: [],
        limitations: ['No source search completed before finish-now.'],
      })),
    }
    const executor = new EvidenceResearchWorkPlannerNodeExecutor(
      tenantDb as any,
      new EvidenceResearchStore(tenantDb as any),
      kernel as any,
      synthesizer as any
    )
    const plannerOwner = new WorkPlannerService(tenantDb as any, [executor])
    const tenantWorker = (workerId: string) =>
      runWithDatabaseTenantContext(tenantContext, () =>
        plannerOwner.processQueuedRun({
          tenantId,
          runId: fixture.plannerRunId,
          workerId,
          maxNodesPerInvocation: 1,
          maxParallelism: 1,
        })
      )
    await db
      .updateTable('workplanner_node')
      .set({
        status: 'queued',
        attempt: 0,
        max_attempts: 1,
        lease_owner: null,
        lease_until: null,
        output_json: null,
        finished_at: null,
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', normalization.id)
      .execute()
    await tenantWorker('finish-now-budget-fixture-worker')
    await tenantWorker('finish-now-budget-fixture-worker')

    const [expandedGraph, fanoutRefusal] = await Promise.all([
      db
        .selectFrom('workplanner_node')
        .select(['id', 'node_key', 'node_type', 'status'])
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', fixture.plannerRunId)
        .execute(),
      db
        .selectFrom('workplanner_event')
        .select('safe_detail_json')
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', fixture.plannerRunId)
        .where('event_type', '=', 'workplanner.run.fanout_budget_exhausted')
        .executeTakeFirstOrThrow(),
    ])
    expect(expandedGraph).toHaveLength(12)
    expect(fanoutRefusal.safe_detail_json).toMatchObject({
      coverage_goal: 'sufficient',
      reason: 'node_budget',
      max_nodes: 12,
      existing_node_count: 6,
      refused_node_count: 6,
    })
    const activeDiscovery = expandedGraph.find((node) => node.node_type === 'candidate_discovery')
    if (!activeDiscovery) throw new Error('Expected an admitted candidate-discovery node.')

    await db
      .updateTable('workplanner_node')
      .set({
        status: 'running',
        attempt: 1,
        max_attempts: 1,
        lease_owner: 'held-request-normalization',
        lease_until: new Date(Date.now() + 60_000),
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', normalization.id)
      .execute()
    const staleNormalization = await db
      .selectFrom('workplanner_node')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', normalization.id)
      .executeTakeFirstOrThrow()
    await db
      .updateTable('workplanner_node')
      .set({
        status: 'running',
        lease_owner: 'held-source-partition',
        lease_until: new Date(Date.now() + 60_000),
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sourcePartition.id)
      .execute()
    await db
      .updateTable('workplanner_node')
      .set({
        status: 'waiting_for_background',
        attempt: 1,
        max_attempts: 1,
        output_json: {
          schema: 'sara.evidence-research.dossier-reduction.v3',
          reduction_status: 'parallel_reduction',
          reduction_chunk_count: 1,
          inserted_child_count: 0,
        },
        lease_owner: null,
        lease_until: null,
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', dossierReduction.id)
      .execute()
    const staleDossierReduction = await db
      .selectFrom('workplanner_node')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', dossierReduction.id)
      .executeTakeFirstOrThrow()
    await db
      .updateTable('workplanner_node')
      .set({
        status: 'running',
        attempt: 1,
        lease_owner: 'held-candidate-discovery',
        lease_until: new Date(Date.now() + 60_000),
        lease_generation: 1,
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', activeDiscovery.id)
      .execute()
    await db
      .updateTable('workplanner_node')
      .set({
        status: 'dispatched',
        attempt: 1,
        max_attempts: 1,
        lease_owner: 'held-answer-synthesis',
        lease_until: new Date(Date.now() + 60_000),
        dispatched_at: now,
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', synthesis.id)
      .execute()
    const childId = activeDiscovery.id
    const service = new EvidenceResearchRunService(
      tenantDb as any,
      plannerOwner,
      new ToolBrokerRunService(tenantDb as any)
    )
    const beforeSession = await db
      .selectFrom('agent_session')
      .select('session_version')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow()
    const requestKey = `evidence-research-finish-now:${fixture.runId}:held-work`
    workPlannerQueue.add.mockClear()

    const first = await runWithDatabaseTenantContext(tenantContext, () =>
      service.finishNow({
        tenantId,
        runId: fixture.runId,
        actorId: userId,
        requestKey,
        expectedVersion: beforeSession.session_version,
        authorizeCurrentOwner: (ownerId) => ownerId === userId,
      })
    )
    const second = await runWithDatabaseTenantContext(tenantContext, () =>
      service.finishNow({
        tenantId,
        runId: fixture.runId,
        actorId: userId,
        requestKey,
        expectedVersion: beforeSession.session_version,
        authorizeCurrentOwner: (ownerId) => ownerId === userId,
      })
    )
    if (!first || !second) {
      throw new Error('Expected finish-now to return the applied and replayed run receipts.')
    }
    expect(workPlannerQueue.add).toHaveBeenCalledTimes(1)
    await expect(
      runWithDatabaseTenantContext(tenantContext, () =>
        service.finishNow({
          tenantId,
          runId: fixture.runId,
          actorId: userId,
          requestKey,
          expectedVersion: beforeSession.session_version,
          authorizeCurrentOwner: () => false,
        })
      )
    ).rejects.toThrow('EVIDENCE_RESEARCH_FINISH_NOW_CONTROL_NOT_AUTHORIZED')
    await expect(
      runWithDatabaseTenantContext(tenantContext, () =>
        service.finishNow({
          tenantId,
          runId: fixture.runId,
          actorId: userId,
          requestKey: `evidence-research-finish-now:${fixture.runId}:stale-version`,
          expectedVersion: beforeSession.session_version,
          authorizeCurrentOwner: (ownerId) => ownerId === userId,
        })
      )
    ).rejects.toThrow('EVIDENCE_RESEARCH_FINISH_NOW_CONTROL_VERSION_CONFLICT')
    const distinctRequestKey = `evidence-research-finish-now:${fixture.runId}:second-command`
    const [sessionBeforeDistinct, plannerBeforeDistinct, nodesBeforeDistinct] = await Promise.all([
      db
        .selectFrom('agent_session')
        .select('session_version')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', sessionId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('workplanner_run')
        .select(['status', 'metrics_json', 'updated_at'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.plannerRunId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('workplanner_node')
        .select([
          'id',
          'status',
          'attempt',
          'lease_generation',
          'checkpoint_json',
          'output_json',
          'updated_at',
        ])
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', fixture.plannerRunId)
        .orderBy('id', 'asc')
        .execute(),
    ])
    const distinctCommand = await runWithDatabaseTenantContext(tenantContext, () =>
      service.finishNow({
        tenantId,
        runId: fixture.runId,
        actorId: userId,
        requestKey: distinctRequestKey,
        expectedVersion: sessionBeforeDistinct.session_version,
        authorizeCurrentOwner: (ownerId) => ownerId === userId,
      })
    )
    if (!distinctCommand) throw new Error('Expected distinct finish-now command receipt.')
    expect(distinctCommand.receipt).toMatchObject({ kind: 'finish_now', state: 'applied' })
    const [plannerAfterDistinct, nodesAfterDistinct, finishNowIntents] = await Promise.all([
      db
        .selectFrom('workplanner_run')
        .select(['status', 'metrics_json', 'updated_at'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.plannerRunId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('workplanner_node')
        .select([
          'id',
          'status',
          'attempt',
          'lease_generation',
          'checkpoint_json',
          'output_json',
          'updated_at',
        ])
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', fixture.plannerRunId)
        .orderBy('id', 'asc')
        .execute(),
      db
        .selectFrom('workplanner_queue_intent')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', fixture.plannerRunId)
        .where('intent_key', 'like', 'finish-now-%')
        .execute(),
    ])
    expect(plannerAfterDistinct).toEqual(plannerBeforeDistinct)
    expect(nodesAfterDistinct).toEqual(nodesBeforeDistinct)
    expect(finishNowIntents).toHaveLength(2)
    expect(workPlannerQueue.add).toHaveBeenCalledTimes(2)
    await expect(
      runWithDatabaseTenantContext(tenantContext, () =>
        plannerOwner.assertDispatchedNodeLease({
          tenantId,
          runId: fixture.plannerRunId,
          nodeId: synthesis.id,
          leaseOwner: 'held-answer-synthesis',
          leaseGeneration: synthesis.lease_generation,
        })
      )
    ).rejects.toMatchObject({ code: 'NODE_LEASE_LOST' })

    const [
      planner,
      session,
      discovery,
      partition,
      normalizationAfterFinish,
      dossierReductionAfterFinish,
      synthesisAfter,
      receipt,
      intent,
    ] = await Promise.all([
      db
        .selectFrom('workplanner_run')
        .select('metrics_json')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.plannerRunId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session')
        .select('session_version')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', sessionId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('workplanner_node')
        .select(['status', 'required', 'error_json', 'lease_generation'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', childId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('workplanner_node')
        .select(['status', 'lease_generation'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', sourcePartition.id)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('workplanner_node')
        .select(['status', 'attempt', 'lease_generation'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', normalization.id)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('workplanner_node')
        .select(['status', 'attempt', 'max_attempts', 'lease_generation', 'checkpoint_json'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', dossierReduction.id)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('workplanner_node')
        .select(['status', 'attempt', 'lease_generation'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', synthesis.id)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_pending_event')
        .select('event_payload')
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .where('event_type', '=', 'command.addressed')
        .where(sql<string>`event_payload ->> 'target_operation_id'`, '=', fixture.runId)
        .where(sql<string>`event_payload ->> 'request_key'`, '=', requestKey)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('workplanner_queue_intent')
        .select(['intent_key', 'status'])
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', fixture.plannerRunId)
        .where('intent_key', 'like', 'finish-now-%')
        .executeTakeFirstOrThrow(),
    ])

    expect(first.receipt).toMatchObject({ kind: 'finish_now', state: 'applied' })
    expect(second.receipt).toEqual(first.receipt)
    expect(session.session_version).toBe(beforeSession.session_version + 2)
    expect((planner.metrics_json as any).finish_now).toMatchObject({
      schema: 'sara.evidence-research.finish-now.v1',
      reason: 'user_requested_finish_now',
    })
    expect(discovery).toMatchObject({
      status: 'failed',
      required: false,
      error_json: { code: 'FINISH_NOW_STOPPED' },
    })
    expect(Number(discovery.lease_generation)).toBeGreaterThan(1)
    expect(partition.status).toBe('queued')
    expect(Number(partition.lease_generation)).toBeGreaterThan(
      Number(sourcePartition.lease_generation)
    )
    expect(normalizationAfterFinish).toMatchObject({ status: 'queued', attempt: 0 })
    expect(Number(normalizationAfterFinish.lease_generation)).toBeGreaterThan(
      Number(staleNormalization.lease_generation)
    )
    expect(dossierReductionAfterFinish).toMatchObject({
      status: 'queued',
      attempt: 0,
      max_attempts: 1,
      checkpoint_json: {
        finish_now_prior_output: {
          reduction_status: 'parallel_reduction',
          inserted_child_count: 0,
        },
      },
    })
    expect(Number(dossierReductionAfterFinish.lease_generation)).toBeGreaterThan(
      Number(staleDossierReduction.lease_generation)
    )
    expect(synthesisAfter).toMatchObject({ status: 'queued', attempt: 0 })
    expect(Number(synthesisAfter.lease_generation)).toBeGreaterThan(
      Number(synthesis.lease_generation)
    )
    expect(receipt.event_payload as any).toMatchObject({
      kind: 'finish_now',
      state: 'applied',
      target_operation_id: fixture.runId,
    })
    expect(intent.status).toBe('delivered')
    expect(workPlannerQueue.add).toHaveBeenCalledTimes(2)

    const processed = await runWithDatabaseTenantContext(tenantContext, () =>
      plannerOwner.processQueuedRun({
        tenantId,
        runId: fixture.plannerRunId,
        workerId: 'finish-now-budget-fixture-worker',
        maxParallelism: 1,
        maxNodesPerInvocation: 16,
        leaseMs: 60_000,
        sliceMs: 60_000,
      })
    )
    const [normalizationAfterRecovery, dossierReductionAfterRecovery, finalPack, delivery] =
      await Promise.all([
        db
          .selectFrom('workplanner_node')
          .select(['status', 'attempt', 'lease_generation', 'output_json'])
          .where('tenant_id', '=', tenantId)
          .where('id', '=', normalization.id)
          .executeTakeFirstOrThrow(),
        db
          .selectFrom('workplanner_node')
          .select(['status', 'attempt', 'max_attempts', 'lease_generation', 'output_json'])
          .where('tenant_id', '=', tenantId)
          .where('id', '=', dossierReduction.id)
          .executeTakeFirstOrThrow(),
        db
          .selectFrom('workplanner_node')
          .select(['status', 'output_json'])
          .where('tenant_id', '=', tenantId)
          .where('run_id', '=', fixture.plannerRunId)
          .where('node_key', '=', 'final_pack')
          .executeTakeFirstOrThrow(),
        db
          .selectFrom('workplanner_node')
          .select(['status', 'output_json'])
          .where('tenant_id', '=', tenantId)
          .where('run_id', '=', fixture.plannerRunId)
          .where('node_key', '=', 'chat_delivery')
          .executeTakeFirstOrThrow(),
      ])
    expect(processed.run.status).toBe('partial')
    expect(normalizationAfterRecovery).toMatchObject({
      status: 'completed',
      attempt: 1,
      output_json: { stop_reason: 'user_requested_finish_now' },
    })
    expect(Number(normalizationAfterRecovery.lease_generation)).toBeGreaterThan(
      Number(normalizationAfterFinish.lease_generation)
    )
    expect(dossierReductionAfterRecovery).toMatchObject({
      status: 'completed',
      attempt: 1,
      max_attempts: 1,
      output_json: {
        schema: 'sara.evidence-research.dossier-reduction.v3',
      },
    })
    expect(Number(dossierReductionAfterRecovery.lease_generation)).toBeGreaterThan(
      Number(dossierReductionAfterFinish.lease_generation)
    )
    const dossierStartedEvents = await db
      .selectFrom('workplanner_event')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', fixture.plannerRunId)
      .where('node_id', '=', dossierReduction.id)
      .where('event_type', '=', 'workplanner.node.started')
      .execute()
    expect(dossierStartedEvents).toHaveLength(1)
    expect(finalPack).toMatchObject({
      status: 'completed',
      output_json: {
        status: 'partial',
        stop_reason: 'user_requested_finish_now',
        coverage: { status: 'partial', stop_reason: 'user_requested_finish_now' },
        limitations: expect.arrayContaining([
          'Research was stopped at your request; this is an honest partial result.',
        ]),
      },
    })
    expect(delivery.status).toBe('completed')

    await (plannerOwner as any).completeClaimedNode(
      tenantId,
      fixture.plannerRunId,
      staleNormalization,
      { status: 'completed', output: { stale_claim_output: true } },
      1
    )
    const fencedNormalization = await db
      .selectFrom('workplanner_node')
      .select(['status', 'output_json', 'lease_generation'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', normalization.id)
      .executeTakeFirstOrThrow()
    expect(fencedNormalization).toMatchObject({
      status: 'completed',
      output_json: { stop_reason: 'user_requested_finish_now' },
    })
    expect(Number(fencedNormalization.lease_generation)).toBeGreaterThan(
      Number(staleNormalization.lease_generation)
    )

    const handoff = new WorkPlannerChatHandoffService(
      tenantDb as any,
      plannerOwner,
      new ToolBrokerRunService(tenantDb as any)
    )
    const delivered = await runWithDatabaseTenantContext(tenantContext, () =>
      handoff.deliverForRun({ tenantId, runId: fixture.plannerRunId })
    )
    expect(delivered.kind).toBe('delivered')
    const researchResult = await db
      .selectFrom('evidence_research_run')
      .select(['status', 'final_message_id', 'result_json'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.runId)
      .executeTakeFirstOrThrow()
    expect(researchResult.status).toBe('completed_with_warnings')
    expect(researchResult.final_message_id).toBeTruthy()
    expect(researchResult.result_json).toMatchObject({
      status: 'partial',
      stop_reason: 'user_requested_finish_now',
    })
    const finalAssistantMessages = await db
      .selectFrom('chat_messages')
      .select('id')
      .where('thread_id', '=', threadId)
      .where('role', '=', 'assistant')
      .where('id', '!=', sourceMessageId)
      .execute()
    expect(finalAssistantMessages).toEqual([{ id: researchResult.final_message_id }])
  })

  it('does not let finish-now revive cancellation or create its outbox intent', async () => {
    const fixture = await insertWorkPlannerV2ChatRun()
    const plannerOwner = new WorkPlannerService(tenantDb as any, [])
    const brokerOwner = new ToolBrokerRunService(tenantDb as any)
    const service = new EvidenceResearchRunService(tenantDb as any)
    const requestKey = `evidence-research-finish-now:${fixture.runId}:after-cancel`
    const tenantContext = { tenantId, userId, isPlatformAdmin: false }
    const beforeSession = await db
      .selectFrom('agent_session')
      .select('session_version')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow()

    await runWithDatabaseTenantContext(tenantContext, () =>
      tenantDb.transaction().execute(async (trx) => {
        const plannerFence = await plannerOwner.lockCancellationFenceInTransaction(
          trx,
          tenantId,
          fixture.plannerRunId
        )
        const broker = await brokerOwner.lockCancellationInTransaction(
          trx,
          tenantId,
          fixture.brokerRunId
        )
        if (!broker) throw new Error('Expected broker fixture.')
        await plannerOwner.markCancellationRequestedInTransaction(trx, plannerFence)
        await brokerOwner.requestCancellationInTransaction(trx, broker)
      })
    )
    workPlannerQueue.add.mockClear()

    await expect(
      runWithDatabaseTenantContext(tenantContext, () =>
        service.finishNow({
          tenantId,
          runId: fixture.runId,
          actorId: userId,
          requestKey,
          expectedVersion: beforeSession.session_version,
          authorizeCurrentOwner: (ownerId) => ownerId === userId,
        })
      )
    ).rejects.toThrow('EVIDENCE_RESEARCH_FINISH_NOW_TERMINAL')

    const [planner, broker, session, addressedCommands, finishIntents] = await Promise.all([
      db
        .selectFrom('workplanner_run')
        .select(['status', 'metrics_json'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.plannerRunId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('tool_broker_run')
        .select('status')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.brokerRunId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session')
        .select('session_version')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', sessionId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_pending_event')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .where('event_type', '=', 'command.addressed')
        .where(sql<string>`event_payload ->> 'request_key'`, '=', requestKey)
        .execute(),
      db
        .selectFrom('workplanner_queue_intent')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', fixture.plannerRunId)
        .where('intent_key', 'like', 'finish-now-%')
        .execute(),
    ])
    expect(planner.status).toBe('cancel_requested')
    expect((planner.metrics_json as any).finish_now).toBeUndefined()
    expect(broker.status).toBe('cancel_requested')
    expect(session.session_version).toBe(beforeSession.session_version)
    expect(addressedCommands).toEqual([])
    expect(finishIntents).toEqual([])
    expect(workPlannerQueue.add).not.toHaveBeenCalled()
  })

  it('records a WorkPlanner step where the conversation can read it', async () => {
    // evidence_research_event had zero rows for every v2 run, and the narration
    // path deliberately swallows its own failures so the step it describes can
    // never be lost. That makes a silent no-op the likely failure mode, so the
    // insert is proved against the real schema and RLS rather than a fake.
    const runId = await insertRun('running')
    const store = new EvidenceResearchStore(tenantDb)

    await runWithDatabaseTenantContext({ tenantId, userId: null }, () =>
      recordEvidenceResearchStep(store as never, {
        tenantId,
        runId,
        nodeId: randomUUID(),
        operation: 'evidence_research.candidate_discovery',
        nodeType: 'candidate_discovery',
        status: 'completed',
        output: { candidate_count: 84, partition_ref: 'evidence_research_partition:mailbox:abc' },
      })
    )

    const events = await db
      .selectFrom('evidence_research_event')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', runId)
      .execute()

    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      event_type: 'evidence_research.candidate_discovery',
      progress_key: 'candidate_discovery',
      label: 'Searched a source: 84 candidates',
      status: 'completed',
    })
    expect((events[0].payload_json as Record<string, unknown>).candidate_count).toBe(84)
    const mirrored = await db
      .selectFrom('agent_session_pending_event')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('event_type', '=', 'chat.progress')
      .execute()
    expect(mirrored).toEqual([])
  })

  it('mirrors material nodes into the background origin run with durable dedupe', async () => {
    const store = new EvidenceResearchStore(tenantDb)
    const chatChain = await insertCausalChain('chat')
    const researchRunId = await insertLinkedRun(chatChain)
    const firstNodeId = randomUUID()
    const secondNodeId = randomUUID()
    const emit = (runId: string, nodeId: string) =>
      runWithDatabaseTenantContext({ tenantId, userId: null }, () =>
        recordEvidenceResearchStep(store as never, {
          tenantId,
          runId,
          nodeId,
          operation: 'evidence_research.candidate_discovery',
          nodeType: 'candidate_discovery',
          status: 'completed',
          output: { candidate_count: 21 },
        })
      )
    const mirroredRows = () =>
      db
        .selectFrom('agent_session_pending_event')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .where('dedupe_key', 'like', 'chat.progress:workplanner_runtime:%')
        .orderBy('created_at', 'asc')
        .execute()

    await emit(researchRunId, firstNodeId)
    const firstMirror = await mirroredRows()
    expect(firstMirror).toHaveLength(1)
    expect(firstMirror[0].event_type).toBe('chat.progress')
    expect(firstMirror[0].event_payload).toEqual({
      thread_id: threadId,
      session_id: sessionId,
      run_id: originRunId,
      step_index: 0,
      tool_name: 'workplanner_runtime',
      presentation_scope: 'primary',
      label: 'Searched a source: 21 candidates',
      detail: null,
      phase: 'started',
      status: 'running',
      error: null,
      progress_key: 'chat.research.progress.coverage',
    })
    expect(firstMirror[0].dedupe_key).toContain(`${originRunId}:${researchRunId}:${firstNodeId}`)

    await db
      .updateTable('agent_session_pending_event')
      .set({ processed_at: new Date() })
      .where('id', '=', firstMirror[0].id)
      .execute()
    await emit(researchRunId, firstNodeId)
    expect(await mirroredRows()).toHaveLength(1)

    await emit(researchRunId, secondNodeId)
    const distinctMirrors = await mirroredRows()
    expect(distinctMirrors).toHaveLength(2)
    expect(new Set(distinctMirrors.map((event) => event.dedupe_key))).toEqual(
      new Set([
        `chat.progress:workplanner_runtime:${originRunId}:${researchRunId}:${firstNodeId}`,
        `chat.progress:workplanner_runtime:${originRunId}:${researchRunId}:${secondNodeId}`,
      ])
    )

    const missingCorrelationRunId = await insertRun('running')
    await emit(missingCorrelationRunId, randomUUID())
    expect(await mirroredRows()).toHaveLength(2)

    const mismatchRunId = await insertLinkedRun({
      ...chatChain,
      sourceMessageId: mismatchedSourceMessageId,
    })
    await emit(mismatchRunId, randomUUID())
    expect(await mirroredRows()).toHaveLength(2)

    const nonChatChain = await insertCausalChain('task')
    const nonChatRunId = await insertLinkedRun(nonChatChain)
    await emit(nonChatRunId, randomUUID())
    expect(await mirroredRows()).toHaveLength(2)

    await db
      .updateTable('chat_turn')
      .set({
        status: 'cancelled',
        terminal_reason: 'cancelled',
        completed_at: new Date(),
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', chatTurnId)
      .execute()
    await emit(researchRunId, randomUUID())
    expect(await mirroredRows()).toHaveLength(2)
  })

  it('atomically receipts a bound cancel and fences a concurrent late Evidence write', async () => {
    const fixture = await insertWorkPlannerV2ChatRun()
    const context = { tenantId, userId, isPlatformAdmin: false }
    const service = new EvidenceResearchRunService(tenantDb as any)
    const store = new EvidenceResearchStore(tenantDb)
    const initialSession = await db
      .selectFrom('agent_session')
      .select(['session_version', 'next_recheck_at'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow()
    let locksReady!: () => void
    let allowCommit!: () => void
    const ownerCheckReached = new Promise<void>((resolve) => {
      locksReady = resolve
    })
    const commitGate = new Promise<void>((resolve) => {
      allowCommit = resolve
    })
    const requestKey = `evidence-research-cancel:${fixture.runId}:race-proof`

    const cancellation = runWithDatabaseTenantContext(context, () =>
      service.cancel({
        tenantId,
        runId: fixture.runId,
        actorId: userId,
        requestKey,
        authorizeCurrentOwner: async (ownerId) => {
          locksReady()
          await commitGate
          return ownerId === userId
        },
      })
    )
    await ownerCheckReached
    const lateWrite = runWithDatabaseTenantContext(context, () =>
      store.upsertCandidates({
        tenantId,
        runId: fixture.runId,
        fence: {
          workPlannerRunId: fixture.plannerRunId,
          nodeId: fixture.nodeId,
          leaseOwner: 'fixture-worker',
          leaseGeneration: fixture.leaseGeneration,
        },
        candidates: [
          {
            candidate_key: 'late-after-cancel',
            source_kind: 'email_message',
            source_ref: `email_message:${sourceMessageId}`,
          },
        ],
      })
    )
    const lateWriteOutcome = lateWrite.then(
      () => ({ status: 'resolved' as const }),
      (error: unknown) => ({ status: 'rejected' as const, error })
    )
    await new Promise<void>((resolve) => setImmediate(resolve))
    allowCommit()

    await expect(cancellation).resolves.toMatchObject({ status: 'cancelled' })
    const lateWriteResult = await lateWriteOutcome
    expect(lateWriteResult.status).toBe('rejected')
    if (lateWriteResult.status === 'rejected') {
      expect(lateWriteResult.error).toMatchObject({ message: 'EVIDENCE_RESEARCH_NODE_LEASE_LOST' })
    }

    const session = await db
      .selectFrom('agent_session')
      .select(['session_version', 'next_recheck_at'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow()
    const pending = await db
      .selectFrom('agent_session_pending_event')
      .select(['event_payload', 'processed_at'])
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', sessionId)
      .where('event_type', '=', 'command.addressed')
      .where(sql<string>`event_payload ->> 'target_operation_id'`, '=', fixture.runId)
      .execute()
    const runReceipts = pending.filter(
      (row) => (row.event_payload as Record<string, unknown>).target_operation_id === fixture.runId
    )
    const cancelEvents = await db
      .selectFrom('workplanner_event')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', fixture.plannerRunId)
      .where('event_type', '=', 'workplanner.cancel.requested')
      .execute()
    const candidates = await db
      .selectFrom('evidence_research_candidate')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', fixture.runId)
      .where('candidate_key', '=', 'late-after-cancel')
      .execute()
    expect(session.session_version).toBe(initialSession.session_version + 1)
    expect(session.next_recheck_at).toEqual(initialSession.next_recheck_at)
    expect(runReceipts).toHaveLength(1)
    expect(runReceipts[0].processed_at).toBeInstanceOf(Date)
    expect((runReceipts[0].event_payload as Record<string, unknown>).state).toBe('applied')
    expect(cancelEvents).toHaveLength(1)
    expect(candidates).toEqual([])

    await runWithDatabaseTenantContext(context, () =>
      service.cancel({
        tenantId,
        runId: fixture.runId,
        actorId: userId,
        requestKey,
        authorizeCurrentOwner: (ownerId) => ownerId === userId,
      })
    )
    const replayedSession = await db
      .selectFrom('agent_session')
      .select('session_version')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow()
    const replayedEvents = await db
      .selectFrom('workplanner_event')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('run_id', '=', fixture.plannerRunId)
      .where('event_type', '=', 'workplanner.cancel.requested')
      .execute()
    expect(replayedSession.session_version).toBe(initialSession.session_version + 1)
    expect(replayedEvents).toHaveLength(1)
  })

  it('fences a held exhaustive synthesis when sufficient coverage wins under V1', async () => {
    const fixture = await insertWorkPlannerV2ChatRun()
    const context = { tenantId, userId, isPlatformAdmin: false }
    const service = new EvidenceResearchRunService(tenantDb as any)
    const planner = new WorkPlannerService(tenantDb as any, [])
    const downstreamTypes = ['dossier_reduction', 'answer_synthesis', 'final_pack', 'chat_delivery']
    const queueRequest = vi
      .spyOn(WorkPlannerQueueOutboxService.prototype, 'request')
      .mockResolvedValue({
        intent_id: 'integration-test',
        continuation_sequence: 1,
        delivered: true,
      })

    try {
      const runtimeIdentity = await runWithDatabaseTenantContext(context, async () => {
        const result = await sql<{
          current_user: string
          tenant_id: string | null
        }>`SELECT current_user, current_setting('app.tenant_id', true) AS tenant_id`.execute(
          tenantDb
        )
        return result.rows[0]
      })
      expect(runtimeIdentity).toEqual({ current_user: 'sara_app', tenant_id: tenantId })

      await db
        .updateTable('evidence_research_run')
        .set({
          mode: 'exhaustive',
          coverage_goal: 'exhaustive',
          input_json: { _creation_fingerprint: 'immutable-integration-fixture' },
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.runId)
        .execute()

      const synthesisBefore = await db
        .selectFrom('workplanner_node')
        .select(['id', 'lease_generation'])
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', fixture.plannerRunId)
        .where('node_key', '=', 'answer_synthesis')
        .executeTakeFirstOrThrow()
      await db
        .updateTable('workplanner_node')
        .set({
          status: 'dispatched',
          lease_owner: 'held-exhaustive-synthesis',
          lease_until: new Date(Date.now() + 120_000),
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', synthesisBefore.id)
        .execute()

      const sourceNodesBefore = await db
        .selectFrom('workplanner_node')
        .select([
          'id',
          'node_type',
          'input_json',
          'output_json',
          'checkpoint_json',
          'lease_generation',
        ])
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', fixture.plannerRunId)
        .where('node_type', 'not in', downstreamTypes)
        .orderBy('id')
        .execute()
      const originalPlan = await db
        .selectFrom('workplanner_run')
        .select('plan_json')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.plannerRunId)
        .executeTakeFirstOrThrow()

      await runWithDatabaseTenantContext(context, () =>
        service.changeCoverageGoal({
          tenantId,
          runId: fixture.runId,
          coverageGoal: 'sufficient',
        })
      )

      const narrowedSynthesis = await db
        .selectFrom('workplanner_node')
        .select(['id', 'status', 'lease_owner', 'lease_until', 'lease_generation', 'output_json'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', synthesisBefore.id)
        .executeTakeFirstOrThrow()
      expect(narrowedSynthesis).toMatchObject({
        status: 'queued',
        lease_owner: null,
        lease_until: null,
        output_json: null,
      })
      expect(Number(narrowedSynthesis.lease_generation)).toBe(
        Number(synthesisBefore.lease_generation) + 1
      )

      await expect(
        runWithDatabaseTenantContext(context, () =>
          planner.completeDispatchedNode({
            tenantId,
            runId: fixture.plannerRunId,
            nodeId: synthesisBefore.id,
            leaseOwner: 'held-exhaustive-synthesis',
            leaseGeneration: synthesisBefore.lease_generation,
            output: { result: 'stale exhaustive answer' },
          })
        )
      ).rejects.toMatchObject({ code: 'NODE_LEASE_LOST' })

      const foreignTenant = randomUUID()
      await expect(
        runWithDatabaseTenantContext(
          { tenantId: foreignTenant, userId, isPlatformAdmin: false },
          () =>
            service.changeCoverageGoal({
              tenantId,
              runId: fixture.runId,
              coverageGoal: 'exhaustive',
            })
        )
      ).resolves.toBeNull()

      const stillNarrowed = await db
        .selectFrom('workplanner_node')
        .select(['status', 'lease_generation', 'output_json'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', synthesisBefore.id)
        .executeTakeFirstOrThrow()
      expect(stillNarrowed).toMatchObject({
        status: 'queued',
        lease_generation: narrowedSynthesis.lease_generation,
        output_json: null,
      })

      await db
        .updateTable('workplanner_node')
        .set({
          status: 'dispatched',
          lease_owner: 'current-sufficient-synthesis',
          lease_until: new Date(Date.now() + 120_000),
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', synthesisBefore.id)
        .execute()
      const currentSynthesis = await db
        .selectFrom('workplanner_node')
        .select('lease_generation')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', synthesisBefore.id)
        .executeTakeFirstOrThrow()
      await runWithDatabaseTenantContext(context, () =>
        planner.completeDispatchedNode({
          tenantId,
          runId: fixture.plannerRunId,
          nodeId: synthesisBefore.id,
          leaseOwner: 'current-sufficient-synthesis',
          leaseGeneration: currentSynthesis.lease_generation,
          output: { result: 'current sufficient answer' },
        })
      )

      const acceptedSynthesis = await db
        .selectFrom('workplanner_node')
        .select(['status', 'output_json'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', synthesisBefore.id)
        .executeTakeFirstOrThrow()
      expect(acceptedSynthesis).toMatchObject({
        status: 'completed',
        output_json: { result: 'current sufficient answer' },
      })
      const sourceNodesAfter = await db
        .selectFrom('workplanner_node')
        .select([
          'id',
          'node_type',
          'input_json',
          'output_json',
          'checkpoint_json',
          'lease_generation',
        ])
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', fixture.plannerRunId)
        .where('node_type', 'not in', downstreamTypes)
        .orderBy('id')
        .execute()
      const currentPlan = await db
        .selectFrom('workplanner_run')
        .select('plan_json')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.plannerRunId)
        .executeTakeFirstOrThrow()
      expect(sourceNodesAfter).toEqual(sourceNodesBefore)
      expect(currentPlan.plan_json).toEqual(originalPlan.plan_json)
      expect(queueRequest).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId,
          runId: fixture.plannerRunId,
          intentKey: 'coverage-sufficient',
          trigger: 'recover',
        })
      )
    } finally {
      queueRequest.mockRestore()
    }
  })

  it('denies coverage when the locked current owner changed after route preflight under sara_app', async () => {
    const fixture = await insertWorkPlannerV2ChatRun()
    const context = { tenantId, userId, isPlatformAdmin: false }
    const service = new EvidenceResearchRunService(tenantDb as any)
    const authorizeCurrentOwner = vi.fn((ownerId: string | null) => ownerId === userId)
    const queueRequest = vi.spyOn(WorkPlannerQueueOutboxService.prototype, 'request')

    try {
      const runtimeIdentity = await runWithDatabaseTenantContext(context, async () => {
        const result = await sql<{
          current_user: string
          tenant_id: string | null
        }>`SELECT current_user, current_setting('app.tenant_id', true) AS tenant_id`.execute(
          tenantDb
        )
        return result.rows[0]
      })
      expect(runtimeIdentity).toEqual({ current_user: 'sara_app', tenant_id: tenantId })

      const preflight = await db
        .selectFrom('evidence_research_run')
        .select(['user_id', 'coverage_goal', 'mode', 'input_json'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.runId)
        .executeTakeFirstOrThrow()
      expect(preflight.user_id).toBe(userId)

      await db
        .updateTable('evidence_research_run')
        .set({
          user_id: null,
          mode: 'exhaustive',
          coverage_goal: 'exhaustive',
          input_json: { _creation_fingerprint: 'immutable-owner-revalidation-fixture' },
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.runId)
        .execute()

      const plannerBefore = await db
        .selectFrom('workplanner_run')
        .select(['status', 'budget_profile', 'operation_deadline_at', 'coverage_json'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.plannerRunId)
        .executeTakeFirstOrThrow()
      const downstreamBefore = await db
        .selectFrom('workplanner_node')
        .select(['id', 'status', 'lease_generation', 'output_json'])
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', fixture.plannerRunId)
        .where('node_type', 'in', [
          'dossier_reduction',
          'answer_synthesis',
          'final_pack',
          'chat_delivery',
        ])
        .orderBy('id')
        .execute()

      await expect(
        runWithDatabaseTenantContext(context, () =>
          service.changeCoverageGoal({
            tenantId,
            runId: fixture.runId,
            coverageGoal: 'sufficient',
            authorizeCurrentOwner,
          })
        )
      ).rejects.toThrow('EVIDENCE_RESEARCH_COVERAGE_ACCESS_REVOKED')
      expect(authorizeCurrentOwner).toHaveBeenCalledWith(null)

      const projectionAfter = await db
        .selectFrom('evidence_research_run')
        .select(['user_id', 'coverage_goal', 'mode', 'input_json'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.runId)
        .executeTakeFirstOrThrow()
      const plannerAfter = await db
        .selectFrom('workplanner_run')
        .select(['status', 'budget_profile', 'operation_deadline_at', 'coverage_json'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.plannerRunId)
        .executeTakeFirstOrThrow()
      const downstreamAfter = await db
        .selectFrom('workplanner_node')
        .select(['id', 'status', 'lease_generation', 'output_json'])
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', fixture.plannerRunId)
        .where('node_type', 'in', [
          'dossier_reduction',
          'answer_synthesis',
          'final_pack',
          'chat_delivery',
        ])
        .orderBy('id')
        .execute()
      expect(projectionAfter).toMatchObject({
        user_id: null,
        coverage_goal: 'exhaustive',
        mode: 'exhaustive',
        input_json: { _creation_fingerprint: 'immutable-owner-revalidation-fixture' },
      })
      expect(plannerAfter).toEqual(plannerBefore)
      expect(downstreamAfter).toEqual(downstreamBefore)
      expect(queueRequest).not.toHaveBeenCalled()
    } finally {
      queueRequest.mockRestore()
    }
  })

  it('rejects stale chat bindings and revoked owners without mutation, while hiding foreign tenants', async () => {
    const fixture = await insertWorkPlannerV2ChatRun()
    const service = new EvidenceResearchRunService(tenantDb as any)
    const context = { tenantId, userId, isPlatformAdmin: false }
    const beforeSession = await db
      .selectFrom('agent_session')
      .select('session_version')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow()
    await db
      .updateTable('evidence_research_run')
      .set({ source_message_id: mismatchedSourceMessageId })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.runId)
      .execute()

    await expect(
      runWithDatabaseTenantContext(context, () =>
        service.cancel({
          tenantId,
          runId: fixture.runId,
          actorId: userId,
          requestKey: `evidence-research-cancel:${fixture.runId}:stale-binding`,
          authorizeCurrentOwner: () => true,
        })
      )
    ).rejects.toThrow('EVIDENCE_RESEARCH_CANCEL_BINDING_MISMATCH')

    await db
      .updateTable('evidence_research_run')
      .set({ source_message_id: sourceMessageId })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.runId)
      .execute()
    await expect(
      runWithDatabaseTenantContext(context, () =>
        service.cancel({
          tenantId,
          runId: fixture.runId,
          actorId: userId,
          requestKey: `evidence-research-cancel:${fixture.runId}:revoked-owner`,
          authorizeCurrentOwner: () => false,
        })
      )
    ).rejects.toThrow('EVIDENCE_RESEARCH_CANCEL_ACCESS_REVOKED')

    const foreignTenantId = randomUUID()
    const hidden = await runWithDatabaseTenantContext(
      { tenantId: foreignTenantId, userId, isPlatformAdmin: false },
      () =>
        service.cancel({
          tenantId: foreignTenantId,
          runId: fixture.runId,
          actorId: userId,
          requestKey: `evidence-research-cancel:${fixture.runId}:foreign-tenant`,
          authorizeCurrentOwner: () => true,
        })
    )
    const hiddenByRls = await runWithDatabaseTenantContext(
      { tenantId: foreignTenantId, userId, isPlatformAdmin: false },
      () =>
        service.cancel({
          tenantId,
          runId: fixture.runId,
          actorId: userId,
          requestKey: `evidence-research-cancel:${fixture.runId}:foreign-rls-context`,
          authorizeCurrentOwner: () => true,
        })
    )
    const session = await db
      .selectFrom('agent_session')
      .select('session_version')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow()
    const broker = await db
      .selectFrom('tool_broker_run')
      .select('status')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.brokerRunId)
      .executeTakeFirstOrThrow()
    const planner = await db
      .selectFrom('workplanner_run')
      .select('status')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.plannerRunId)
      .executeTakeFirstOrThrow()
    const receipts = await db
      .selectFrom('agent_session_pending_event')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', sessionId)
      .where('event_type', '=', 'command.addressed')
      .where(sql<string>`event_payload ->> 'target_operation_id'`, '=', fixture.runId)
      .execute()
    expect(hidden).toBeUndefined()
    expect(hiddenByRls).toBeUndefined()
    expect(session.session_version).toBe(beforeSession.session_version)
    expect(broker.status).toBe('executing')
    expect(planner.status).toBe('running')
    expect(receipts).toEqual([])
  })

  it('rolls back owner fences and the applied receipt when the session version CAS fails', async () => {
    const fixture = await insertWorkPlannerV2ChatRun()
    const plannerOwner = new WorkPlannerService(tenantDb as any, [])
    const brokerOwner = new ToolBrokerRunService(tenantDb as any)
    const requestKey = `evidence-research-cancel:${fixture.runId}:forced-cas-failure`
    const beforeSession = await db
      .selectFrom('agent_session')
      .select('session_version')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow()

    await expect(
      runWithDatabaseTenantContext({ tenantId, userId, isPlatformAdmin: false }, () =>
        tenantDb.transaction().execute(async (trx) => {
          const fence = await plannerOwner.lockCancellationFenceInTransaction(
            trx,
            tenantId,
            fixture.plannerRunId
          )
          const broker = await brokerOwner.lockCancellationInTransaction(
            trx,
            tenantId,
            fixture.brokerRunId
          )
          if (!broker) throw new Error('Expected broker fixture.')
          return applyAddressedCommandInTransaction({
            trx,
            tenantId,
            targetOperationId: fixture.runId,
            sessionId,
            actorId: userId,
            requestKey,
            payload: { kind: 'cancel', reason: 'Evidence Research cancellation requested.' },
            authorize: async () => true,
            apply: async () => {
              await plannerOwner.markCancellationRequestedInTransaction(trx, fence)
              await brokerOwner.requestCancellationInTransaction(trx, broker)
              const session = await trx
                .selectFrom('agent_session')
                .select('session_version')
                .where('tenant_id', '=', tenantId)
                .where('id', '=', sessionId)
                .executeTakeFirstOrThrow()
              await trx
                .updateTable('agent_session')
                .set({ session_version: session.session_version + 1 })
                .where('tenant_id', '=', tenantId)
                .where('id', '=', sessionId)
                .execute()
              return true
            },
          })
        })
      )
    ).rejects.toThrow('CONTROL_VERSION_CONFLICT')

    const [session, broker, planner, node, receipts, cancelEvents] = await Promise.all([
      db
        .selectFrom('agent_session')
        .select('session_version')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', sessionId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('tool_broker_run')
        .select('status')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.brokerRunId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('workplanner_run')
        .select('status')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.plannerRunId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('workplanner_node')
        .select('status')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.nodeId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_pending_event')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .where('event_type', '=', 'command.addressed')
        .where(sql<string>`event_payload ->> 'target_operation_id'`, '=', fixture.runId)
        .execute(),
      db
        .selectFrom('workplanner_event')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('run_id', '=', fixture.plannerRunId)
        .where('event_type', '=', 'workplanner.cancel.requested')
        .execute(),
    ])
    expect(session.session_version).toBe(beforeSession.session_version)
    expect(broker.status).toBe('executing')
    expect(planner.status).toBe('running')
    expect(node.status).toBe('running')
    expect(receipts).toEqual([])
    expect(cancelEvents).toEqual([])
  })

  it('ends an unfinished run of the retired research once, reads no mail and says so', async () => {
    const runId = await insertRun('running')
    const service = new EvidenceResearchRunService(db as any)

    expect(await service.processQueuedRun({ tenantId, userId, runId })).toEqual({ status: 'failed', run_id: runId })
    expect(await service.processQueuedRun({ tenantId, userId, runId })).toEqual({ skipped: true, status: 'failed' })
    const run = await service.getRun(tenantId, runId)
    const answers = await db
      .selectFrom('chat_messages')
      .select('content')
      .where('thread_id', '=', threadId)
      .where('role', '=', 'assistant')
      .where('id', '=', run?.final_message_id ?? '')
      .execute()
    expect(answers).toEqual([{ content: expect.stringContaining('retired way of searching') }])
  })
})
