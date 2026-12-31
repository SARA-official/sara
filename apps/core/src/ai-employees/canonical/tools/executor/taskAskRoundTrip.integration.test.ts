import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { Kysely } from 'kysely'
import { sql } from 'kysely'
import type { Database } from '../../../../config/database'
import { coreEngineRuntimeAuthority } from '../../../../coreengine/runtimeAuthority'
import { computeStepInputHash } from '../../runtime/StepRecoveryService'
import {
  acknowledgeSessionWakeCausesForDurableRunOutcome,
  loadDueSessionWakeCausesForRun,
  withSessionWakeCause,
} from '../../runtime/SessionWakeInbox'
import { agentSessionService } from '../../../../services/AgentSessionService'
import {
  cleanupTenant,
  createTestDb,
  ensureTenant,
  id,
} from '../../../../tests/heartbeat/test-fixtures'
import { executeCanonicalAgentTool } from './index'

/**
 * P03 / B9 — the canonical ask round trip.
 *
 * Before this packet the canonical `person_question_ask` handler posted a task comment and
 * the loop set `waiting_for_human`, but no `agent_session_ask` row was written. Because
 * `AgentSessionService.resolveAsksFromTaskComment` matches a human reply on
 * `surface_ref.comment_id`, a canonical-driven task session could never be resumed by a comment
 * reply. This test drives the whole round trip against a real database:
 *
 *   canonical ask tool -> agent_session_ask row -> human comment reply -> resolved ask,
 *   `ask.resolved` pending event, and a session that the canonical re-entry sweep will pick up.
 */

const tenantId = id()
const hatId = id()
const agentId = id()
const runLeaseOwner = 'task-ask-round-trip-test'

async function cleanupRuntimeRows(db: Kysely<Database>) {
  await db.deleteFrom('agent_session_wait').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('agent_session_pending_event').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('agent_session_step').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('action_log').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('agent_session_ask').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('agent_session_event').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('agent_session_context_block').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('agent_session_run').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('agent_session').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('task_comment_mention').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('task_comment').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('task').where('tenant_id', '=', tenantId).execute()
  await db.deleteFrom('agent').where('tenant_id', '=', tenantId).execute()
  await db
    .deleteFrom('hats')
    .where('tenant_id', '=', tenantId)
    .where('is_system', '=', false)
    .execute()
}

/**
 * A real human author for the reply comment: `task_comment_single_author` requires exactly one of
 * `author_user_profile_id` / `author_agent_id`, and `user_profiles` allows one profile per auth
 * user, so the seeded reference profile is reused rather than a new one created.
 */
async function resolveReplyUserProfileId(db: Kysely<Database>): Promise<string> {
  const profile = await sql<{ id: string }>`
    SELECT id FROM public.user_profiles ORDER BY created_at LIMIT 1
  `
    .execute(db)
    .then((result) => result.rows[0])
  if (!profile) {
    throw new Error('The canonical ask round trip requires one existing user profile.')
  }
  return profile.id
}

