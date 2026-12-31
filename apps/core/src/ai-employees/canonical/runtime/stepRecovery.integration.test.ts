import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import type { Database } from '../../../config/database'
import {
  cleanupTenant,
  createTestDb,
  ensureTenant,
  id,
  requireDraftMigrationTestDatabaseUrl,
} from '../../../tests/heartbeat/test-fixtures'
import { loadCanonicalAgentContext } from '../sources/task/context'
import { renderCanonicalAgentPrompt } from '../sources/task/prompt'
import { agentSessionService } from '../../../services/AgentSessionService'
import {
  coreEngineRuntimeAuthority,
  type ModelSelectedRuntimeWaitCommand,
} from '../../../coreengine/runtimeAuthority'
import {
  appendStepRecord,
  beginStepRecord,
  hasExactAuthoritySettledStep,
  recoverInterruptedAgentRunSteps,
  settleStepRecord,
} from './stepRecovery'
import { RunLeaseLostError, RunLeaseService } from './RunLeaseService'
import { withSessionWakeCause } from './SessionWakeInbox'
import { executeCanonicalAgentTool } from '../tools/executor'

/**
 * P06 — the durable step contract against a real database.
 *
 * Covers the two halves that cannot be proven in a unit test:
 *
 *   1. Write-ahead ordering. A step must be on disk, as `running`, BEFORE its tool runs. The proof
 *      is by injected fault: the row is written, the "tool" then throws, and the row is inspected
 *      exactly as a crashed process would have left it.
 *   2. The C1 recovery decision table end to end, with the reconcilers reading real `task` and
 *      `task_comment` rows rather than a fake.
 *
 * The durability columns, the wait relation and the event envelope are part of the immutable
 * Schema V1 package this suite runs against, so no draft is applied here.
 */

const tenantId = id()
const hatId = id()
const agentId = id()
const foregroundLeaseOwner = 'p06-foreground-worker'
const foregroundLeaseGeneration = 1

async function cleanupRuntimeRows(db: Kysely<Database>): Promise<void> {
  // This trusted fixture seam is available only on the guarded disposable database. Delete the
  // P08/P07 children first, then suppress their zero-row SET NULL FK actions while removing the
  // P06 parents; production RLS and grants remain untouched.
  requireDraftMigrationTestDatabaseUrl()
  await db.transaction().execute(async (trx) => {
    await trx.deleteFrom('activity_events').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent_session_event').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent_session_wait').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent_session_pending_event').where('tenant_id', '=', tenantId).execute()
    await sql`SET LOCAL session_replication_role = replica`.execute(trx)
    await trx.deleteFrom('action_log').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent_session_step').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent_session_ask').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent_session_run').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent_session').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('task_comment_mention').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('task_comment').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('task').where('tenant_id', '=', tenantId).execute()
    await trx.deleteFrom('agent').where('tenant_id', '=', tenantId).execute()
    await trx
      .deleteFrom('hats')
      .where('tenant_id', '=', tenantId)
      .where('is_system', '=', false)
      .execute()
  })
}

async function seed(
  db: Kysely<Database>,
  params: { taskId: string; sessionId: string; runId: string; taskStatus?: string }
): Promise<void> {
  const now = new Date()
  await db
    .insertInto('hats')
    .values({
      id: hatId,
      tenant_id: tenantId,
      name: 'P06 durable step contract',
      description: 'Hat used by the durable step contract proof.',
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
      name: 'p06-step-canary',
      agent_key: `p06-step-${agentId}`,
      display_name: 'P06 Step Canary',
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
      id: params.taskId,
      tenant_id: tenantId,
      title: 'Durable step contract',
      description: 'Task used to prove crash recovery.',
      status: params.taskStatus ?? 'in_progress',
      priority: 'medium',
      hat_id: hatId,
      assigned_agent_id: agentId,
      agent_loop_version: 'canonical',
      created_at: now,
      updated_at: now,
    } as never)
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
      lock_status: 'processing',
      session_version: 1,
      active_run_id: params.runId,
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
      id: params.runId,
      session_id: params.sessionId,
      tenant_id: tenantId,
      run_type: 'scheduled_recheck',
      execution_mode: 'live',
      agent_loop_version: 'canonical',
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      executed_action_count: 0,
      lease_owner: foregroundLeaseOwner,
      lease_expires_at: new Date(now.getTime() + 5 * 60_000),
      lease_generation: foregroundLeaseGeneration,
      started_at: now,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()
}

function identity(
  db: Kysely<Database>,
  params: {
    sessionId: string
    runId: string
    toolKey: string
    toolCallId: string
    payload: Record<string, unknown>
    stepIndex?: number
  }
) {
  return {
    db,
    sessionId: params.sessionId,
    tenantId,
    runId: params.runId,
    runLeaseOwner: foregroundLeaseOwner,
    runLeaseGeneration: foregroundLeaseGeneration,
    stepIndex: params.stepIndex ?? 1,
    toolCallId: params.toolCallId,
    toolKey: params.toolKey,
    inputJson: params.payload,
    normalizedInputJson: params.payload,
  }
}

async function loadStep(db: Kysely<Database>, stepId: string) {
  return db
    .selectFrom('agent_session_step')
    .selectAll()
    .where('id', '=', stepId)
    .executeTakeFirstOrThrow()
}

describe('durable step contract (P06 / spec C1)', () => {
  let db: Kysely<Database>
  let taskId: string
  let sessionId: string
  let runId: string
  let durabilityActivationBefore: string | undefined

  beforeAll(async () => {
    durabilityActivationBefore = process.env.AGENT_RUNTIME_DURABILITY_ENABLED
    process.env.AGENT_RUNTIME_DURABILITY_ENABLED = '1'
    db = createTestDb()
    await ensureTenant(db, tenantId)
  }, 120_000)

  beforeEach(async () => {
    await cleanupRuntimeRows(db)
    taskId = id()
    sessionId = id()
    runId = id()
    await seed(db, { taskId, sessionId, runId })
  }, 60_000)

  afterAll(async () => {
    try {
      await cleanupRuntimeRows(db)
      await cleanupTenant(db, tenantId)
      await db.destroy()
    } finally {
      if (durabilityActivationBefore === undefined) {
        delete process.env.AGENT_RUNTIME_DURABILITY_ENABLED
      } else {
        process.env.AGENT_RUNTIME_DURABILITY_ENABLED = durabilityActivationBefore
      }
    }
  }, 60_000)

  describe('write-ahead ordering', () => {
    it('leaves the crash signature on disk when the tool never returns', async () => {
      const payload = { task_ids: [taskId], status: 'done' }
      const startedAt = new Date()

      // The fault is injected exactly where a crash would land: after the write-ahead row is
      // committed and before any outcome is recorded.
      const stepId = await beginStepRecord(
        identity(db, {
          sessionId,
          runId,
          toolKey: 'task_status_move',
          toolCallId: 'call-a',
          payload,
        }),
        { startedAt }
      )
      await expect(
        (async () => {
          throw new Error('injected fault: process died inside executeTool')
        })()
      ).rejects.toThrow('injected fault')

      const row = await loadStep(db, stepId)
      expect(row.status).toBe('running')
      expect(row.started_at).not.toBeNull()
      expect(row.completed_at).toBeNull()
      expect(row.attempt).toBe(1)
      expect(row.input_hash).toMatch(/^[0-9a-f]{64}$/u)
      expect(row.normalized_input_json).toEqual(payload)
    })

    it('closes the same row on settle instead of writing a second one', async () => {
      const payload = { task_ids: [taskId], status: 'done' }
      const stepId = await beginStepRecord(
        identity(db, {
          sessionId,
          runId,
          toolKey: 'task_status_move',
          toolCallId: 'call-b',
          payload,
        }),
        { startedAt: new Date() }
      )
      await settleStepRecord({
        db,
        tenantId,
        runId,
        runLeaseOwner: foregroundLeaseOwner,
        runLeaseGeneration: foregroundLeaseGeneration,
        stepId,
        toolKey: 'task_status_move',
        resultStatus: 'success',
        resultJson: { tool_result: 'OK' },
        latencyMs: 12,
        actionLogId: null,
      })

      const rows = await db
        .selectFrom('agent_session_step')
        .selectAll()
        .where('run_id', '=', runId)
        .execute()
      expect(rows).toHaveLength(1)
      expect(rows[0]!.status).toBe('completed')
      expect(rows[0]!.completed_at).not.toBeNull()
      expect(rows[0]!.result_status).toBe('success')
      expect(rows[0]!.attempt).toBe(1)
    })

    it('records a failed tool as failed, not as an open step', async () => {
      const stepId = await beginStepRecord(
        identity(db, {
          sessionId,
          runId,
          toolKey: 'task_status_move',
          toolCallId: 'call-c',
          payload: {},
        }),
        { startedAt: new Date() }
      )
      await settleStepRecord({
        db,
        tenantId,
        runId,
        runLeaseOwner: foregroundLeaseOwner,
        runLeaseGeneration: foregroundLeaseGeneration,
        stepId,
        toolKey: 'task_status_move',
        resultStatus: 'error',
        resultJson: { tool_result: 'boom' },
        latencyMs: 3,
        actionLogId: null,
        errorJson: { message: 'boom', runtime_retryable: true },
      })
      const row = await loadStep(db, stepId)
      expect(row.status).toBe('failed')
      expect(row.completed_at).not.toBeNull()
    })

    it('fails a duplicate dispatch closed without changing the completed or running row', async () => {
      const payload = { task_ids: [taskId], status: 'done' }
      const first = await beginStepRecord(
        identity(db, {
          sessionId,
          runId,
          toolKey: 'task_status_move',
          toolCallId: 'call-d',
          payload,
        }),
        { startedAt: new Date() }
      )
      expect((await loadStep(db, first)).attempt).toBe(1)

      await expect(
        beginStepRecord(
          identity(db, {
            sessionId,
            runId,
            toolKey: 'task_status_move',
            toolCallId: 'call-d',
            payload,
          }),
          { startedAt: new Date() }
        )
      ).rejects.toThrow(/STEP_DUPLICATE_DISPATCH/)
      const row = await loadStep(db, first)
      expect(row.attempt).toBe(1)
      expect(row.status).toBe('running')
      expect(row.completed_at).toBeNull()

      const rows = await db
        .selectFrom('agent_session_step')
        .select(['id'])
        .where('run_id', '=', runId)
        .execute()
      expect(rows).toHaveLength(1)
    })

    it('fails reused tool_call_id with different logical input closed and preserves the first hash', async () => {
      const first = await beginStepRecord(
        identity(db, {
          sessionId,
          runId,
          toolKey: 'task_status_move',
          toolCallId: 'call-mismatch',
          payload: { task_ids: [taskId], status: 'review' },
        }),
        { startedAt: new Date() }
      )
      const before = await loadStep(db, first)

      await expect(
        beginStepRecord(
          identity(db, {
            sessionId,
            runId,
            toolKey: 'task_status_move',
            toolCallId: 'call-mismatch',
            payload: { task_ids: [taskId], status: 'done' },
          }),
          { startedAt: new Date() }
        )
      ).rejects.toThrow(/STEP_IDENTITY_MISMATCH/)

      const after = await loadStep(db, first)
      expect(after.input_hash).toBe(before.input_hash)
      expect(after.normalized_input_json).toEqual(before.normalized_input_json)
      expect(after.attempt).toBe(1)
    })

    it('never overwrites or re-dispatches a completed step with the same tool_call_id', async () => {
      const payload = { task_ids: [taskId], status: 'done' }
      const stepId = await beginStepRecord(
        identity(db, {
          sessionId,
          runId,
          toolKey: 'task_status_move',
          toolCallId: 'call-completed-duplicate',
          payload,
        }),
        { startedAt: new Date() }
      )
      await settleStepRecord({
        db,
        tenantId,
        runId,
        runLeaseOwner: foregroundLeaseOwner,
        runLeaseGeneration: foregroundLeaseGeneration,
        stepId,
        toolKey: 'task_status_move',
        resultStatus: 'success',
        resultJson: { tool_result: 'original result' },
        latencyMs: 4,
        actionLogId: null,
      })

      await expect(
        beginStepRecord(
          identity(db, {
            sessionId,
            runId,
            toolKey: 'task_status_move',
            toolCallId: 'call-completed-duplicate',
            payload,
          }),
          { startedAt: new Date() }
        )
      ).rejects.toThrow(/STEP_DUPLICATE_DISPATCH/)

      const row = await loadStep(db, stepId)
      expect(row.status).toBe('completed')
      expect(row.result_json).toEqual({ tool_result: 'original result' })
      expect(row.attempt).toBe(1)
    })

    it('writes a pre-dispatch rejection straight to a terminal row', async () => {
      const stepId = await appendStepRecord({
        db,
        sessionId,
        tenantId,
        runId,
        runLeaseOwner: foregroundLeaseOwner,
        runLeaseGeneration: foregroundLeaseGeneration,
        stepIndex: 1,
        toolCallId: 'call-e',
        toolKey: 'task_status_move',
        resultStatus: 'error',
        inputJson: {},
        normalizedInputJson: {},
        resultJson: { tool_result: 'VALIDATION_ERROR' },
        latencyMs: 0,
        errorJson: { message: 'VALIDATION_ERROR' },
      })
      const row = await loadStep(db, stepId)
      expect(row.status).toBe('failed')
      expect(row.completed_at).not.toBeNull()
    })

    it('rejects insert, append, and settle from the old worker after a generation takeover', async () => {
      const runningStepId = await beginStepRecord(
        identity(db, {
          sessionId,
          runId,
          toolKey: 'task_status_move',
          toolCallId: 'stale-settle',
          payload: { task_ids: [taskId], status: 'done' },
        }),
        { startedAt: new Date() }
      )
      await db
        .updateTable('agent_session_run')
        .set({
          lease_owner: 'takeover-worker',
          lease_generation: foregroundLeaseGeneration + 1,
          lease_expires_at: new Date(Date.now() + 5 * 60_000),
        })
        .where('id', '=', runId)
        .execute()

      await expect(
        beginStepRecord(
          identity(db, {
            sessionId,
            runId,
            toolKey: 'task_status_move',
            toolCallId: 'stale-insert',
            payload: { task_ids: [taskId], status: 'review' },
          }),
          { startedAt: new Date() }
        )
      ).rejects.toBeInstanceOf(RunLeaseLostError)
      await expect(
        appendStepRecord({
          ...identity(db, {
            sessionId,
            runId,
            toolKey: 'task_status_move',
            toolCallId: 'stale-append',
            payload: {},
          }),
          resultStatus: 'error',
          resultJson: { tool_result: 'rejected' },
          latencyMs: 0,
        })
      ).rejects.toBeInstanceOf(RunLeaseLostError)
      await expect(
        settleStepRecord({
          db,
          tenantId,
          runId,
          runLeaseOwner: foregroundLeaseOwner,
          runLeaseGeneration: foregroundLeaseGeneration,
          stepId: runningStepId,
          toolKey: 'task_status_move',
          resultStatus: 'success',
          resultJson: { tool_result: 'late result' },
          latencyMs: 1,
          actionLogId: null,
        })
      ).rejects.toBeInstanceOf(RunLeaseLostError)

      expect((await loadStep(db, runningStepId)).status).toBe('running')
      expect(
        await db.selectFrom('agent_session_step').select('id').where('run_id', '=', runId).execute()
      ).toHaveLength(1)
    })
  })

  describe('CoreEngine wait authority settlement', () => {
    async function prepareHumanQuestionCommand(
      toolCallId: string
    ): Promise<ModelSelectedRuntimeWaitCommand> {
      const task = await db
        .selectFrom('task')
        .select('updated_at')
        .where('id', '=', taskId)
        .executeTakeFirstOrThrow()
      const normalizedInput = {
        task_id: taskId,
        question: 'Which exact recovery outcome should be recorded?',
        reasons: ['The external side effect cannot be proven.'],
        recommended_next_step: 'Choose one structured outcome.',
        expected_task_updated_at: task.updated_at.toISOString(),
      }
      const stepId = await beginStepRecord(
        identity(db, {
          sessionId,
          runId,
          toolKey: 'person_question_ask',
          toolCallId,
          payload: normalizedInput,
        }),
        { startedAt: new Date() }
      )
      return {
        tenantId,
        agentId,
        taskId,
        expectedTaskUpdatedAt: task.updated_at.toISOString(),
        sessionId,
        expectedSessionVersion: 1,
        runId,
        runLeaseOwner: foregroundLeaseOwner,
        runLeaseGeneration: foregroundLeaseGeneration,
        stepId,
        toolCallId,
        normalizedInput,
        intent: {
          kind: 'human_question',
          question: normalizedInput.question,
          reasons: normalizedInput.reasons,
          recommendedNextStep: normalizedInput.recommended_next_step,
        },
      }
    }

    it('attributes an allowed ask to the validated Task hat when the agent has no hat', async () => {
      const command = await prepareHumanQuestionCommand('authority-task-hat')
      await db
        .updateTable('agent')
        .set({ hat_id: null })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', agentId)
        .execute()

      const result = await coreEngineRuntimeAuthority.execute(db, {
        type: 'runtime.wait.authorize',
        command,
      })
      const action = await db
        .selectFrom('action_log')
        .select(['agent_id', 'hat_id'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', result.actionLogId)
        .executeTakeFirstOrThrow()

      expect(action).toEqual({ agent_id: agentId, hat_id: hatId })
    })

    it('denies a different-tenant or different-hat Task before creating an action log', async () => {
      const command = await prepareHumanQuestionCommand('authority-task-scope-mismatch')
      const otherHatId = id()
      const otherTaskId = id()
      const now = new Date()
      await db
        .insertInto('hats')
        .values({
          id: otherHatId,
          tenant_id: tenantId,
          name: 'Different runtime task hat',
          description: 'Hat used to prove session source fencing.',
          links: {},
          icon: 'test',
          color: '#005f5b',
          sort_order: 2,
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
          id: otherTaskId,
          tenant_id: tenantId,
          title: 'Different hat task',
          description: 'Must not be substituted for the session Task.',
          status: 'in_progress',
          priority: 'medium',
          hat_id: otherHatId,
          assigned_agent_id: agentId,
          agent_loop_version: 'canonical',
          created_at: now,
          updated_at: now,
        } as never)
        .execute()

      await expect(
        coreEngineRuntimeAuthority.execute(db, {
          type: 'runtime.wait.authorize',
          command: { ...command, taskId: otherTaskId },
        })
      ).rejects.toThrow('RUNTIME_WAIT_SESSION_FENCE_MISMATCH')
      await expect(
        coreEngineRuntimeAuthority.execute(db, {
          type: 'runtime.wait.authorize',
          command: { ...command, tenantId: id() },
        })
      ).rejects.toThrow()

      expect(
        await db.selectFrom('action_log').select('id').where('tenant_id', '=', tenantId).execute()
      ).toHaveLength(0)
      expect((await loadStep(db, command.stepId)).status).toBe('running')
    })

    it('serializes concurrent identical calls and returns one durable journal result', async () => {
      const command = await prepareHumanQuestionCommand('authority-concurrent')
      const results = await Promise.all([
        coreEngineRuntimeAuthority.execute(db, { type: 'runtime.wait.authorize', command }),
        coreEngineRuntimeAuthority.execute(db, { type: 'runtime.wait.authorize', command }),
      ])

      expect(new Set(results.map((result) => result.actionLogId)).size).toBe(1)
      expect(new Set(results.map((result) => result.commentId)).size).toBe(1)
      expect(new Set(results.map((result) => result.askId)).size).toBe(1)
      expect(new Set(results.map((result) => result.waitId)).size).toBe(1)
      expect(results.map((result) => result.deduplicated).sort()).toEqual([false, true])
      expect(results.every((result) => result.stepId === command.stepId)).toBe(true)
      expect(results.every((result) => result.stepSettled)).toBe(true)

      const [comments, asks, waits, actions, events, activities, step, run, session] =
        await Promise.all([
          db.selectFrom('task_comment').select('id').where('task_id', '=', taskId).execute(),
          db
            .selectFrom('agent_session_ask')
            .select('id')
            .where('session_id', '=', sessionId)
            .execute(),
          db
            .selectFrom('agent_session_wait')
            .select('request_id')
            .where('session_id', '=', sessionId)
            .execute(),
          db.selectFrom('action_log').select('id').where('tenant_id', '=', tenantId).execute(),
          db
            .selectFrom('agent_session_event')
            .select('event_type')
            .where('session_id', '=', sessionId)
            .execute(),
          db
            .selectFrom('activity_events')
            .select('id')
            .where('tenant_id', '=', tenantId)
            .where('session_id', '=', sessionId)
            .execute(),
          loadStep(db, command.stepId),
          db
            .selectFrom('agent_session_run')
            .select(['finished_at', 'stop_reason'])
            .where('id', '=', runId)
            .executeTakeFirstOrThrow(),
          db
            .selectFrom('agent_session')
            .select(['status', 'decision_state'])
            .where('id', '=', sessionId)
            .executeTakeFirstOrThrow(),
        ])
      expect(comments).toHaveLength(1)
      expect(asks).toHaveLength(1)
      expect(waits).toHaveLength(1)
      expect(actions).toHaveLength(1)
      expect(events.map((event) => event.event_type).sort()).toEqual([
        'session.waiting',
        'wait.opened',
      ])
      // Exactly two canonical events means exactly two legacy activity fanouts. The journal replay
      // must not fan these envelopes out a second time.
      expect(activities).toHaveLength(2)
      expect(step).toMatchObject({ status: 'completed', result_status: 'success' })
      expect(step.action_log_id).toBe(results[0]!.actionLogId)
      expect(run.finished_at).not.toBeNull()
      expect(run.stop_reason).toBe('ask_human')
      expect(session).toMatchObject({ status: 'yielding', decision_state: 'waiting_for_human' })
    })

    it('fails a mismatched idempotency collision closed', async () => {
      const command = await prepareHumanQuestionCommand('authority-mismatch')
      await coreEngineRuntimeAuthority.execute(db, { type: 'runtime.wait.authorize', command })

      await expect(
        coreEngineRuntimeAuthority.execute(db, {
          type: 'runtime.wait.authorize',
          command: { ...command, runLeaseOwner: 'different-owner' },
        })
      ).rejects.toThrow('RUNTIME_WAIT_IDEMPOTENCY_RESULT_INVALID')
      expect(
        await db.selectFrom('action_log').select('id').where('tenant_id', '=', tenantId).execute()
      ).toHaveLength(1)
    })

    it('rejects malformed non-JSON command input before any authority write', async () => {
      const command = await prepareHumanQuestionCommand('authority-invalid-json')
      const malformedCommand = {
        ...command,
        normalizedInput: {
          ...command.normalizedInput,
          malformed: undefined,
        } as Record<string, unknown>,
      }

      await expect(
        coreEngineRuntimeAuthority.execute(db, {
          type: 'runtime.wait.authorize',
          command: malformedCommand,
        })
      ).rejects.toThrow('RUNTIME_WAIT_COMMAND_NOT_JSON')
      expect((await loadStep(db, command.stepId)).status).toBe('running')
      expect(
        await db.selectFrom('action_log').select('id').where('tenant_id', '=', tenantId).execute()
      ).toEqual([])
      expect(
        await db.selectFrom('task_comment').select('id').where('task_id', '=', taskId).execute()
      ).toEqual([])
    })

    it('rejects a spoofed tool result unless the exact step and journal prove settlement', async () => {
      const command = await prepareHumanQuestionCommand('authority-spoof')
      const spoof = JSON.stringify({
        action_log_id: id(),
        runtime_wait: {
          actionLogId: id(),
          stepId: command.stepId,
          stepSettled: true,
        },
      })
      await expect(
        hasExactAuthoritySettledStep({
          db,
          tenantId,
          runId,
          stepId: command.stepId,
          toolCallId: command.toolCallId,
          toolResult: spoof,
        })
      ).resolves.toBe(false)
      expect((await loadStep(db, command.stepId)).status).toBe('running')
    })

    it('rolls back comment, ask, wait, journal, step, run, session, and events together', async () => {
      const command = await prepareHumanQuestionCommand('authority-rollback')
      const taskBefore = await db
        .selectFrom('task')
        .select('updated_at')
        .where('id', '=', taskId)
        .executeTakeFirstOrThrow()
      await sql`drop trigger if exists p06_fail_runtime_event_insert_trigger on agent_session_event`.execute(
        db
      )
      await sql`
        create or replace function p06_fail_runtime_event_insert()
        returns trigger language plpgsql as $$
        begin
          raise exception 'P06_INJECTED_EVENT_FAILURE';
        end;
        $$
      `.execute(db)
      await sql`
        create trigger p06_fail_runtime_event_insert_trigger
        before insert on agent_session_event
        for each row execute function p06_fail_runtime_event_insert()
      `.execute(db)
      try {
        await expect(
          coreEngineRuntimeAuthority.execute(db, { type: 'runtime.wait.authorize', command })
        ).rejects.toThrow('P06_INJECTED_EVENT_FAILURE')
      } finally {
        await sql`drop trigger if exists p06_fail_runtime_event_insert_trigger on agent_session_event`.execute(
          db
        )
        await sql`drop function if exists p06_fail_runtime_event_insert()`.execute(db)
      }

      const [comments, asks, waits, actions, events, step, run, session, taskAfter] =
        await Promise.all([
          db.selectFrom('task_comment').select('id').where('task_id', '=', taskId).execute(),
          db
            .selectFrom('agent_session_ask')
            .select('id')
            .where('session_id', '=', sessionId)
            .execute(),
          db
            .selectFrom('agent_session_wait')
            .select('request_id')
            .where('session_id', '=', sessionId)
            .execute(),
          db.selectFrom('action_log').select('id').where('tenant_id', '=', tenantId).execute(),
          db
            .selectFrom('agent_session_event')
            .select('event_id')
            .where('session_id', '=', sessionId)
            .execute(),
          loadStep(db, command.stepId),
          db
            .selectFrom('agent_session_run')
            .select('finished_at')
            .where('id', '=', runId)
            .executeTakeFirstOrThrow(),
          db
            .selectFrom('agent_session')
            .select(['status', 'decision_state'])
            .where('id', '=', sessionId)
            .executeTakeFirstOrThrow(),
          db
            .selectFrom('task')
            .select('updated_at')
            .where('id', '=', taskId)
            .executeTakeFirstOrThrow(),
        ])
      expect(comments).toEqual([])
      expect(asks).toEqual([])
      expect(waits).toEqual([])
      expect(actions).toEqual([])
      expect(events).toEqual([])
      expect(step).toMatchObject({ status: 'running', action_log_id: null })
      expect(run.finished_at).toBeNull()
      expect(session).toMatchObject({ status: 'active', decision_state: null })
      expect(taskAfter.updated_at.toISOString()).toBe(taskBefore.updated_at.toISOString())
    })
  })

  describe('recovery decision table', () => {
    async function seedResolvedSubprocessWake(
      input: {
        toolKey?: string
        stepStatus?: 'completed' | 'running'
        resultStatus?: 'success' | 'error'
        mismatchedResult?: boolean
      } = {}
    ) {
      const now = new Date()
      const waitId = id()
      const causeId = id()
      const dispatchId = id()
      const resultId = id()
      const oldWaitRunId = id()
      await db
        .insertInto('agent_session_run')
        .values({
          id: oldWaitRunId,
          session_id: sessionId,
          tenant_id: tenantId,
          run_type: 'scheduled_recheck',
          execution_mode: 'live',
          agent_loop_version: 'canonical',
          cumulative_prompt_tokens: 0,
          cumulative_completion_tokens: 0,
          executed_action_count: 0,
          started_at: new Date(now.getTime() - 60_000),
          finished_at: new Date(now.getTime() - 30_000),
          created_at: new Date(now.getTime() - 60_000),
          updated_at: new Date(now.getTime() - 30_000),
        } as never)
        .execute()
      await db
        .insertInto('agent_session_wait')
        .values({
          request_id: waitId,
          tenant_id: tenantId,
          session_id: sessionId,
          run_id: oldWaitRunId,
          kind: 'dependency',
          payload_json: { reason: 'Waiting for exact child result.' },
          resume_token_hash: 'test-token-hash',
          expected_session_version: 1,
          status: 'resolved',
          resolution_json: {
            outcome: 'subprocess_result_available',
            subprocess_id: dispatchId,
            result_id: resultId,
          },
          resolved_at: new Date(now.getTime() - 5_000),
          created_at: new Date(now.getTime() - 60_000),
          updated_at: new Date(now.getTime() - 5_000),
        } as never)
        .execute()
      await db
        .insertInto('agent_session_pending_event')
        .values({
          id: causeId,
          tenant_id: tenantId,
          session_id: sessionId,
          event_type: 'wait.resolved',
          dedupe_key: `wait.resolved:${waitId}`,
          merge_key: 'wait.resolved',
          event_payload: withSessionWakeCause(
            {
              request_id: waitId,
              kind: 'dependency',
              outcome: 'subprocess_result_available',
              subprocess_id: dispatchId,
              result_id: input.mismatchedResult ? id() : resultId,
            },
            {
              causeId,
              tenantId,
              sessionId,
              sourceRunId: oldWaitRunId,
              reason: 'wait.resolved',
              availableAt: new Date(now.getTime() - 5_000),
            }
          ),
          created_at: new Date(now.getTime() - 5_000),
          processed_at: null,
        })
        .execute()
      await db
        .insertInto('agent_session_step')
        .values({
          id: id(),
          tenant_id: tenantId,
          session_id: sessionId,
          run_id: runId,
          step_index: 1,
          tool_call_id: `recovery-step-${waitId}`,
          tool_key: input.toolKey ?? 'get_my_capabilities',
          handler_kind: 'native_tool_use',
          input_json: {},
          normalized_input_json: {},
          result_json: {},
          result_status: input.resultStatus ?? 'success',
          latency_ms: 1,
          status: input.stepStatus ?? 'completed',
          started_at: new Date(now.getTime() - 15_000),
          completed_at: input.stepStatus === 'running' ? null : new Date(now.getTime() - 14_000),
          created_at: new Date(now.getTime() - 15_000),
        } as never)
        .execute()
      await db
        .updateTable('agent_session_run')
        .set({ lease_expires_at: new Date(now.getTime() - 1_000) })
        .where('id', '=', runId)
        .execute()
      return { waitId, causeId }
    }

    it('recovers an expired parent after completed read-only steps and the exact child wait once', async () => {
      const { causeId } = await seedResolvedSubprocessWake()
      await db
        .insertInto('agent_session_step')
        .values({
          id: id(),
          tenant_id: tenantId,
          session_id: sessionId,
          run_id: runId,
          step_index: 2,
          tool_call_id: `recovery-second-read-${causeId}`,
          tool_key: 'get_my_capabilities',
          handler_kind: 'native_tool_use',
          input_json: {},
          normalized_input_json: {},
          result_json: {},
          result_status: 'success',
          latency_ms: 1,
          status: 'completed',
          started_at: new Date(Date.now() - 13_000),
          completed_at: new Date(Date.now() - 12_000),
          created_at: new Date(Date.now() - 13_000),
        } as never)
        .execute()
      await recoverInterruptedAgentRunSteps({ db, tenantId: id() })
      expect(
        (
          await db
            .selectFrom('agent_session_run')
            .select('finished_at')
            .where('id', '=', runId)
            .executeTakeFirstOrThrow()
        ).finished_at
      ).toBeNull()

      await recoverInterruptedAgentRunSteps({ db, tenantId })
      const run = await db
        .selectFrom('agent_session_run')
        .select(['finished_at', 'stop_reason'])
        .where('id', '=', runId)
        .executeTakeFirstOrThrow()
      const session = await db
        .selectFrom('agent_session')
        .select(['active_run_id', 'lock_status', 'next_recheck_at'])
        .where('id', '=', sessionId)
        .executeTakeFirstOrThrow()
      const cause = await db
        .selectFrom('agent_session_pending_event')
        .select('processed_at')
        .where('id', '=', causeId)
        .executeTakeFirstOrThrow()
      expect(run.finished_at).toBeInstanceOf(Date)
      expect(run.stop_reason).toBe('worker_interrupted_after_read_only_steps')
      expect(session.active_run_id).toBeNull()
      expect(session.lock_status).toBe('idle')
      expect(session.next_recheck_at).toBeInstanceOf(Date)
      expect(cause.processed_at).toBeNull()

      await recoverInterruptedAgentRunSteps({ db, tenantId })
      expect(
        (
          await db
            .selectFrom('agent_session_run')
            .select('finished_at')
            .where('id', '=', runId)
            .executeTakeFirstOrThrow()
        ).finished_at
      ).toEqual(run.finished_at)
    })

    it.each([
      { name: 'a completed mutating step', toolKey: 'task_result_create' },
      { name: 'an unknown step', toolKey: 'unclassified_tool' },
      { name: 'a failed read', resultStatus: 'error' as const },
      { name: 'a mismatched child result', mismatchedResult: true },
    ])('keeps $name fail-closed', async (input) => {
      await seedResolvedSubprocessWake(input)
      await recoverInterruptedAgentRunSteps({ db, tenantId })
      const run = await db
        .selectFrom('agent_session_run')
        .select('finished_at')
        .where('id', '=', runId)
        .executeTakeFirstOrThrow()
      const session = await db
        .selectFrom('agent_session')
        .select(['active_run_id', 'next_recheck_at'])
        .where('id', '=', sessionId)
        .executeTakeFirstOrThrow()
      expect(run.finished_at).toBeNull()
      expect(session.active_run_id).toBe(runId)
      expect(session.next_recheck_at).toBeNull()
    })

    async function openStep(params: {
      toolKey: string
      toolCallId: string
      payload: Record<string, unknown>
      status?: 'running' | 'unknown'
      attempt?: number
      errorJson?: Record<string, unknown> | null
    }): Promise<string> {
      const stepId = await beginStepRecord(
        identity(db, {
          sessionId,
          runId,
          toolKey: params.toolKey,
          toolCallId: params.toolCallId,
          payload: params.payload,
        }),
        { startedAt: new Date(Date.now() - 1000) }
      )
      if (params.status === 'unknown' || params.attempt || params.errorJson !== undefined) {
        await db
          .updateTable('agent_session_step')
          .set({
            ...(params.status ? { status: params.status } : {}),
            ...(params.attempt ? { attempt: params.attempt } : {}),
            ...(params.errorJson === undefined ? {} : { error_json: params.errorJson }),
          })
          .where('id', '=', stepId)
          .execute()
      }
      return stepId
    }

    async function sweep() {
      await db
        .updateTable('agent_session_run')
        .set({
          lease_expires_at: new Date(Date.now() - 1_000),
          updated_at: new Date(),
        })
        .where('id', '=', runId)
        .execute()
      return recoverInterruptedAgentRunSteps({ db, tenantId })
    }

    it('does not classify an open step on a currently executing run as interrupted', async () => {
      const stepId = await openStep({
        toolKey: 'task_result_create',
        toolCallId: 'still-running',
        payload: { title: 'active' },
      })

      const result = await recoverInterruptedAgentRunSteps({ db, tenantId })
      expect(result.outcomes).toEqual([])
      expect((await loadStep(db, stepId)).status).toBe('running')
    })

    it('does not commit an old recovery claimant result after a generation takeover', async () => {
      const stepId = await openStep({
        toolKey: 'task_result_create',
        toolCallId: 'recovery-takeover',
        payload: { title: 'must remain untouched' },
      })
      await db
        .updateTable('agent_session_run')
        .set({ lease_expires_at: new Date(Date.now() - 1_000) })
        .where('id', '=', runId)
        .execute()

      let takeoverGeneration = 0
      const result = await recoverInterruptedAgentRunSteps({
        db,
        tenantId,
        testOnlyAfterPlan: async (oldLease) => {
          await db
            .updateTable('agent_session_run')
            .set({ lease_expires_at: new Date(Date.now() - 1_000) })
            .where('id', '=', oldLease.runId)
            .where('lease_owner', '=', oldLease.owner)
            .where('lease_generation', '=', oldLease.generation)
            .execute()
          const takeover = await new RunLeaseService(db).claimExpired(oldLease.runId, undefined, tenantId)
          expect(takeover).not.toBeNull()
          takeoverGeneration = takeover!.generation
        },
      })

      expect(takeoverGeneration).toBeGreaterThan(foregroundLeaseGeneration + 1)
      expect(result.outcomes).toEqual([])
      expect((await loadStep(db, stepId)).status).toBe('running')
      expect(
        await db
          .selectFrom('agent_session_ask')
          .select('id')
          .where('session_id', '=', sessionId)
          .execute()
      ).toEqual([])
      expect(
        await db.selectFrom('task_comment').select('id').where('task_id', '=', taskId).execute()
      ).toEqual([])
      expect(
        await db
          .selectFrom('agent_session')
          .select(['status', 'decision_state'])
          .where('id', '=', sessionId)
          .executeTakeFirstOrThrow()
      ).toMatchObject({ status: 'active', decision_state: null })
    })

    it('does not apply a recovery plan whose lease expired during evidence planning', async () => {
      const stepId = await openStep({
        toolKey: 'task_result_create',
        toolCallId: 'recovery-expired-during-plan',
        payload: { title: 'must remain open' },
      })
      await db
        .updateTable('agent_session_run')
        .set({ lease_expires_at: new Date(Date.now() - 1_000) })
        .where('id', '=', runId)
        .execute()

      const result = await recoverInterruptedAgentRunSteps({
        db,
        tenantId,
        testOnlyAfterPlan: async (lease) => {
          await db
            .updateTable('agent_session_run')
            .set({ lease_expires_at: new Date(Date.now() - 1_000) })
            .where('id', '=', lease.runId)
            .where('lease_owner', '=', lease.owner)
            .where('lease_generation', '=', lease.generation)
            .execute()
        },
      })

      expect(result.outcomes).toEqual([])
      expect((await loadStep(db, stepId)).status).toBe('running')
      expect(
        await db
          .selectFrom('agent_session_ask')
          .select('id')
          .where('session_id', '=', sessionId)
          .execute()
      ).toEqual([])
    })

    it('propagates an exact release failure after a zero-row early exit', async () => {
      const stepId = await openStep({
        toolKey: 'task_result_create',
        toolCallId: 'recovery-early-exit-release-race',
        payload: { title: 'must remain open' },
      })
      await db
        .updateTable('agent_session_run')
        .set({ lease_expires_at: new Date(Date.now() - 1_000) })
        .where('id', '=', runId)
        .execute()

      await expect(
        recoverInterruptedAgentRunSteps({
          db,
          tenantId,
          testOnlyAfterClaim: async () => {
            await db
              .updateTable('agent_session_step')
              .set({
                status: 'completed',
                result_status: 'success',
                completed_at: new Date(),
              })
              .where('id', '=', stepId)
              .execute()
          },
          testOnlyBeforeRelease: async (oldLease) => {
            await db
              .updateTable('agent_session_run')
              .set({ lease_expires_at: new Date(Date.now() - 1_000) })
              .where('id', '=', oldLease.runId)
              .where('lease_owner', '=', oldLease.owner)
              .where('lease_generation', '=', oldLease.generation)
              .execute()
            const takeover = await new RunLeaseService(db).claimExpired(oldLease.runId, undefined, tenantId)
            expect(takeover).not.toBeNull()
          },
        })
      ).rejects.toBeInstanceOf(RunLeaseLostError)

      expect((await loadStep(db, stepId)).status).toBe('completed')
      expect(
        Number(
          (
            await db
              .selectFrom('agent_session_run')
              .select('lease_generation')
              .where('id', '=', runId)
              .executeTakeFirstOrThrow()
          ).lease_generation
        )
      ).toBeGreaterThan(foregroundLeaseGeneration + 1)
    })

    it('skips a version-fenced move whose landing is proven, without re-executing it', async () => {
      const before = await db
        .selectFrom('task')
        .select(['updated_at'])
        .where('id', '=', taskId)
        .executeTakeFirstOrThrow()

      const stepId = await openStep({
        toolKey: 'task_status_move',
        toolCallId: 'move-landed',
        payload: {
          task_ids: [taskId],
          status: 'done',
          expected_task_updated_at_by_task_id: { [taskId]: before.updated_at.toISOString() },
        },
      })

      // The mutation landed before the crash: status moved and the version token was consumed.
      await db
        .updateTable('task')
        .set({ status: 'done', updated_at: new Date() })
        .where('id', '=', taskId)
        .execute()

      const result = await sweep()
      const decision = result.outcomes[0]!.plan.decisions.find((item) => item.stepId === stepId)!
      expect(decision.verdict).toMatchObject({ kind: 'skip', reason: 'reconciled_landed' })
      expect(result.recoveredSteps).toBe(1)
      expect(result.outcomes[0]!.blocked).toBe(false)

      const row = await loadStep(db, stepId)
      expect(row.status).toBe('completed')
      expect(row.result_status).toBe('success')
      // Reconcile-then-skip must not consume the retry budget: nothing was re-executed.
      expect(row.attempt).toBe(1)
    })

    it('reconciles CoreEngine only by the exact durable idempotency correlation', async () => {
      const payload = {
        thread_id: id(),
        content: 'exact durable correlation',
        agent_session_id: sessionId,
        agent_session_run_id: runId,
      }
      const stepId = await openStep({
        toolKey: 'chat_message_create',
        toolCallId: 'chat-exact-correlation',
        payload,
      })
      const persisted = await loadStep(db, stepId)
      expect(persisted.core_engine_idempotency_key).toMatch(/^[0-9a-f]{64}$/u)

      const exactActionLogId = id()
      for (const row of [
        { id: id(), key: 'f'.repeat(64), content: 'unrelated call in the same intent/window' },
        {
          id: exactActionLogId,
          key: persisted.core_engine_idempotency_key!,
          content: payload.content,
        },
      ]) {
        await db
          .insertInto('action_log')
          .values({
            id: row.id,
            tenant_id: tenantId,
            hat_id: hatId,
            trace_id: id(),
            source: 'chat',
            actor_type: 'agent',
            actor_id: agentId,
            agent_id: agentId,
            idempotency_key: row.key,
            intent_json: { intent: 'chat.message.create', payload: { content: row.content } },
            plan_json: null,
            result_json: { ok: true },
            status: 'success',
            error: null,
            created_at: new Date(),
            updated_at: new Date(),
          } as never)
          .execute()
      }

      const result = await sweep()
      const decision = result.outcomes[0]!.plan.decisions.find((item) => item.stepId === stepId)!
      expect(decision.verdict).toMatchObject({
        kind: 'skip',
        reason: 'reconciled_landed',
        actionLogId: exactActionLogId,
      })
      expect((await loadStep(db, stepId)).action_log_id).toBe(exactActionLogId)
    })

    it('does not accept tenant + intent + time as CoreEngine landing evidence', async () => {
      const payload = {
        thread_id: id(),
        content: 'must not correlate loosely',
        agent_session_id: sessionId,
        agent_session_run_id: runId,
      }
      const stepId = await openStep({
        toolKey: 'chat_message_create',
        toolCallId: 'chat-no-loose-correlation',
        payload,
      })
      await db
        .insertInto('action_log')
        .values({
          id: id(),
          tenant_id: tenantId,
          hat_id: hatId,
          trace_id: id(),
          source: 'chat',
          actor_type: 'agent',
          actor_id: agentId,
          agent_id: agentId,
          idempotency_key: 'e'.repeat(64),
          intent_json: { intent: 'chat.message.create', payload },
          plan_json: null,
          result_json: { ok: true },
          status: 'success',
          error: null,
          created_at: new Date(),
          updated_at: new Date(),
        } as never)
        .execute()

      const result = await sweep()
      const decision = result.outcomes[0]!.plan.decisions.find((item) => item.stepId === stepId)!
      expect(decision.verdict).toMatchObject({
        kind: 'stop_continuation_unavailable',
        error: { requested_action: 'reexecute' },
      })
      expect((await loadStep(db, stepId)).action_log_id).toBeNull()
    })

    it('fails closed and parks the session when a missing move needs exact-run re-execution', async () => {
      const before = await db
        .selectFrom('task')
        .select(['updated_at'])
        .where('id', '=', taskId)
        .executeTakeFirstOrThrow()

      const stepId = await openStep({
        toolKey: 'task_status_move',
        toolCallId: 'move-missing',
        payload: {
          task_ids: [taskId],
          status: 'done',
          expected_task_updated_at_by_task_id: { [taskId]: before.updated_at.toISOString() },
        },
      })

      const result = await sweep()
      const decision = result.outcomes[0]!.plan.decisions.find((item) => item.stepId === stepId)!
      expect(decision.verdict).toMatchObject({
        kind: 'stop_continuation_unavailable',
        error: { requested_action: 'reexecute' },
      })

      // No new run is allowed to stand in for continuation of the exact persisted tool call.
      const row = await loadStep(db, stepId)
      expect(row.status).toBe('failed')
      expect(row.attempt).toBe(1)
      const session = await db
        .selectFrom('agent_session')
        .select(['decision_state', 'awaiting_input', 'next_recheck_at'])
        .where('id', '=', sessionId)
        .executeTakeFirstOrThrow()
      expect(session).toMatchObject({
        decision_state: 'recovery_blocked_continuation',
        awaiting_input: true,
        next_recheck_at: null,
      })
    })

    it('asks a human when the task moved but not to the requested status', async () => {
      const before = await db
        .selectFrom('task')
        .select(['updated_at'])
        .where('id', '=', taskId)
        .executeTakeFirstOrThrow()

      const stepId = await openStep({
        toolKey: 'task_status_move',
        toolCallId: 'move-conflict',
        payload: {
          task_ids: [taskId],
          status: 'done',
          expected_task_updated_at_by_task_id: { [taskId]: before.updated_at.toISOString() },
        },
      })
      await db
        .updateTable('task')
        // A different canonical status than the one the step asked for: somebody else moved it.
        .set({ status: 'review', updated_at: new Date() })
        .where('id', '=', taskId)
        .execute()

      const result = await sweep()
      const decision = result.outcomes[0]!.plan.decisions.find((item) => item.stepId === stepId)!
      expect(decision.verdict.kind).toBe('stop_side_effect_unknown')
      expect(result.blockedRuns).toContain(runId)

      const row = await loadStep(db, stepId)
      expect(row.status).toBe('unknown')
      expect(row.error_json).toMatchObject({ error_code: 'SIDE_EFFECT_UNKNOWN' })
    })

    it('proves a landed comment from the version fence and the comment itself', async () => {
      const before = await db
        .selectFrom('task')
        .select(['updated_at'])
        .where('id', '=', taskId)
        .executeTakeFirstOrThrow()

      const stepId = await openStep({
        toolKey: 'task_comment_create',
        toolCallId: 'comment-landed',
        payload: {
          task_id: taskId,
          body: 'recovered comment',
          expected_task_updated_at: before.updated_at.toISOString(),
        },
      })

      const now = new Date()
      await db
        .insertInto('task_comment')
        .values({
          id: id(),
          task_id: taskId,
          tenant_id: tenantId,
          parent_comment_id: null,
          body: 'recovered comment',
          author_user_profile_id: null,
          author_agent_id: agentId,
          created_at: now,
          updated_at: now,
          deleted_at: null,
        } as never)
        .execute()
      await db.updateTable('task').set({ updated_at: now }).where('id', '=', taskId).execute()

      const result = await sweep()
      const decision = result.outcomes[0]!.plan.decisions.find((item) => item.stepId === stepId)!
      expect(decision.verdict).toMatchObject({ kind: 'skip', reason: 'reconciled_landed' })
      expect((await loadStep(db, stepId)).status).toBe('completed')
    })

    it('fails closed when a missing comment needs exact-run re-execution', async () => {
      const before = await db
        .selectFrom('task')
        .select(['updated_at'])
        .where('id', '=', taskId)
        .executeTakeFirstOrThrow()

      const stepId = await openStep({
        toolKey: 'task_comment_create',
        toolCallId: 'comment-missing',
        payload: {
          task_id: taskId,
          body: 'never written',
          expected_task_updated_at: before.updated_at.toISOString(),
        },
      })

      const result = await sweep()
      const decision = result.outcomes[0]!.plan.decisions.find((item) => item.stepId === stepId)!
      expect(decision.verdict).toMatchObject({ kind: 'stop_continuation_unavailable' })
    })

    it('asks a human for a side-effectful tool with no landing evidence at all', async () => {
      const stepId = await openStep({
        toolKey: 'task_result_create',
        toolCallId: 'artifact-unknown',
        payload: { title: 'x' },
      })
      const result = await sweep()
      const decision = result.outcomes[0]!.plan.decisions.find((item) => item.stepId === stepId)!
      expect(decision.verdict.kind).toBe('stop_side_effect_unknown')
      expect(result.blockedRuns).toContain(runId)
    })

    it('leaves already-completed steps alone', async () => {
      const stepId = await openStep({
        toolKey: 'task_status_move',
        toolCallId: 'already-done',
        payload: { task_ids: [taskId], status: 'done' },
      })
      await settleStepRecord({
        db,
        tenantId,
        runId,
        runLeaseOwner: foregroundLeaseOwner,
        runLeaseGeneration: foregroundLeaseGeneration,
        stepId,
        toolKey: 'task_status_move',
        resultStatus: 'success',
        resultJson: { tool_result: 'OK' },
        latencyMs: 5,
        actionLogId: null,
      })

      const result = await sweep()
      // The step is closed, so the sweep does not even see it as open work.
      expect(result.outcomes.flatMap((outcome) => outcome.plan.decisions)).toHaveLength(0)
      expect((await loadStep(db, stepId)).status).toBe('completed')
    })

    /*
     * PPW-101-T03 — rename-replay. Plan: "ein laufender Aufruf mit altem Namen kann keinen
     * zweiten Effekt ausloesen". Die Kompatibilitaetsgrenze (tools/legacy-tool-names.ts,
     * executor-Eintritt) normalisiert Alt-Namen VOR Permission/Idempotenz — der Effekt wird
     * ausgefuehrt, aber genau einmal: OCC-Fencing blockiert den Wiederholungs-Schreibfall,
     * (run_id, tool_call_id) + tool_key-Vergleich blockieren die Schritt-Identitaet.
     * stepRecovery.ts:641 "on conflict (run_id, tool_call_id) do nothing"; :704-712
     * STEP_IDENTITY_MISMATCH; shared.ts:91-92 default null ⇒ Recovery bleibt unsupported.
     */
    // PPW-101-SED-EXEMPT begin (legacy vocabulary on purpose — historical in-flight replay)
    describe('PPW-101-T03 rename replay (in-flight legacy steps stay single-effect)', () => {
      it('executes an in-flight legacy-name call exactly once and fences the retry', async () => {
        const task = await db
          .selectFrom('task')
          .select(['updated_at'])
          .where('id', '=', taskId)
          .executeTakeFirstOrThrow()
        const countResults = async () =>
          (await db.selectFrom('task_result').select('id').where('task_id', '=', taskId).execute())
            .length
        const before = await countResults()

        const first = await executeCanonicalAgentTool(
          {
            tenantId,
            agentId,
            toolName: 'workspace_artifact_create' as never,
            payload: {
              task_id: taskId,
              result_type: 'markdown',
              title: 'in-flight across the cutover',
              content: 'written once under the legacy name',
              expected_task_updated_at: task.updated_at.toISOString(),
            },
          },
          db
        )
        expect(first.startsWith('OK:')).toBe(true)
        expect(await countResults()).toBe(before + 1)

        // Replay with the stale OCC token must not produce a second row — under either name.
        const retry = await executeCanonicalAgentTool(
          {
            tenantId,
            agentId,
            toolName: 'task_result_create',
            payload: {
              task_id: taskId,
              result_type: 'markdown',
              title: 'in-flight across the cutover',
              content: 'must not double the effect',
              expected_task_updated_at: task.updated_at.toISOString(),
            },
          },
          db
        )
        expect(retry).toContain('changed during generation')
        expect(await countResults()).toBe(before + 1)
      })

      it('turns a renamed retry of an open legacy step into an identity mismatch, not a second effect', async () => {
        const stepId = await openStep({
          toolKey: 'workspace_artifact_create',
          toolCallId: 'ppw101-renamed-retry',
          payload: { title: 'written under the exposed legacy name' },
        })

        await expect(
          beginStepRecord(
            identity(db, {
              sessionId,
              runId,
              toolKey: 'task_result_create',
              toolCallId: 'ppw101-renamed-retry',
              payload: { title: 'written under the exposed legacy name' },
            }),
            { startedAt: new Date() }
          )
        ).rejects.toThrow(/STEP_IDENTITY_MISMATCH/u)

        const rows = await db
          .selectFrom('agent_session_step')
          .select(['id', 'tool_key', 'status'])
          .where('run_id', '=', runId)
          .where('tool_call_id', '=', 'ppw101-renamed-retry')
          .execute()
        expect(rows).toHaveLength(1)
        expect(rows[0]?.id).toBe(stepId)
        expect(rows[0]?.tool_key).toBe('workspace_artifact_create')
        expect(rows[0]?.status).toBe('running')
      })

      it('never reconciles a legacy-name step as the renamed tool and keeps recovery unsupported', async () => {
        const stepId = await openStep({
          toolKey: 'workspace_artifact_create',
          toolCallId: 'ppw101-replay-ask',
          payload: { title: 'crashed mid-create under the legacy name' },
        })

        const result = await sweep()
        const decision = result.outcomes[0]!.plan.decisions.find((item) => item.stepId === stepId)!
        expect(decision.verdict.kind).toBe('stop_side_effect_unknown')
        expect(result.blockedRuns).toContain(runId)

        const step = await loadStep(db, stepId)
        expect(step.tool_key).toBe('workspace_artifact_create')
        expect(step.core_engine_idempotency_key).toBeNull()
        expect(step.error_json).toMatchObject({ error_code: 'SIDE_EFFECT_UNKNOWN' })
      })

      it('keeps the renamed tool in the same unclassified, fail-closed recovery class', async () => {
        const stepId = await openStep({
          toolKey: 'task_result_create',
          toolCallId: 'ppw101-renamed-ask',
          payload: { title: 'crashed mid-create under the renamed tool' },
        })

        const result = await sweep()
        const decision = result.outcomes[0]!.plan.decisions.find((item) => item.stepId === stepId)!
        expect(decision.verdict.kind).toBe('stop_side_effect_unknown')
      })
    })
    // PPW-101-SED-EXEMPT end
  })

  /**
   * The contract is not "record that a human is needed" — it is that a human is actually asked, on
   * a surface whose reply resumes the session, and that the model can see WHY when it resumes.
   * Both halves are proven here against real rows and the real prompt renderer.
   */
  describe('SIDE_EFFECT_UNKNOWN ask flow', () => {
    async function blockRun(): Promise<string> {
      const stepId = await beginStepRecord(
        identity(db, {
          sessionId,
          runId,
          toolKey: 'task_result_create',
          toolCallId: 'ask-artifact',
          payload: { title: 'unprovable side effect' },
        }),
        { startedAt: new Date(Date.now() - 1000) }
      )
      await db
        .updateTable('agent_session_run')
        .set({
          lease_expires_at: new Date(Date.now() - 1_000),
          updated_at: new Date(),
        })
        .where('id', '=', runId)
        .execute()
      return stepId
    }

    it('posts the question, writes a resolvable ask, and parks the session', async () => {
      const stepId = await blockRun()
      await sql`
        UPDATE public.task
        SET updated_at = '2026-09-30T09:33:52.245992Z'::timestamptz
        WHERE tenant_id = ${tenantId} AND id = ${taskId}
      `.execute(db)
      const preciseTaskVersion = await sql<{ updated_at: string }>`
        SELECT to_char(
          updated_at AT TIME ZONE 'UTC',
          'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'
        ) AS updated_at
        FROM public.task
        WHERE tenant_id = ${tenantId} AND id = ${taskId}
      `.execute(db)
      expect(preciseTaskVersion.rows[0]?.updated_at).toBe('2026-09-30T09:33:52.245992Z')

      const result = await recoverInterruptedAgentRunSteps({ db, tenantId })

      const outcome = result.outcomes.find((item) => item.runId === runId)!
      expect(outcome.blocked).toBe(true)
      expect(result.asksRaised).toBe(1)
      expect(outcome.ask?.raised).toBe(true)

      const ask = await db
        .selectFrom('agent_session_ask')
        .selectAll()
        .where('id', '=', outcome.ask!.askId)
        .executeTakeFirstOrThrow()
      expect(ask.status).toBe('open')
      expect(ask.session_id).toBe(sessionId)
      // The resolver matches a human reply on surface_ref.comment_id; without this the reply can
      // never resume the session.
      expect((ask.surface_ref as { comment_id?: string }).comment_id).toBe(outcome.ask!.commentId)
      expect((ask.surface_ref as { task_id?: string }).task_id).toBe(taskId)
      // The ask is correlated with the step it is about, not a synthetic id.
      expect(ask.tool_call_id).toBe('ask-artifact')

      const comment = await db
        .selectFrom('task_comment')
        .selectAll()
        .where('id', '=', outcome.ask!.commentId)
        .executeTakeFirstOrThrow()
      expect(comment.task_id).toBe(taskId)
      expect(comment.author_agent_id).toBe(agentId)
      expect(comment.body).toContain('SIDE_EFFECT_UNKNOWN')
      expect(comment.body).toContain('task_result_create')

      const session = await db
        .selectFrom('agent_session')
        .selectAll()
        .where('id', '=', sessionId)
        .executeTakeFirstOrThrow()
      expect(session.decision_state).toBe('waiting_for_human')
      expect(session.awaiting_input).toBe(true)
      expect(session.last_forced_yield_reason).toBe('ask_human')
      expect(session.next_recheck_at).toBeNull()

      // The step itself stays unresolved and carries the typed error.
      const step = await loadStep(db, stepId)
      expect(step.status).toBe('unknown')
      expect(step.error_json).toMatchObject({ error_code: 'SIDE_EFFECT_UNKNOWN' })
    })

    it('does not stack a second ask when the sweep runs again', async () => {
      await blockRun()
      const first = await recoverInterruptedAgentRunSteps({ db, tenantId })
      await db
        .updateTable('agent_session_run')
        .set({ lease_expires_at: new Date(Date.now() - 1_000) })
        .where('id', '=', runId)
        .execute()
      const second = await recoverInterruptedAgentRunSteps({ db, tenantId })
      expect(second.outcomes.find((item) => item.runId === runId)?.ask?.askId).toBe(
        first.outcomes.find((item) => item.runId === runId)!.ask!.askId
      )
      const asks = await db
        .selectFrom('agent_session_ask')
        .select(['id'])
        .where('session_id', '=', sessionId)
        .execute()
      expect(asks).toHaveLength(1)
      const comments = await db
        .selectFrom('task_comment')
        .select(['id'])
        .where('tenant_id', '=', tenantId)
        .where('task_id', '=', taskId)
        .execute()
      expect(comments).toHaveLength(1)
    })

    /**
     * The visibility half. The task context assembly does NOT load `agent_session_step`, so the
     * typed error persisted on the step is invisible to the model by itself. What the model does
     * see is the ask: `createAsk` stores `reasons` in `resume_payload`, and `renderSessionAsk`
     * renders that payload back into the system prompt. This asserts that end to end, through the
     * real loader and the real renderer — not through a fixture.
     */
    it('surfaces the typed error to the model on the next prompt render', async () => {
      await blockRun()
      const result = await recoverInterruptedAgentRunSteps({ db, tenantId })
      expect(result.asksRaised).toBe(1)

      const context = await loadCanonicalAgentContext(
        { tenantId, taskId, agentId, versionId: 'canonical' },
        db
      )
      const prompt = renderCanonicalAgentPrompt({ context })

      expect(prompt).toContain('SIDE_EFFECT_UNKNOWN')
      expect(prompt).toContain('task_result_create')
      expect(prompt).toContain('Do not repeat the call while this ask is open')
    })

    /**
     * Resuming after the human answers must not lose the explanation: the resolver closes the ask,
     * and the context loader deliberately does not filter asks by status, so the reasons are still
     * rendered on the run that continues.
     */
    it('keeps the explanation visible after the ask is resolved', async () => {
      await blockRun()
      const result = await recoverInterruptedAgentRunSteps({ db, tenantId })
      await db
        .updateTable('agent_session_ask')
        .set({ status: 'resolved', resolved_at: new Date() })
        .where('id', '=', result.outcomes.find((item) => item.runId === runId)!.ask!.askId)
        .execute()

      const context = await loadCanonicalAgentContext(
        { tenantId, taskId, agentId, versionId: 'canonical' },
        db
      )
      expect(renderCanonicalAgentPrompt({ context })).toContain('SIDE_EFFECT_UNKNOWN')
    })

    it('does not treat prose as a recovery decision, then atomically settles exact confirm_completed', async () => {
      const stepId = await blockRun()
      const result = await recoverInterruptedAgentRunSteps({ db, tenantId })
      const askOutcome = result.outcomes.find((item) => item.runId === runId)!.ask!
      const ask = await db
        .selectFrom('agent_session_ask')
        .selectAll()
        .where('id', '=', askOutcome.askId)
        .executeTakeFirstOrThrow()
      expect((ask.resume_payload as any).recovery).toMatchObject({
        schema: 'sara.step-recovery.confirmation.v1',
        run_id: runId,
        step_id: stepId,
        options: ['confirm_completed', 'confirm_not_executed'],
      })
      const openedWait = await db
        .selectFrom('agent_session_wait')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('session_id', '=', sessionId)
        .where('status', '=', 'open')
        .executeTakeFirstOrThrow()
      expect(openedWait).toMatchObject({
        run_id: runId,
        step_id: stepId,
        call_id: ask.tool_call_id,
        kind: 'human_question',
      })
      expect(openedWait.payload_json).toMatchObject({ ask_id: ask.id })

      const replyCommentId = id()
      // Confirmation identity is persisted as audit JSON here; no FK requires a fixture user.
      const replyUserId = id()

      const generic = await agentSessionService.resolveAsksFromTaskComment({
        tenantId,
        taskId,
        commentId: replyCommentId,
        parentCommentId: askOutcome.commentId,
        body: 'confirm_completed',
        userId: replyUserId,
      })
      expect(generic).toEqual([])
      expect((await loadStep(db, stepId)).status).toBe('unknown')
      expect(
        await db
          .selectFrom('agent_session_wait')
          .select('status')
          .where('request_id', '=', openedWait.request_id)
          .executeTakeFirstOrThrow()
      ).toMatchObject({ status: 'open' })

      const resolved = await agentSessionService.resolveStepRecoveryConfirmation({
        tenantId,
        taskId,
        askId: askOutcome.askId,
        replyCommentId,
        replyBody: 'confirm_completed',
        userId: replyUserId,
        answer: 'confirm_completed',
      })
      expect(resolved).toEqual({ status: 'resolved', sessionId, stepId })

      const [settledStep, settledAsk, resumedSession, settledWait, pending, waitEvents] =
        await Promise.all([
          loadStep(db, stepId),
          db
            .selectFrom('agent_session_ask')
            .selectAll()
            .where('id', '=', askOutcome.askId)
            .executeTakeFirstOrThrow(),
          db
            .selectFrom('agent_session')
            .selectAll()
            .where('id', '=', sessionId)
            .executeTakeFirstOrThrow(),
          db
            .selectFrom('agent_session_wait')
            .selectAll()
            .where('request_id', '=', openedWait.request_id)
            .executeTakeFirstOrThrow(),
          db
            .selectFrom('agent_session_pending_event')
            .selectAll()
            .where('session_id', '=', sessionId)
            .where('event_type', '=', 'ask.resolved')
            .execute(),
          db
            .selectFrom('agent_session_event')
            .select(['event_type', 'sequence', 'event_payload'])
            .where('session_id', '=', sessionId)
            .where('sequence', 'is not', null)
            .where('event_type', 'in', ['wait.opened', 'wait.resolved'])
            .orderBy('sequence', 'asc')
            .execute(),
        ])
      expect(settledStep.status).toBe('completed')
      expect(settledStep.completed_at).not.toBeNull()
      expect(settledAsk.status).toBe('resolved')
      expect(settledWait.status).toBe('resolved')
      expect(settledWait.resolution_json).toMatchObject({
        recovery_answer: 'confirm_completed',
        step_id: stepId,
      })
      expect(resumedSession.awaiting_input).toBe(false)
      expect(resumedSession.next_recheck_at).not.toBeNull()
      expect(pending).toHaveLength(1)
      expect(pending[0]!.event_payload).toMatchObject({
        step_id: stepId,
        wait_request_id: openedWait.request_id,
        recovery_answer: 'confirm_completed',
      })
      expect(waitEvents.map((event) => event.event_type)).toEqual(['wait.opened', 'wait.resolved'])
      expect(waitEvents.every((event) => event.sequence !== null)).toBe(true)
      expect(waitEvents[1]!.event_payload).toMatchObject({
        wait_ref: { ref_kind: 'session_wait', ref_id: openedWait.request_id },
      })
    })

    it('keeps confirm_not_executed blocked until an exact-run continuation owner exists', async () => {
      const stepId = await blockRun()
      const result = await recoverInterruptedAgentRunSteps({ db, tenantId })
      const askOutcome = result.outcomes.find((item) => item.runId === runId)!.ask!

      const blocked = await agentSessionService.resolveStepRecoveryConfirmation({
        tenantId,
        taskId,
        askId: askOutcome.askId,
        replyCommentId: id(),
        replyBody: 'confirm_not_executed',
        userId: id(),
        answer: 'confirm_not_executed',
      })
      expect(blocked).toEqual({
        status: 'blocked',
        code: 'STEP_RECOVERY_CONTINUATION_OWNER_REQUIRED',
        sessionId,
        stepId,
      })
      expect((await loadStep(db, stepId)).status).toBe('unknown')
      const [ask, wait, resolvedEvents] = await Promise.all([
        db
          .selectFrom('agent_session_ask')
          .select(['status'])
          .where('id', '=', askOutcome.askId)
          .executeTakeFirstOrThrow(),
        db
          .selectFrom('agent_session_wait')
          .select(['status'])
          .where('session_id', '=', sessionId)
          .where('status', '=', 'open')
          .executeTakeFirstOrThrow(),
        db
          .selectFrom('agent_session_event')
          .select('event_type')
          .where('session_id', '=', sessionId)
          .where('event_type', '=', 'wait.resolved')
          .where('sequence', 'is not', null)
          .execute(),
      ])
      expect(ask.status).toBe('open')
      expect(wait.status).toBe('open')
      expect(resolvedEvents).toEqual([])
    })
  })
})