async function seedTaskSession(
  db: Kysely<Database>,
  params: { taskId: string; sessionId: string; runId: string; dueDate?: Date | null }
) {
  const now = new Date()
  await db
    .insertInto('hats')
    .values({
      id: hatId,
      tenant_id: tenantId,
      name: 'P03 ask round trip',
      description: 'Hat used by the canonical ask round-trip proof.',
      links: {},
      icon: 'test',
      color: '#005f5b',
      sort_order: 1,
      prompt_fragment: null,
      is_default: false,
      is_system: false,
      created_at: now,
      updated_at: now,
    } as any)
    .onConflict((oc) => oc.column('id').doNothing())
    .execute()

  await db
    .insertInto('agent')
    .values({
      id: agentId,
      tenant_id: tenantId,
      hat_id: hatId,
      name: 'p03-ask-canary',
      agent_key: `p03-ask-${agentId}`,
      display_name: 'P03 Ask Canary',
      role: 'communicator',
      capabilities: [],
      active_projects: [],
      status: 'active',
      created_by: 'system',
      created_at: now,
      updated_at: now,
    } as any)
    .onConflict((oc) => oc.column('id').doNothing())
    .execute()

  await db
    .insertInto('task')
    .values({
      id: params.taskId,
      tenant_id: tenantId,
      title: 'Canonical ask round trip',
      description: 'Task used to prove the canonical ask/resume round trip.',
      status: 'in_progress',
      due_date: params.dueDate ?? null,
      priority: 'medium',
      hat_id: hatId,
      assigned_agent_id: agentId,
      agent_loop_version: 'canonical',
      created_at: now,
      updated_at: now,
    } as any)
    .execute()

  await db
    .insertInto('agent_session')
    .values({
      id: params.sessionId,
      tenant_id: tenantId,
      session_type: 'task',
      source_entity_type: 'task',
      source_entity_id: params.taskId,
      agent_id: agentId,
      agent_loop_version: 'canonical',
      status: 'active',
      decision_state: null,
      awaiting_input: false,
      lock_status: 'processing',
      session_version: 1,
      active_run_id: params.runId,
      next_recheck_at: null,
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      compaction_generation: 0,
      consecutive_failures: 0,
      created_at: now,
      updated_at: now,
    } as any)
    .execute()

  await db
    .insertInto('agent_session_run')
    .values({
      id: params.runId,
      session_id: params.sessionId,
      tenant_id: tenantId,
      run_type: 'scheduled_recheck',
      execution_mode: 'live',
      agent_loop_version: 'canonical',
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      executed_action_count: 0,
      lease_owner: runLeaseOwner,
      lease_expires_at: new Date(now.getTime() + 10 * 60_000),
      lease_generation: 1,
      started_at: now,
      created_at: now,
      updated_at: now,
    } as any)
    .execute()
}

async function seedAuthorityStep(
  db: Kysely<Database>,
  params: {
    sessionId: string
    runId: string
    stepId: string
    toolCallId: string
    normalizedInput: Record<string, unknown>
    toolKey?: string
  }
) {
  const now = new Date()
  await db
    .insertInto('agent_session_step')
    .values({
      id: params.stepId,
      session_id: params.sessionId,
      run_id: params.runId,
      tenant_id: tenantId,
      step_index: 1,
      tool_call_id: params.toolCallId,
      tool_key: params.toolKey ?? 'person_question_ask',
      handler_kind: 'runtime_authority',
      input_json: params.normalizedInput,
      normalized_input_json: params.normalizedInput,
      result_json: {},
      result_status: 'pending',
      latency_ms: 0,
      token_usage_input: null,
      token_usage_output: null,
      action_log_id: null,
      error_json: null,
      input_hash: computeStepInputHash(params.normalizedInput),
      status: 'running',
      checkpoint_json: null,
      started_at: now,
      completed_at: null,
      core_engine_idempotency_key: null,
      created_at: now,
    })
    .execute()
}

async function seedPendingSessionWakeCause(
  db: Kysely<Database>,
  params: {
    sessionId: string
    eventType: string
    reason: string
    sourceRunId: string
    availableAt: Date
  }
): Promise<string> {
  const causeId = id()
  await db
    .insertInto('agent_session_pending_event')
    .values({
      id: causeId,
      tenant_id: tenantId,
      session_id: params.sessionId,
      event_type: params.eventType,
      dedupe_key: `task-ask-round-trip:${causeId}`,
      merge_key: params.eventType,
      event_payload: withSessionWakeCause(
        {},
        {
          causeId,
          tenantId,
          sessionId: params.sessionId,
          sourceRunId: params.sourceRunId,
          reason: params.reason,
          availableAt: params.availableAt,
        }
      ),
      created_at: new Date(),
      processed_at: null,
    })
    .execute()
  return causeId
}

describe('canonical task ask round trip (P03/B9)', () => {
  let db: Kysely<Database>

  beforeAll(async () => {
    db = createTestDb()
    await ensureTenant(db, tenantId)
  })

  beforeEach(async () => {
    await cleanupRuntimeRows(db)
    await ensureTenant(db, tenantId)
  })

  afterAll(async () => {
    await cleanupRuntimeRows(db)
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  it('writes an ask row that a human comment reply resolves back into a resumable session', async () => {
    const taskId = id()
    const sessionId = id()
    const runId = id()
    const stepId = id()
    const toolCallId = id()
    await seedTaskSession(db, { taskId, sessionId, runId })

    const seededTask = await db
      .selectFrom('task')
      .select(['updated_at'])
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()

    const payload = {
      task_id: taskId,
      status_message: 'Asking which supplier to use.',
      question: 'Which supplier should I use for the rollout?',
      reasons: ['Two suppliers quote the same price.'],
      recommended_next_step: 'Reply on this task comment with the supplier name.',
      expected_task_updated_at: seededTask.updated_at.toISOString(),
    }
    await seedAuthorityStep(db, { sessionId, runId, stepId, toolCallId, normalizedInput: payload })
    const authorityInput = {
      tenantId,
      agentId,
      toolName: 'person_question_ask' as const,
      payload,
      runtime: {
        sessionId,
        runId,
        stepId,
        toolCallId,
        expectedSessionVersion: 1,
        runLeaseOwner,
        runLeaseGeneration: 1,
      },
    }
    const result = await executeCanonicalAgentTool(authorityInput, db)
    expect(JSON.parse(result)).toMatchObject({ runtime_wait: { deduplicated: false } })

    const askComment = await db
      .selectFrom('task_comment')
      .select(['id', 'body'])
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', taskId)
      .executeTakeFirstOrThrow()
    expect(askComment.body).toContain('Which supplier should I use for the rollout?')

    const asks = await db
      .selectFrom('agent_session_ask')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', sessionId)
      .execute()
    expect(asks).toHaveLength(1)
    const ask = asks[0]
    expect(ask.status).toBe('open')
    expect(ask.surface_type).toBe('task_comment')
    expect(ask.tool_call_id).toBe(toolCallId)
    // Seam S2 matches on exactly this field.
    expect((ask.surface_ref as Record<string, unknown>).comment_id).toBe(askComment.id)
    expect((ask.resume_payload as Record<string, unknown>).originating_comment_id).toBe(
      askComment.id
    )
    const openedWait = await db
      .selectFrom('agent_session_wait')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', sessionId)
      .executeTakeFirstOrThrow()
    expect(openedWait.kind).toBe('human_question')
    expect(openedWait.status).toBe('open')
    expect(openedWait.call_id).toBe(toolCallId)
    expect(openedWait.payload_json).toEqual({ ask_id: ask.id })

    // The identical authority retry replays the durable journal and creates no duplicate Ask.
    const replay = await executeCanonicalAgentTool(authorityInput, db)
    expect(JSON.parse(replay)).toMatchObject({ runtime_wait: { deduplicated: true } })
    const asksAfterSecond = await db
      .selectFrom('agent_session_ask')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', sessionId)
      .execute()
    expect(asksAfterSecond).toHaveLength(1)

    // The human replies to the ask comment.
    const replyCommentId = id()
    const replyBody = 'Use supplier B, they deliver two weeks earlier.'
    const replyUserId = await resolveReplyUserProfileId(db)
    await db
      .insertInto('task_comment')
      .values({
        id: replyCommentId,
        tenant_id: tenantId,
        task_id: taskId,
        parent_comment_id: askComment.id,
        body: replyBody,
        author_user_profile_id: replyUserId,
        author_agent_id: null,
        created_at: new Date(),
        updated_at: new Date(),
        deleted_at: null,
      } as any)
      .execute()

    const resumedSessionIds = await agentSessionService.resolveAsksFromTaskComment({
      tenantId,
      taskId,
      commentId: replyCommentId,
      parentCommentId: askComment.id,
      body: replyBody,
      userId: replyUserId,
    })
    expect(resumedSessionIds).toEqual([sessionId])

    const resolvedAsk = await db
      .selectFrom('agent_session_ask')
      .selectAll()
      .where('id', '=', ask.id)
      .executeTakeFirstOrThrow()
    expect(resolvedAsk.status).toBe('resolved')
    expect(resolvedAsk.resolved_at).not.toBeNull()
    expect((resolvedAsk.resume_payload as Record<string, unknown>).reply_comment_id).toBe(
      replyCommentId
    )
    const resolvedWait = await db
      .selectFrom('agent_session_wait')
      .selectAll()
      .where('request_id', '=', openedWait.request_id)
      .executeTakeFirstOrThrow()
    expect(resolvedWait.status).toBe('resolved')
    expect(resolvedWait.resolved_at).not.toBeNull()
    expect(resolvedWait.resolution_json).toMatchObject({
      outcome: 'human_answered',
      ask_id: ask.id,
      reply_comment_id: replyCommentId,
    })

    // Seam S3: the resume signal itself.
    const pendingEvents = await db
      .selectFrom('agent_session_pending_event')
      .selectAll()
      .where('session_id', '=', sessionId)
      .where('processed_at', 'is', null)
      .execute()
    expect(pendingEvents).toHaveLength(1)
    expect(pendingEvents[0].event_type).toBe('ask.resolved')
    expect((pendingEvents[0].event_payload as Record<string, unknown>).reply_comment_id).toBe(
      replyCommentId
    )

    // The session is handed back to the canonical re-entry sweep, not to a legacy decision loop:
    // this query mirrors `loadDueSessions` in ai-employees/agentTrigger.ts.
    const dueSessions = await db
      .selectFrom('agent_session as session')
      .select(['session.id', 'session.status', 'session.awaiting_input', 'session.lock_status'])
      .where('session.tenant_id', '=', tenantId)
      .where('session.next_recheck_at', 'is not', null)
      .where('session.next_recheck_at', '<=', sql<Date>`NOW()`)
      .where('session.status', 'not in', ['done', 'cancelled', 'failed', 'paused'])
      .where('session.source_entity_type', 'in', ['task', 'chat_thread', 'ai_chore'])
      .where('session.agent_loop_version', 'in', ['canonical'])
      .execute()
    expect(dueSessions.map((row) => row.id)).toEqual([sessionId])
    expect(dueSessions[0].status).toBe('active')
    expect(dueSessions[0].awaiting_input).toBe(false)
    expect(dueSessions[0].lock_status).toBe('idle')
  })

  it.each(['input_hash', 'tool_call_id'] as const)(
    'denies an ask with a mismatched step %s fence',
    async (mismatch) => {
      const taskId = id()
      const sessionId = id()
      const runId = id()
      const stepId = id()
      const toolCallId = id()
      await seedTaskSession(db, { taskId, sessionId, runId })
      const task = await db
        .selectFrom('task')
        .select(['updated_at'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', taskId)
        .executeTakeFirstOrThrow()
      const payload = {
        task_id: taskId,
        status_message: 'Asking for the missing detail.',
        question: 'Which option should I use?',
        expected_task_updated_at: task.updated_at.toISOString(),
      }
      await seedAuthorityStep(db, { sessionId, runId, stepId, toolCallId, normalizedInput: payload })

      if (mismatch === 'input_hash') {
        await db
          .updateTable('agent_session_step')
          .set({ input_hash: 'a'.repeat(64) })
          .where('tenant_id', '=', tenantId)
          .where('id', '=', stepId)
          .execute()
      }

      const result = await executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          toolName: 'person_question_ask',
          payload,
          runtime: {
            sessionId,
            runId,
            stepId,
            toolCallId: mismatch === 'tool_call_id' ? id() : toolCallId,
            expectedSessionVersion: 1,
            runLeaseOwner,
            runLeaseGeneration: 1,
          },
        },
        db
      )

      expect(result).toContain('RUNTIME_WAIT_STEP_FENCE_MISMATCH')
      await expect(
        db.selectFrom('agent_session_ask').select('id').where('session_id', '=', sessionId).execute()
      ).resolves.toHaveLength(0)
      await expect(
        db.selectFrom('action_log').select('id').where('tenant_id', '=', tenantId).execute()
      ).resolves.toHaveLength(0)
    }
  )

  it('refuses to ask a human when no agent session runtime is bound', async () => {
    const taskId = id()
    const sessionId = id()
    const runId = id()
    await seedTaskSession(db, { taskId, sessionId, runId })
    const seededTask = await db
      .selectFrom('task')
      .select(['updated_at'])
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()

    const result = await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'person_question_ask',
        payload: {
          task_id: taskId,
          question: 'Anything?',
          expected_task_updated_at: seededTask.updated_at.toISOString(),
        },
      },
      db
    )

    expect(result).toContain('EXECUTION_ERROR')
    expect(result).toContain('requires exact session, run, step, tool-call, and session-version')

    const asks = await db
      .selectFrom('agent_session_ask')
      .select(['id'])
      .where('tenant_id', '=', tenantId)
      .execute()
    expect(asks).toHaveLength(0)
  })

  it('rolls the ask update back when the wait OCC fence rejects the reply', async () => {
    const taskId = id()
    const sessionId = id()
    const runId = id()
    const stepId = id()
    const toolCallId = id()
    await seedTaskSession(db, { taskId, sessionId, runId })
    const seededTask = await db
      .selectFrom('task')
      .select('updated_at')
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()

    const payload = {
      task_id: taskId,
      question: 'Which option should I use?',
      expected_task_updated_at: seededTask.updated_at.toISOString(),
    }
    await seedAuthorityStep(db, { sessionId, runId, stepId, toolCallId, normalizedInput: payload })
    await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'person_question_ask',
        payload,
        runtime: {
          sessionId,
          runId,
          stepId,
          toolCallId,
          expectedSessionVersion: 1,
          runLeaseOwner,
          runLeaseGeneration: 1,
        },
      },
      db
    )
    const ask = await db
      .selectFrom('agent_session_ask')
      .selectAll()
      .where('session_id', '=', sessionId)
      .executeTakeFirstOrThrow()
    const wait = await db
      .selectFrom('agent_session_wait')
      .selectAll()
      .where('session_id', '=', sessionId)
      .executeTakeFirstOrThrow()

    // Simulate another run claiming the session before this human reply arrived.
    await db
      .updateTable('agent_session')
      .set((eb) => ({ session_version: eb('session_version', '+', 1) }))
      .where('id', '=', sessionId)
      .execute()

    await expect(
      agentSessionService.resolveAsksFromTaskComment({
        tenantId,
        taskId,
        commentId: id(),
        parentCommentId: (ask.surface_ref as Record<string, unknown>).comment_id as string,
        body: 'Use option B.',
        userId: await resolveReplyUserProfileId(db),
      })
    ).rejects.toThrow('stale_session_version')

    const [askAfter, waitAfter] = await Promise.all([
      db
        .selectFrom('agent_session_ask')
        .select(['status', 'resolved_at'])
        .where('id', '=', ask.id)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_wait')
        .select(['status', 'resolved_at'])
        .where('request_id', '=', wait.request_id)
        .executeTakeFirstOrThrow(),
    ])
    expect(askAfter).toMatchObject({ status: 'open', resolved_at: null })
    expect(waitAfter).toMatchObject({ status: 'open', resolved_at: null })
  })

  it('quietly parks until the exact due wake and resumes from that single cause', async () => {
    const taskId = id()
    const sessionId = id()
    const runId = id()
    const stepId = id()
    const toolCallId = id()
    const dueAt = new Date(Date.now() + 60 * 60_000)
    await seedTaskSession(db, { taskId, sessionId, runId, dueDate: dueAt })
    const pastTimerAt = new Date(Date.now() - 60_000)
    const pastTimerId = await seedPendingSessionWakeCause(db, {
      sessionId,
      eventType: 'session.timer_wake',
      reason: 'timer.recheck',
      sourceRunId: id(),
      availableAt: pastTimerAt,
    })
    const earlierFutureTimerAt = new Date(Date.now() + 10 * 60_000)
    const earlierFutureTimerId = await seedPendingSessionWakeCause(db, {
      sessionId,
      eventType: 'session.timer_wake',
      reason: 'timer.recheck',
      sourceRunId: id(),
      availableAt: earlierFutureTimerAt,
    })
    await db
      .updateTable('agent_session')
      .set({ next_recheck_at: earlierFutureTimerAt })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sessionId)
      .execute()
    const currentlyDueCauses = await loadDueSessionWakeCausesForRun({
      db,
      tenantId,
      sessionId,
      runId,
      runLeaseOwner,
      runLeaseGeneration: 1,
    })
    expect(currentlyDueCauses.outcome).toBe('ready')
    expect(currentlyDueCauses.causes.map((cause) => cause.causeId)).toEqual([pastTimerId])
    const taskBefore = await db
      .selectFrom('task')
      .select(['updated_at'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()
    const payload = {
      task_id: taskId,
      wait_until: 'task_due_date',
      expected_task_updated_at: taskBefore.updated_at.toISOString(),
    }
    await seedAuthorityStep(db, {
      sessionId,
      runId,
      stepId,
      toolCallId,
      normalizedInput: payload,
      toolKey: 'task_wait',
    })
    const result = JSON.parse(
      await executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          toolName: 'task_wait',
          payload,
          runtime: {
            sessionId,
            runId,
            stepId,
            toolCallId,
            expectedSessionVersion: 1,
            runLeaseOwner,
            runLeaseGeneration: 1,
          },
        },
        db
      )
    )
    await acknowledgeSessionWakeCausesForDurableRunOutcome({
      db,
      tenantId,
      sessionId,
      runId,
      applications: currentlyDueCauses.causes.map((cause) => ({
        causeId: cause.causeId,
        iteration: 1,
      })),
    })
    expect(result.runtime_wait).toMatchObject({
      deduplicated: false,
      commentId: null,
      waitId: null,
      resumesAt: dueAt.toISOString(),
      stepSettled: true,
    })
    expect(result.runtime_wait.wakeCauseId).toEqual(expect.any(String))

    const [taskAfter, comments, waits, pending, session] = await Promise.all([
      db
        .selectFrom('task')
        .select(['updated_at'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', taskId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('task_comment')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('task_id', '=', taskId)
        .execute(),
      db
        .selectFrom('agent_session_wait')
        .select('request_id')
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .execute(),
      db
        .selectFrom('agent_session_pending_event')
        .select(['id', 'event_type', 'event_payload'])
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .where('processed_at', 'is', null)
        .execute(),
      db
        .selectFrom('agent_session')
        .select(['status', 'next_recheck_at'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', sessionId)
        .executeTakeFirstOrThrow(),
    ])
    expect(taskAfter.updated_at).toEqual(taskBefore.updated_at)
    expect(comments).toHaveLength(0)
    expect(waits).toHaveLength(0)
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({
      id: result.runtime_wait.wakeCauseId,
      event_type: 'session.task_due_wake',
    })
    expect((pending[0].event_payload as Record<string, unknown>).due_date).toBe(dueAt.toISOString())
    expect(session).toMatchObject({ status: 'yielding', next_recheck_at: dueAt })
    expect(pending.map((cause) => cause.event_type)).toEqual(['session.task_due_wake'])
    const timerRows = await db
      .selectFrom('agent_session_pending_event')
      .select(['id', 'processed_at', 'event_payload'])
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', sessionId)
      .where('id', 'in', [pastTimerId, earlierFutureTimerId])
      .execute()
    const timersById = new Map(timerRows.map((cause) => [cause.id, cause]))
    expect(timersById.get(pastTimerId)?.processed_at).toBeInstanceOf(Date)
    expect(timersById.get(earlierFutureTimerId)?.processed_at).toBeInstanceOf(Date)
    expect(
      (timersById.get(earlierFutureTimerId)?.event_payload as Record<string, any>)
        .session_wake_cause_supersession
    ).toMatchObject({ run_id: runId, reason: 'task_due_date_wait' })

    const resumedRunId = id()
    const resumedAt = new Date(dueAt.getTime() + 1)
    await db
      .insertInto('agent_session_run')
      .values({
        id: resumedRunId,
        session_id: sessionId,
        tenant_id: tenantId,
        run_type: 'scheduled_recheck',
        execution_mode: 'live',
        agent_loop_version: 'canonical',
        cumulative_prompt_tokens: 0,
        cumulative_completion_tokens: 0,
        executed_action_count: 0,
        lease_owner: runLeaseOwner,
        lease_expires_at: new Date(resumedAt.getTime() + 10 * 60_000),
        lease_generation: 1,
        started_at: resumedAt,
        created_at: resumedAt,
        updated_at: resumedAt,
      } as any)
      .execute()
    await db
      .updateTable('agent_session')
      .set({
        status: 'active',
        lock_status: 'processing',
        active_run_id: resumedRunId,
        session_version: 2,
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sessionId)
      .execute()
    const wakeCauses = await loadDueSessionWakeCausesForRun({
      db,
      tenantId,
      sessionId,
      runId: resumedRunId,
      runLeaseOwner,
      runLeaseGeneration: 1,
      now: () => resumedAt,
    })
    expect(wakeCauses.outcome).toBe('ready')
    expect(wakeCauses.causes).toHaveLength(1)
    expect(wakeCauses.causes[0]).toMatchObject({
      causeId: result.runtime_wait.wakeCauseId,
      eventType: 'session.task_due_wake',
      availableAt: dueAt,
    })
  })

  it('keeps an earlier child-result wake ahead of the due date when retiring an old timer', async () => {
    const taskId = id()
    const sessionId = id()
    const runId = id()
    const stepId = id()
    const toolCallId = id()
    const dueAt = new Date(Date.now() + 60 * 60_000)
    await seedTaskSession(db, { taskId, sessionId, runId, dueDate: dueAt })
    const task = await db
      .selectFrom('task')
      .select(['updated_at'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()
    const childWakeAt = new Date(Date.now() - 1_000)
    const childWakeId = await seedPendingSessionWakeCause(db, {
      sessionId,
      eventType: 'employee_delegation.task_result.final',
      reason: 'employee_delegation.task_result.final',
      sourceRunId: id(),
      availableAt: childWakeAt,
    })
    const oldTimerAt = new Date(Date.now() + 10 * 60_000)
    const oldTimerId = await seedPendingSessionWakeCause(db, {
      sessionId,
      eventType: 'session.timer_wake',
      reason: 'timer.recheck',
      sourceRunId: id(),
      availableAt: oldTimerAt,
    })
    await db
      .updateTable('agent_session')
      .set({ next_recheck_at: oldTimerAt })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', sessionId)
      .execute()
    const payload = {
      task_id: taskId,
      wait_until: 'task_due_date',
      expected_task_updated_at: task.updated_at.toISOString(),
    }
    await seedAuthorityStep(db, {
      sessionId,
      runId,
      stepId,
      toolCallId,
      normalizedInput: payload,
      toolKey: 'task_wait',
    })

    await executeCanonicalAgentTool(
      {
        tenantId,
        agentId,
        toolName: 'task_wait',
        payload,
        runtime: {
          sessionId,
          runId,
          stepId,
          toolCallId,
          expectedSessionVersion: 1,
          runLeaseOwner,
          runLeaseGeneration: 1,
        },
      },
      db
    )

    const [session, childWake, oldTimer, dueWake] = await Promise.all([
      db
        .selectFrom('agent_session')
        .select('next_recheck_at')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', sessionId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_pending_event')
        .select('processed_at')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', childWakeId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_pending_event')
        .select(['processed_at', 'event_payload'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', oldTimerId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_pending_event')
        .select(['id', 'event_type', 'event_payload'])
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .where('event_type', '=', 'session.task_due_wake')
        .where('processed_at', 'is', null)
        .executeTakeFirstOrThrow(),
    ])
    expect(session.next_recheck_at).toEqual(childWakeAt)
    expect(childWake.processed_at).toBeNull()
    expect(oldTimer.processed_at).toBeInstanceOf(Date)
    expect(
      (oldTimer.event_payload as Record<string, any>).session_wake_cause_supersession
    ).toMatchObject({ run_id: runId, reason: 'task_due_date_wait' })
    expect(dueWake.event_type).toBe('session.task_due_wake')
  })

  it('rejects a due-only authority call if the Task due timestamp changed', async () => {
    const taskId = id()
    const sessionId = id()
    const runId = id()
    const stepId = id()
    const toolCallId = id()
    const originalDueAt = new Date(Date.now() + 60 * 60_000)
    await seedTaskSession(db, { taskId, sessionId, runId, dueDate: originalDueAt })
    await db
      .updateTable('task')
      .set({ due_date: new Date(originalDueAt.getTime() + 60 * 60_000) })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .execute()
    const task = await db
      .selectFrom('task')
      .select(['updated_at'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()
    const normalizedInput = {
      task_id: taskId,
      wait_until: 'task_due_date',
      expected_task_updated_at: task.updated_at.toISOString(),
    }
    await seedAuthorityStep(db, {
      sessionId,
      runId,
      stepId,
      toolCallId,
      normalizedInput,
      toolKey: 'task_wait',
    })
    const { buildTaskDueWakeCauseId } = await import('../../../agentTrigger')
    await expect(
      coreEngineRuntimeAuthority.execute(db, {
        type: 'runtime.wait.authorize',
        command: {
          tenantId,
          agentId,
          taskId,
          expectedTaskUpdatedAt: task.updated_at.toISOString(),
          sessionId,
          expectedSessionVersion: 1,
          runId,
          runLeaseOwner,
          runLeaseGeneration: 1,
          stepId,
          toolCallId,
          normalizedInput,
          intent: {
            kind: 'task_due_date',
            dueAt: originalDueAt.toISOString(),
            dueWakeCauseId: buildTaskDueWakeCauseId({
              tenantId,
              taskId,
              sessionId,
              dueAt: originalDueAt,
            }),
          },
        },
      })
    ).rejects.toThrow('RUNTIME_WAIT_TASK_DUE_DATE_CHANGED')
    const comments = await db
      .selectFrom('task_comment')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .execute()
    expect(comments).toHaveLength(0)
  })

  it('keeps ordinary dependency waits on the existing comment and WaitRequest path', async () => {
    const taskId = id()
    const sessionId = id()
    const runId = id()
    const stepId = id()
    const toolCallId = id()
    await seedTaskSession(db, { taskId, sessionId, runId })
    const oldUpdatedAt = new Date(Date.now() - 60_000)
    await db
      .updateTable('task')
      .set({ updated_at: oldUpdatedAt })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .execute()
    const taskBefore = await db
      .selectFrom('task')
      .select(['updated_at'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()
    const payload = {
      task_id: taskId,
      dependency_task_id: id(),
      reason: 'Waiting for the upstream task.',
      expected_task_updated_at: taskBefore.updated_at.toISOString(),
    }
    await seedAuthorityStep(db, {
      sessionId,
      runId,
      stepId,
      toolCallId,
      normalizedInput: payload,
      toolKey: 'task_wait',
    })
    const result = JSON.parse(
      await executeCanonicalAgentTool(
        {
          tenantId,
          agentId,
          toolName: 'task_wait',
          payload,
          runtime: {
            sessionId,
            runId,
            stepId,
            toolCallId,
            expectedSessionVersion: 1,
            runLeaseOwner,
            runLeaseGeneration: 1,
          },
        },
        db
      )
    )
    expect(result.runtime_wait).toMatchObject({
      deduplicated: false,
      waitId: expect.any(String),
    })
    const [taskAfter, comment, wait] = await Promise.all([
      db
        .selectFrom('task')
        .select(['updated_at'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', taskId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('task_comment')
        .select('body')
        .where('tenant_id', '=', tenantId)
        .where('task_id', '=', taskId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_wait')
        .select(['request_id', 'kind', 'status'])
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .executeTakeFirstOrThrow(),
    ])
    expect(taskAfter.updated_at.getTime()).toBeGreaterThan(taskBefore.updated_at.getTime())
    expect(comment.body).toContain('Waiting for the upstream task.')
    expect(wait).toMatchObject({
      request_id: result.runtime_wait.waitId,
      kind: 'dependency',
      status: 'open',
    })
  })
})
