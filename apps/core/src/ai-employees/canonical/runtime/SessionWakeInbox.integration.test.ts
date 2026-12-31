import { readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { Kysely } from 'kysely'
import { sql } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const scheduledQueue = vi.hoisted(() => ({ add: vi.fn(), getJob: vi.fn() }))
vi.mock('../../../queues', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../queues')>()
  return { ...actual, getAiEmployeeRunQueue: () => scheduledQueue }
})

import type { Database } from '../../../config/database'
import {
  createTenantContextTestDb,
  createTestDb,
  ensureTenant,
  id,
} from '../../../tests/heartbeat/test-fixtures'
import { runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { enqueueDueSession, loadDueSessions } from '../../agentTrigger'
import { withPendingRunInputTerminalFence } from './CommandInbox'
import {
  acknowledgeSessionWakeCausesForDurableRunOutcome,
  buildSessionWakeCauseTranscript,
  loadDueSessionWakeCausesForRun,
  loadOldestDueSessionWakeCause,
  nextSessionWakeAtAfterTimerSupersession,
  SESSION_WAKE_CAUSE_APPLICATION_KEY,
  SESSION_WAKE_CAUSE_SUPERSESSION_KEY,
  supersedeFutureSessionTimerWakeCauses,
  withSessionWakeCause,
} from './SessionWakeInbox'
import { updateSessionState } from './run/sessionRunState'
import { hasFinalTaskResultWithoutNewInput } from './loopLifecycle'
import { loadTaskHumanAuthors } from '../sources/taskHumanAuthors'

const tenantId = id()
const otherTenantId = id()
const agentId = id()
const otherAgentId = id()
const hatId = id()
const boundaryTime = new Date('2026-09-28T12:00:00.000Z')

interface RuntimeFixture {
  taskId: string
  sessionId: string
  runId: string
  leaseOwner: string
  leaseGeneration: number
}

describe('AR14 session wake cause inbox', () => {
  it('preserves legacy Proactive wake bytes and deduplicates only exact versioned runtime identities', () => {
    const at = new Date('2026-11-02T09:15:00.000Z')
    const legacy = { causeId: 'saved-cause', eventType: 'proactive.wakeup', sourceRunId: null,
      reason: 'proactive.manual', availableAt: at, createdAt: at,
      payload: { proactive_instruction: { wake_prompt: '', execution_principal: 'saved-owner', deltas: [] }, message_id: 'saved-message' } }
    const expected = '[RUNTIME WAKE CAUSE]: {"cause_id":"saved-cause","event_type":"proactive.wakeup","reason":"proactive.manual","available_at":"2026-11-02T09:15:00.000Z","details":{"wake_prompt":"","execution_principal":"saved-owner","deltas":[]}}'
    expect(buildSessionWakeCauseTranscript([legacy])[0]?.message.content).toBe(expected)
    const content = 'Gespeicherter neuer Weckimpuls.\nKein JSON-Dump.'
    const cause = { ...legacy, payload: { ...legacy.payload, proactive_format_version: 1, proactive_instruction_text: content } }
    const represented = { message: { role: 'system', content }, source: {
      provenance: 'runtime_instruction', source_identity: 'chat_message:saved-message', source_origin: 'persisted_chat_message' } }
    expect(buildSessionWakeCauseTranscript([cause])[0]).toMatchObject({ message: { role: 'user', content },
      provenance: 'runtime_instruction', sourceIdentity: 'session_wake_cause:saved-cause', observedAt: at })
    expect(buildSessionWakeCauseTranscript([cause], [represented])).toEqual([])
    for (const changed of [
      { ...represented, message: { ...represented.message, role: 'user' } },
      { ...represented, message: { ...represented.message, content: `${content} changed` } },
      { ...represented, source: { ...represented.source, provenance: 'user_authored' } },
      { ...represented, source: { ...represented.source, source_identity: 'chat_message:another-message' } },
    ]) expect(buildSessionWakeCauseTranscript([cause], [changed])).toHaveLength(1)
    expect(buildSessionWakeCauseTranscript([legacy], [represented])[0]?.message.content).toBe(expected)
  })
  let db: Kysely<Database>
  let fixture: RuntimeFixture
  let durabilityActivationBefore: string | undefined

  async function seedRuntime(): Promise<RuntimeFixture> {
    const seeded = {
      taskId: id(),
      sessionId: id(),
      runId: id(),
      leaseOwner: `ar14-owner-${id()}`,
      leaseGeneration: 4,
    }
    await db
      .insertInto('task')
      .values({
        id: seeded.taskId,
        tenant_id: tenantId,
        title: 'AR14 task due wake source fixture',
        description: 'Task-backed durable due-wake source proof.',
        status: 'in_progress',
        control_state: 'active',
        priority: 'medium',
        hat_id: hatId,
        assigned_agent_id: agentId,
        agent_loop_version: 'canonical',
        created_at: boundaryTime,
        updated_at: boundaryTime,
      } as never)
      .execute()
    await db
      .insertInto('agent_session')
      .values({
        id: seeded.sessionId,
        tenant_id: tenantId,
        session_type: 'task',
        source_entity_type: 'task',
        source_entity_id: seeded.taskId,
        agent_id: agentId,
        agent_loop_version: 'canonical',
        status: 'active',
        decision_state: null,
        awaiting_input: false,
        lock_status: 'processing',
        session_version: 1,
        active_run_id: seeded.runId,
        next_recheck_at: boundaryTime,
        cumulative_prompt_tokens: 0,
        cumulative_completion_tokens: 0,
        compaction_generation: 0,
        consecutive_failures: 0,
        created_at: boundaryTime,
        updated_at: boundaryTime,
      } as never)
      .execute()
    await db
      .insertInto('agent_session_run')
      .values({
        id: seeded.runId,
        session_id: seeded.sessionId,
        tenant_id: tenantId,
        run_type: 'scheduled_recheck',
        execution_mode: 'native',
        agent_loop_version: 'canonical',
        cumulative_prompt_tokens: 0,
        cumulative_completion_tokens: 0,
        executed_action_count: 0,
        lease_owner: seeded.leaseOwner,
        lease_generation: seeded.leaseGeneration,
        lease_expires_at: new Date('2026-09-28T13:00:00.000Z'),
        started_at: boundaryTime,
        finished_at: null,
        created_at: boundaryTime,
        updated_at: boundaryTime,
      } as never)
      .execute()
    return seeded
  }

  async function insertWakeCause(input: {
    causeId?: string
    eventType?: string
    availableAt: Date
    createdAt?: Date
    reason?: string
    payload?: Record<string, unknown>
    sourceRunId?: string | null
  }): Promise<string> {
    const causeId = input.causeId ?? id()
    await db
      .insertInto('agent_session_pending_event')
      .values({
        id: causeId,
        tenant_id: tenantId,
        session_id: fixture.sessionId,
        event_type: input.eventType ?? 'task.snapshot.changed',
        dedupe_key: `ar14:${causeId}`,
        merge_key: 'ar14-session-wake',
        event_payload: withSessionWakeCause(input.payload ?? {}, {
          causeId,
          tenantId,
          sessionId: fixture.sessionId,
          sourceRunId: input.sourceRunId === undefined ? fixture.runId : input.sourceRunId,
          reason: input.reason ?? 'task.snapshot.changed',
          availableAt: input.availableAt,
        }),
        created_at: input.createdAt ?? input.availableAt,
        processed_at: null,
      })
      .execute()
    return causeId
  }

  async function readTaskDueSource(taskId: string) {
    const task = await db
      .selectFrom('task')
      .select([
        'id',
        sql<string>`due_date::text`.as('due_date_token'),
        sql<string>`ai_assignment_version::text`.as('assignment_version'),
        sql<string>`updated_at::text`.as('task_updated_at_token'),
      ])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', taskId)
      .executeTakeFirstOrThrow()
    const mandate = await db
      .selectFrom('task_responsibility_mandate')
      .select(sql<string>`mandate_version::text`.as('mandate_version'))
      .where('tenant_id', '=', tenantId)
      .where('task_id', '=', taskId)
      .executeTakeFirst()
    return {
      taskId,
      dueDateToken: task.due_date_token,
      assignmentVersion: task.assignment_version,
      mandateVersion: mandate?.mandate_version ?? null,
      taskUpdatedAtToken: task.task_updated_at_token,
    }
  }

  async function insertFinalTaskResult(
    taskId: string,
    options: {
      tenantId?: string
      sessionId?: string
      runId?: string
      toolKey?: string
    } = {}
  ): Promise<string> {
    const resultStepId = id()
    const resultId = id()
    const resultAt = new Date('2026-09-28T12:00:05.000Z')
    const resultTenantId = options.tenantId ?? tenantId
    const resultSessionId = options.sessionId ?? fixture.sessionId
    const resultRunId = options.runId ?? fixture.runId
    await db
      .insertInto('agent_session_step')
      .values({
        id: resultStepId,
        tenant_id: resultTenantId,
        session_id: resultSessionId,
        run_id: resultRunId,
        step_index: 1,
        tool_call_id: `due-final-${resultStepId}`,
        tool_key: options.toolKey ?? 'task_result_create',
        handler_kind: 'tool',
        input_json: { task_id: taskId, status: 'final' },
        normalized_input_json: { task_id: taskId, status: 'final' },
        result_json: { result_id: resultId },
        result_status: 'success',
        latency_ms: 1_000,
        error_json: null,
        checkpoint_json: null,
        status: 'completed',
        started_at: new Date('2026-09-28T12:00:04.000Z'),
        completed_at: resultAt,
        created_at: resultAt,
      } as never)
      .execute()
    await db
      .insertInto('task_result')
      .values({
        id: resultId,
        tenant_id: resultTenantId,
        task_id: taskId,
        result_type: 'text',
        title: 'Completed due result',
        content: 'The completing run persisted this final Task result.',
        content_json: null,
        metadata_json: {},
        status: 'final',
        created_by_agent_id: agentId,
        agent_session_id: resultSessionId,
        agent_session_run_id: resultRunId,
        agent_session_step_id: resultStepId,
        created_at: resultAt,
        updated_at: resultAt,
        deleted_at: null,
      })
      .execute()
    return resultId
  }

  async function insertAdditionalRun(sessionId: string): Promise<string> {
    const runId = id()
    await db
      .insertInto('agent_session_run')
      .values({
        id: runId,
        session_id: sessionId,
        tenant_id: tenantId,
        run_type: 'scheduled_recheck',
        execution_mode: 'native',
        agent_loop_version: 'canonical',
        cumulative_prompt_tokens: 0,
        cumulative_completion_tokens: 0,
        executed_action_count: 0,
        lease_owner: `ar14-prior-owner-${id()}`,
        lease_generation: 1,
        lease_expires_at: boundaryTime,
        started_at: new Date(boundaryTime.getTime() - 60_000),
        finished_at: boundaryTime,
        created_at: new Date(boundaryTime.getTime() - 60_000),
        updated_at: boundaryTime,
      } as never)
      .execute()
    return runId
  }

  async function load(
    overrides: {
      tenantId?: string
      runId?: string
      leaseOwner?: string
      leaseGeneration?: number
      presentedCauseIds?: readonly string[]
      now?: () => Date
    } = {}
  ) {
    return loadDueSessionWakeCausesForRun({
      db,
      tenantId: overrides.tenantId ?? tenantId,
      sessionId: fixture.sessionId,
      runId: overrides.runId ?? fixture.runId,
      runLeaseOwner: overrides.leaseOwner ?? fixture.leaseOwner,
      runLeaseGeneration: overrides.leaseGeneration ?? fixture.leaseGeneration,
      presentedCauseIds: overrides.presentedCauseIds,
      now: overrides.now ?? (() => boundaryTime),
    })
  }

  async function finishRun(status: 'completed' | 'failed' = 'completed'): Promise<void> {
    await db
      .updateTable('agent_session_run')
      .set({ finished_at: boundaryTime, stop_reason: status, updated_at: boundaryTime })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.runId)
      .execute()
    await updateSessionState({ tenantId: tenantId,
      db,
      sessionId: fixture.sessionId,
      runId: fixture.runId,
      status,
      decisionState: status,
      awaitingInput: false,
      nextRecheckAt: null,
      lastForcedYieldReason: null,
      promptHash: null,
      lastTaskSnapshotHash: null,
      lastTaskSnapshotAt: null,
      activeRunId: fixture.runId,
    })
  }

  beforeAll(async () => {
    durabilityActivationBefore = process.env.AGENT_RUNTIME_DURABILITY_ENABLED
    process.env.AGENT_RUNTIME_DURABILITY_ENABLED = '1'
    db = createTestDb()
    await ensureTenant(db, tenantId)
    await ensureTenant(db, otherTenantId)
    await db
      .insertInto('hats')
      .values({
        id: hatId,
        tenant_id: tenantId,
        name: 'AR14 wake inbox fixture',
        description: 'Isolated task due wake fixture.',
        links: {},
        icon: 'test',
        color: '#005f5b',
        sort_order: 1,
        prompt_fragment: null,
        is_default: false,
        is_system: false,
        created_at: boundaryTime,
        updated_at: boundaryTime,
      } as never)
      .execute()
    await db
      .insertInto('agent')
      .values({
        id: agentId,
        tenant_id: tenantId,
        name: 'ar14-session-wake-inbox',
        agent_key: `ar14-${agentId}`,
        display_name: 'AR14 Session Wake Inbox',
        role: 'project',
        capabilities: {},
        active_projects: [],
        status: 'active',
        created_by: 'system',
        created_at: boundaryTime,
        updated_at: boundaryTime,
      } as never)
      .execute()
    await db
      .insertInto('agent')
      .values({
        id: otherAgentId,
        tenant_id: otherTenantId,
        name: 'ar14-foreign-wake-fixture',
        agent_key: `ar14-${otherAgentId}`,
        display_name: 'AR14 Foreign Wake Fixture',
        role: 'project',
        capabilities: {},
        active_projects: [],
        status: 'active',
        created_by: 'system',
      } as never)
      .execute()
  })

  beforeEach(async () => {
    fixture = await seedRuntime()
  })

  afterAll(async () => {
    await db.destroy()
    if (durabilityActivationBefore === undefined) {
      delete process.env.AGENT_RUNTIME_DURABILITY_ENABLED
    } else {
      process.env.AGENT_RUNTIME_DURABILITY_ENABLED = durabilityActivationBefore
    }
  })

  it('rebinds a pending Task-due observation after a same-business-source self-update without acknowledging it', async () => {
    const dueAt = new Date('2026-09-28T12:00:00.000Z')
    await db
      .updateTable('task')
      .set({ due_date: dueAt })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.taskId)
      .execute()
    const originalSource = await readTaskDueSource(fixture.taskId)
    const dueCauseId = await insertWakeCause({
      eventType: 'session.task_due_wake',
      availableAt: boundaryTime,
      reason: 'task.due_date',
      sourceRunId: null,
      payload: {
        task_id: fixture.taskId,
        due_date: dueAt.toISOString(),
        task_due_source: {
          schema: 'sara.task-due-source.v1',
          due_date_token: originalSource.dueDateToken,
          assignment_version: originalSource.assignmentVersion,
          mandate_version: originalSource.mandateVersion,
          task_updated_at_token: originalSource.taskUpdatedAtToken,
        },
      },
    })
    const taskSelfWriteAt = new Date('2026-09-28T12:00:00.001Z')
    await db
      .updateTable('task')
      .set({ description: 'Canonical run wrote a task update.', updated_at: taskSelfWriteAt })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.taskId)
      .execute()
    const currentSource = await readTaskDueSource(fixture.taskId)

    const staged = await load()
    expect(staged).toMatchObject({ outcome: 'ready', causes: [{ causeId: dueCauseId }] })
    const event = await db
      .selectFrom('agent_session_pending_event')
      .select(['event_payload', 'processed_at'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', dueCauseId)
      .executeTakeFirstOrThrow()
    expect(event.processed_at).toBeNull()
    expect(event.event_payload).toMatchObject({
      session_wake_cause: {
        schema: 'sara.session-wake-cause.v1',
        cause_id: dueCauseId,
        tenant_id: tenantId,
        session_id: fixture.sessionId,
      },
    })
    expect(staged.causes[0]?.payload).not.toHaveProperty('session_wake_cause')
    expect(event.event_payload).toMatchObject({
      task_due_source: {
        due_date_token: originalSource.dueDateToken,
        assignment_version: originalSource.assignmentVersion,
        mandate_version: originalSource.mandateVersion,
        task_updated_at_token: currentSource.taskUpdatedAtToken,
      },
      task_due_source_observation_rebind: {
        from: originalSource.taskUpdatedAtToken,
        to: currentSource.taskUpdatedAtToken,
      },
    })
    const reloaded = await load()
    expect(reloaded).toMatchObject({ outcome: 'ready', causes: [{ causeId: dueCauseId }] })
    expect(reloaded.causes[0]?.payload).not.toHaveProperty('session_wake_cause')

    await finishRun()
    await expect(
      acknowledgeSessionWakeCausesForDurableRunOutcome({
        db,
        tenantId,
        sessionId: fixture.sessionId,
        runId: fixture.runId,
        applications: [{ causeId: dueCauseId, iteration: 2 }],
        acknowledgedAt: boundaryTime,
      })
    ).resolves.toEqual({ outcome: 'acknowledged', causeIds: [dueCauseId] })
    const acknowledged = await db
      .selectFrom('agent_session_pending_event')
      .select(['event_payload', 'processed_at'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', dueCauseId)
      .executeTakeFirstOrThrow()
    expect(acknowledged.processed_at).toEqual(boundaryTime)
    expect(acknowledged.event_payload[SESSION_WAKE_CAUSE_APPLICATION_KEY]).toEqual({
      run_id: fixture.runId,
      iteration: 2,
      applied_at: boundaryTime.toISOString(),
      durable_outcome: true,
    })
  })

  it('retires a business-stale Task-due cause while preserving an independent human cause', async () => {
    const dueAt = new Date('2026-09-28T12:00:00.000Z')
    await db
      .updateTable('task')
      .set({ due_date: dueAt })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.taskId)
      .execute()
    const oldSource = await readTaskDueSource(fixture.taskId)
    const dueCauseId = await insertWakeCause({
      eventType: 'session.task_due_wake',
      availableAt: boundaryTime,
      reason: 'task.due_date',
      sourceRunId: null,
      payload: {
        task_id: fixture.taskId,
        due_date: dueAt.toISOString(),
        task_due_source: {
          schema: 'sara.task-due-source.v1',
          due_date_token: oldSource.dueDateToken,
          assignment_version: oldSource.assignmentVersion,
          mandate_version: oldSource.mandateVersion,
          task_updated_at_token: oldSource.taskUpdatedAtToken,
        },
      },
    })
    const humanCauseId = await insertWakeCause({
      availableAt: boundaryTime,
      reason: 'task.human_comment',
      payload: { comment_id: id() },
    })
    await db
      .updateTable('task')
      .set({ due_date: new Date('2026-09-29T12:00:00.000Z') })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.taskId)
      .execute()

    await expect(load()).resolves.toMatchObject({
      outcome: 'ready',
      causes: [{ causeId: humanCauseId }],
    })
    const [dueCause, humanCause] = await Promise.all([
      db
        .selectFrom('agent_session_pending_event')
        .select(['event_payload', 'processed_at'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', dueCauseId)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_pending_event')
        .select('processed_at')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', humanCauseId)
        .executeTakeFirstOrThrow(),
    ])
    expect(dueCause.processed_at).toEqual(boundaryTime)
    expect(dueCause.event_payload[SESSION_WAKE_CAUSE_SUPERSESSION_KEY]).toMatchObject({
      reason: 'task_due_source_version_changed',
    })
    expect(humanCause.processed_at).toBeNull()
  })

  it('keeps a presented due cause for the same run that created a pinned final TaskResult and completed the Task', async () => {
    const dueAt = new Date('2026-09-28T11:59:00.000Z')
    await db
      .updateTable('task')
      .set({ due_date: dueAt })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.taskId)
      .execute()
    const originalSource = await readTaskDueSource(fixture.taskId)
    const dueCauseId = await insertWakeCause({
      eventType: 'session.task_due_wake',
      availableAt: boundaryTime,
      reason: 'task.due_date',
      sourceRunId: null,
      payload: {
        task_id: fixture.taskId,
        due_date: dueAt.toISOString(),
        task_due_source: {
          schema: 'sara.task-due-source.v1',
          due_date_token: originalSource.dueDateToken,
          assignment_version: originalSource.assignmentVersion,
          mandate_version: originalSource.mandateVersion,
          task_updated_at_token: originalSource.taskUpdatedAtToken,
        },
      },
    })
    await expect(load()).resolves.toMatchObject({
      outcome: 'ready',
      causes: [{ causeId: dueCauseId }],
    })

    await insertFinalTaskResult(fixture.taskId)
    const unpresentedDueCauseId = await insertWakeCause({
      eventType: 'session.task_due_wake',
      availableAt: boundaryTime,
      reason: 'task.due_date',
      sourceRunId: null,
      payload: {
        task_id: fixture.taskId,
        due_date: dueAt.toISOString(),
        task_due_source: {
          schema: 'sara.task-due-source.v1',
          due_date_token: originalSource.dueDateToken,
          assignment_version: originalSource.assignmentVersion,
          mandate_version: originalSource.mandateVersion,
          task_updated_at_token: originalSource.taskUpdatedAtToken,
        },
      },
    })
    await db
      .updateTable('task')
      .set({ status: 'done', updated_at: new Date('2026-09-28T12:00:10.000Z') })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.taskId)
      .execute()

    await expect(
      load({
        presentedCauseIds: [dueCauseId],
        now: () => new Date('2026-09-28T13:00:01.000Z'),
      })
    ).resolves.toEqual({ outcome: 'fenced', causes: [] })
    const stillPending = await db
      .selectFrom('agent_session_pending_event')
      .select('processed_at')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', dueCauseId)
      .executeTakeFirstOrThrow()
    expect(stillPending.processed_at).toBeNull()

    await expect(load({ presentedCauseIds: [dueCauseId] })).resolves.toMatchObject({
      outcome: 'ready',
      causes: [{ causeId: dueCauseId }],
    })
    await finishRun()
    await expect(
      acknowledgeSessionWakeCausesForDurableRunOutcome({
        db,
        tenantId,
        sessionId: fixture.sessionId,
        runId: fixture.runId,
        applications: [{ causeId: dueCauseId, iteration: 1 }],
        acknowledgedAt: new Date('2026-09-28T12:00:20.000Z'),
      })
    ).resolves.toEqual({ outcome: 'acknowledged', causeIds: [dueCauseId] })

    const acknowledged = await db
      .selectFrom('agent_session_pending_event')
      .select(['event_payload', 'processed_at'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', dueCauseId)
      .executeTakeFirstOrThrow()
    expect(acknowledged.processed_at).toEqual(new Date('2026-09-28T12:00:20.000Z'))
    expect(acknowledged.event_payload[SESSION_WAKE_CAUSE_APPLICATION_KEY]).toEqual({
      run_id: fixture.runId,
      iteration: 1,
      applied_at: '2026-09-28T12:00:20.000Z',
      durable_outcome: true,
    })
    expect(acknowledged.event_payload).not.toHaveProperty(SESSION_WAKE_CAUSE_SUPERSESSION_KEY)

    const unpresented = await db
      .selectFrom('agent_session_pending_event')
      .select(['event_payload', 'processed_at'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', unpresentedDueCauseId)
      .executeTakeFirstOrThrow()
    expect(unpresented.processed_at).toEqual(boundaryTime)
    expect(unpresented.event_payload[SESSION_WAKE_CAUSE_SUPERSESSION_KEY]).toMatchObject({
      reason: 'task_final_result_unpresented_due_cause',
    })
  })

  it('does not exempt a presented due cause when the completed Task lacks a current-run final TaskResult', async () => {
    const dueAt = new Date('2026-09-28T11:59:00.000Z')
    await db
      .updateTable('task')
      .set({ due_date: dueAt })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.taskId)
      .execute()
    const source = await readTaskDueSource(fixture.taskId)
    const dueCauseId = await insertWakeCause({
      eventType: 'session.task_due_wake',
      availableAt: boundaryTime,
      reason: 'task.due_date',
      sourceRunId: null,
      payload: {
        task_id: fixture.taskId,
        due_date: dueAt.toISOString(),
        task_due_source: {
          schema: 'sara.task-due-source.v1',
          due_date_token: source.dueDateToken,
          assignment_version: source.assignmentVersion,
          mandate_version: source.mandateVersion,
          task_updated_at_token: source.taskUpdatedAtToken,
        },
      },
    })
    await expect(load()).resolves.toMatchObject({
      outcome: 'ready',
      causes: [{ causeId: dueCauseId }],
    })
    await db
      .updateTable('task')
      .set({ status: 'done', updated_at: new Date('2026-09-28T12:00:10.000Z') })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.taskId)
      .execute()

    await expect(load({ presentedCauseIds: [dueCauseId] })).resolves.toEqual({
      outcome: 'none',
      causes: [],
    })
    const retired = await db
      .selectFrom('agent_session_pending_event')
      .select(['event_payload', 'processed_at'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', dueCauseId)
      .executeTakeFirstOrThrow()
    expect(retired.processed_at).toEqual(boundaryTime)
    expect(retired.event_payload[SESSION_WAKE_CAUSE_SUPERSESSION_KEY]).toMatchObject({
      reason: 'task_due_source_unavailable',
    })
  })

  it.each(['due_date', 'assignment_version', 'mandate_version'] as const)(
    'does not exempt a presented due cause when only its %s business source pin changed',
    async (changedBusinessPin) => {
      const dueAt = new Date('2026-09-28T11:59:00.000Z')
      await db
        .updateTable('task')
        .set({ due_date: dueAt })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.taskId)
        .execute()
      if (changedBusinessPin === 'mandate_version') {
        await db
          .insertInto('task_responsibility_mandate')
          .values({
            tenant_id: tenantId,
            task_id: fixture.taskId,
            responsibility_ref: `responsibility:${fixture.taskId}`,
            responsible_employee_id: agentId,
            mandate_version: 1,
          } as never)
          .execute()
      }
      const source = await readTaskDueSource(fixture.taskId)
      const dueCauseId = await insertWakeCause({
        eventType: 'session.task_due_wake',
        availableAt: boundaryTime,
        reason: 'task.due_date',
        sourceRunId: null,
        payload: {
          task_id: fixture.taskId,
          due_date: dueAt.toISOString(),
          task_due_source: {
            schema: 'sara.task-due-source.v1',
            due_date_token: source.dueDateToken,
            assignment_version: source.assignmentVersion,
            mandate_version: source.mandateVersion,
            task_updated_at_token: source.taskUpdatedAtToken,
          },
        },
      })
      await expect(load()).resolves.toMatchObject({
        outcome: 'ready',
        causes: [{ causeId: dueCauseId }],
      })
      await insertFinalTaskResult(fixture.taskId)
      if (changedBusinessPin === 'due_date') {
        await db
          .updateTable('task')
          .set({ due_date: new Date('2026-09-28T11:58:00.000Z') })
          .where('tenant_id', '=', tenantId)
          .where('id', '=', fixture.taskId)
          .execute()
      } else if (changedBusinessPin === 'assignment_version') {
        await db
          .updateTable('task')
          .set({ ai_routing_keys: ['ar14-business-pin-change'] } as never)
          .where('tenant_id', '=', tenantId)
          .where('id', '=', fixture.taskId)
          .execute()
      } else {
        await db
          .updateTable('task_responsibility_mandate')
          .set({ mandate_version: sql`mandate_version + 1` } as never)
          .where('tenant_id', '=', tenantId)
          .where('task_id', '=', fixture.taskId)
          .execute()
      }
      const changedSource = await readTaskDueSource(fixture.taskId)
      const changedPins = [
        source.dueDateToken !== changedSource.dueDateToken ? 'due_date' : null,
        source.assignmentVersion !== changedSource.assignmentVersion ? 'assignment_version' : null,
        source.mandateVersion !== changedSource.mandateVersion ? 'mandate_version' : null,
      ].filter((pin): pin is string => pin !== null)
      expect(changedPins).toEqual([changedBusinessPin])
      await db
        .updateTable('task')
        .set({ status: 'done', updated_at: new Date('2026-09-28T12:00:10.000Z') })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.taskId)
        .execute()

      await expect(load({ presentedCauseIds: [dueCauseId] })).resolves.toEqual({
        outcome: 'none',
        causes: [],
      })
      const retired = await db
        .selectFrom('agent_session_pending_event')
        .select(['event_payload', 'processed_at'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', dueCauseId)
        .executeTakeFirstOrThrow()
      expect(retired.processed_at).toEqual(boundaryTime)
      expect(retired.event_payload[SESSION_WAKE_CAUSE_SUPERSESSION_KEY]).toMatchObject({
        reason: 'task_due_source_version_changed',
      })
    }
  )

  it.each(['other_session', 'other_run', 'wrong_step_tool', 'foreign_tenant'] as const)(
    'does not exempt a presented due cause when its final result has a %s pin',
    async (invalidPin) => {
      const dueAt = new Date('2026-09-28T11:59:00.000Z')
      await db
        .updateTable('task')
        .set({ due_date: dueAt })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.taskId)
        .execute()
      const source = await readTaskDueSource(fixture.taskId)
      const dueCauseId = await insertWakeCause({
        eventType: 'session.task_due_wake',
        availableAt: boundaryTime,
        reason: 'task.due_date',
        sourceRunId: null,
        payload: {
          task_id: fixture.taskId,
          due_date: dueAt.toISOString(),
          task_due_source: {
            schema: 'sara.task-due-source.v1',
            due_date_token: source.dueDateToken,
            assignment_version: source.assignmentVersion,
            mandate_version: source.mandateVersion,
            task_updated_at_token: source.taskUpdatedAtToken,
          },
        },
      })
      await expect(load()).resolves.toMatchObject({
        outcome: 'ready',
        causes: [{ causeId: dueCauseId }],
      })

      const resultOptions: {
        tenantId?: string
        sessionId?: string
        runId?: string
        toolKey?: string
      } = {}
      if (invalidPin === 'other_session') {
        const otherRuntime = await seedRuntime()
        resultOptions.sessionId = otherRuntime.sessionId
        resultOptions.runId = fixture.runId
      } else if (invalidPin === 'other_run') {
        resultOptions.runId = await insertAdditionalRun(fixture.sessionId)
      } else if (invalidPin === 'wrong_step_tool') {
        resultOptions.toolKey = 'task_snapshot_read'
      } else {
        resultOptions.tenantId = otherTenantId
      }
      if (invalidPin === 'foreign_tenant') {
        await runWithDatabaseTenantContext({ tenantId: otherTenantId }, () =>
          insertFinalTaskResult(fixture.taskId, resultOptions)
        )
      } else {
        await insertFinalTaskResult(fixture.taskId, resultOptions)
      }
      await db
        .updateTable('task')
        .set({ status: 'done', updated_at: new Date('2026-09-28T12:00:10.000Z') })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.taskId)
        .execute()

      await expect(load({ presentedCauseIds: [dueCauseId] })).resolves.toEqual({
        outcome: 'none',
        causes: [],
      })
      const retired = await db
        .selectFrom('agent_session_pending_event')
        .select(['event_payload', 'processed_at'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', dueCauseId)
        .executeTakeFirstOrThrow()
      expect(retired.processed_at).toEqual(boundaryTime)
      expect(retired.event_payload[SESSION_WAKE_CAUSE_SUPERSESSION_KEY]).toMatchObject({
        reason: 'task_due_source_unavailable',
      })
    }
  )

  it('stages every due cause in stable order and acknowledges only after a durable outcome', async () => {
    const laterDue = await insertWakeCause({
      availableAt: new Date('2026-09-28T11:59:00.000Z'),
      createdAt: new Date('2026-09-28T11:50:00.000Z'),
      payload: { task_snapshot_version: 9 },
    })
    const oldestDue = await insertWakeCause({
      availableAt: new Date('2026-09-28T11:58:00.000Z'),
      createdAt: new Date('2026-09-28T11:55:00.000Z'),
      eventType: 'wait.resolved',
      reason: 'wait.resolved',
      payload: { request_id: id() },
    })
    const future = await insertWakeCause({
      availableAt: new Date('2026-09-28T12:01:00.000Z'),
    })
    const specializedRows = [
      { id: id(), eventType: 'command.redirect_current_run' },
      { id: id(), eventType: 'subprocess.result.available' },
      { id: id(), eventType: 'chat.message.created' },
    ]
    await db
      .insertInto('agent_session_pending_event')
      .values(
        specializedRows.map((row) => ({
          id: row.id,
          tenant_id: tenantId,
          session_id: fixture.sessionId,
          event_type: row.eventType,
          dedupe_key: `specialized:${row.id}`,
          merge_key: null,
          event_payload: { schema: `sara.${row.eventType}.v1` },
          created_at: new Date('2026-09-28T11:57:00.000Z'),
          processed_at: null,
        }))
      )
      .execute()

    await expect(
      loadOldestDueSessionWakeCause({
        db,
        tenantId,
        sessionId: fixture.sessionId,
        now: boundaryTime,
      })
    ).resolves.toEqual({
      causeId: oldestDue,
      availableAt: new Date('2026-09-28T11:58:00.000Z'),
    })

    const result = await load()
    expect(result.outcome).toBe('ready')
    expect(result.causes.map((cause) => cause.causeId)).toEqual([oldestDue, laterDue])
    expect(buildSessionWakeCauseTranscript(result.causes)).toHaveLength(2)

    let rows = await db
      .selectFrom('agent_session_pending_event')
      .select(['id', 'processed_at', 'event_payload'])
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.sessionId)
      .execute()
    const byId = new Map(rows.map((row) => [row.id, row]))
    for (const causeId of [oldestDue, laterDue]) {
      expect(byId.get(causeId)?.processed_at).toBeNull()
      expect(byId.get(causeId)?.event_payload[SESSION_WAKE_CAUSE_APPLICATION_KEY]).toBeUndefined()
    }

    await expect(
      acknowledgeSessionWakeCausesForDurableRunOutcome({
        db,
        tenantId,
        sessionId: fixture.sessionId,
        runId: fixture.runId,
        applications: result.causes.map((cause) => ({ causeId: cause.causeId, iteration: 2 })),
        acknowledgedAt: boundaryTime,
      })
    ).resolves.toEqual({ outcome: 'not_terminal', causeIds: [] })

    await finishRun()
    await expect(
      acknowledgeSessionWakeCausesForDurableRunOutcome({
        db,
        tenantId,
        sessionId: fixture.sessionId,
        runId: fixture.runId,
        applications: result.causes.map((cause) => ({ causeId: cause.causeId, iteration: 2 })),
        acknowledgedAt: boundaryTime,
      })
    ).resolves.toEqual({ outcome: 'acknowledged', causeIds: [oldestDue, laterDue] })

    rows = await db
      .selectFrom('agent_session_pending_event')
      .select(['id', 'processed_at', 'event_payload'])
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.sessionId)
      .execute()
    const acknowledgedById = new Map(rows.map((row) => [row.id, row]))
    for (const causeId of [oldestDue, laterDue]) {
      expect(acknowledgedById.get(causeId)?.processed_at).toEqual(boundaryTime)
      expect(
        acknowledgedById.get(causeId)?.event_payload[SESSION_WAKE_CAUSE_APPLICATION_KEY]
      ).toEqual({
        run_id: fixture.runId,
        iteration: 2,
        applied_at: boundaryTime.toISOString(),
        durable_outcome: true,
      })
    }
    expect(acknowledgedById.get(future)?.processed_at).toBeNull()
    for (const specialized of specializedRows) {
      expect(acknowledgedById.get(specialized.id)?.processed_at).toBeNull()
    }
    const session = await db
      .selectFrom('agent_session')
      .select(['status', 'next_recheck_at'])
      .where('id', '=', fixture.sessionId)
      .executeTakeFirstOrThrow()
    expect(session).toMatchObject({
      status: 'completed',
      next_recheck_at: new Date('2026-09-28T12:01:00.000Z'),
    })
  })

  it('supersedes only a prior future timer wake while preserving due, unrelated, and human causes', async () => {
    await db
      .updateTable('task')
      .set({ due_date: boundaryTime })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.taskId)
      .execute()
    const currentDueSource = await readTaskDueSource(fixture.taskId)
    const currentDueCause = await insertWakeCause({
      eventType: 'session.task_due_wake',
      reason: 'task.due_date',
      sourceRunId: null,
      availableAt: boundaryTime,
      payload: {
        task_id: fixture.taskId,
        due_date: boundaryTime.toISOString(),
        task_due_source: {
          schema: 'sara.task-due-source.v1',
          due_date_token: currentDueSource.dueDateToken,
          assignment_version: currentDueSource.assignmentVersion,
          mandate_version: currentDueSource.mandateVersion,
          task_updated_at_token: currentDueSource.taskUpdatedAtToken,
        },
      },
    })
    const changedFutureDueAt = new Date('2026-09-28T12:10:00.000Z')
    await db
      .updateTable('task')
      .set({ due_date: changedFutureDueAt })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.taskId)
      .execute()
    const futureDueSource = await readTaskDueSource(fixture.taskId)
    const futureBusinessDueCause = await insertWakeCause({
      eventType: 'session.task_due_wake',
      reason: 'task.due_date',
      sourceRunId: null,
      availableAt: changedFutureDueAt,
      payload: {
        task_id: fixture.taskId,
        due_date: changedFutureDueAt.toISOString(),
        task_due_source: {
          schema: 'sara.task-due-source.v1',
          due_date_token: futureDueSource.dueDateToken,
          assignment_version: futureDueSource.assignmentVersion,
          mandate_version: futureDueSource.mandateVersion,
          task_updated_at_token: futureDueSource.taskUpdatedAtToken,
        },
      },
    })
    const priorFutureTimer = await insertWakeCause({
      eventType: 'session.timer_wake',
      reason: 'timer.recheck',
      sourceRunId: id(),
      availableAt: new Date('2026-09-28T12:05:00.000Z'),
    })
    const priorDueTimer = await insertWakeCause({
      eventType: 'session.timer_wake',
      reason: 'timer.recheck',
      sourceRunId: id(),
      availableAt: new Date('2026-09-28T11:59:00.000Z'),
    })
    const currentRunTimer = await insertWakeCause({
      eventType: 'session.timer_wake',
      reason: 'timer.recheck',
      sourceRunId: fixture.runId,
      availableAt: new Date('2026-09-28T12:07:00.000Z'),
    })
    const unrelatedWake = await insertWakeCause({
      eventType: 'ask.resolved',
      reason: 'ask.resolved',
      sourceRunId: id(),
      availableAt: new Date('2026-09-28T12:01:00.000Z'),
    })
    const humanInputId = id()
    await db
      .insertInto('agent_session_pending_event')
      .values({
        id: humanInputId,
        tenant_id: tenantId,
        session_id: fixture.sessionId,
        event_type: 'command.redirect_current_run',
        dedupe_key: `human-input:${humanInputId}`,
        merge_key: 'command.redirect_current_run',
        event_payload: { schema: 'sara.command.redirect-current-run.v1', text: 'continue' },
        created_at: new Date('2026-09-28T11:58:00.000Z'),
        processed_at: null,
      })
      .execute()

    const result = await db.transaction().execute((trx) =>
      supersedeFutureSessionTimerWakeCauses({
        db: trx,
        tenantId,
        sessionId: fixture.sessionId,
        supersedingRunId: fixture.runId,
        supersessionReason: 'task_final_result',
        supersededAt: boundaryTime,
      })
    )

    expect(result).toEqual({
      supersededCauseIds: [priorFutureTimer],
      supersededAvailableAt: [new Date('2026-09-28T12:05:00.000Z')],
      earliestRemainingCauseAt: new Date('2026-09-28T11:59:00.000Z'),
    })
    const rows = await db
      .selectFrom('agent_session_pending_event')
      .select(['id', 'processed_at', 'event_payload'])
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.sessionId)
      .execute()
    const byId = new Map(rows.map((row) => [row.id, row]))
    expect(byId.get(priorFutureTimer)?.processed_at).toEqual(boundaryTime)
    expect(byId.get(priorFutureTimer)?.event_payload[SESSION_WAKE_CAUSE_SUPERSESSION_KEY]).toEqual({
      run_id: fixture.runId,
      superseded_at: boundaryTime.toISOString(),
      reason: 'task_final_result',
    })
    for (const causeId of [
      priorDueTimer,
      currentRunTimer,
      unrelatedWake,
      humanInputId,
      currentDueCause,
      futureBusinessDueCause,
    ]) {
      expect(byId.get(causeId)?.processed_at).toBeNull()
    }

    await finishRun()
    await expect(
      acknowledgeSessionWakeCausesForDurableRunOutcome({
        db,
        tenantId,
        sessionId: fixture.sessionId,
        runId: fixture.runId,
        applications: [{ causeId: currentDueCause, iteration: 1 }],
        acknowledgedAt: boundaryTime,
      })
    ).resolves.toEqual({ outcome: 'acknowledged', causeIds: [currentDueCause] })
    const [ackedCurrentDue, retainedFutureDue] = await Promise.all([
      db
        .selectFrom('agent_session_pending_event')
        .select(['processed_at', 'event_payload'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', currentDueCause)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_pending_event')
        .select(['processed_at', 'event_payload'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', futureBusinessDueCause)
        .executeTakeFirstOrThrow(),
    ])
    expect(ackedCurrentDue.processed_at).toEqual(boundaryTime)
    expect(ackedCurrentDue.event_payload[SESSION_WAKE_CAUSE_APPLICATION_KEY]).toMatchObject({
      run_id: fixture.runId,
      iteration: 1,
      durable_outcome: true,
    })
    expect(retainedFutureDue.processed_at).toBeNull()
    expect(retainedFutureDue.event_payload.task_due_source).toMatchObject({
      due_date_token: futureDueSource.dueDateToken,
      task_updated_at_token: futureDueSource.taskUpdatedAtToken,
    })
  })

  it('replaces an older five-minute timer with a 24-hour recheck but retains an earlier human wake', async () => {
    const oldFiveMinuteWakeAt = new Date('2026-09-28T12:05:00.000Z')
    const newTwentyFourHourWakeAt = new Date('2026-09-29T12:00:00.000Z')
    const oldFiveMinuteTimer = await insertWakeCause({
      eventType: 'session.timer_wake',
      reason: 'timer.recheck',
      sourceRunId: id(),
      availableAt: oldFiveMinuteWakeAt,
    })
    await db
      .updateTable('agent_session')
      .set({ next_recheck_at: oldFiveMinuteWakeAt })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.sessionId)
      .execute()

    const first = await db.transaction().execute(async (trx) => {
      const supersession = await supersedeFutureSessionTimerWakeCauses({
        db: trx,
        tenantId,
        sessionId: fixture.sessionId,
        supersedingRunId: fixture.runId,
        supersededAt: boundaryTime,
      })
      const nextRecheckAt = nextSessionWakeAtAfterTimerSupersession({
        currentNextRecheckAt: oldFiveMinuteWakeAt,
        requestedNextRecheckAt: newTwentyFourHourWakeAt,
        supersededAvailableAt: supersession.supersededAvailableAt,
        earliestRemainingCauseAt: supersession.earliestRemainingCauseAt,
      })
      await trx
        .updateTable('agent_session')
        .set({ next_recheck_at: nextRecheckAt })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.sessionId)
        .execute()
      await updateSessionState({ tenantId: tenantId,
        db: trx,
        sessionId: fixture.sessionId,
        runId: fixture.runId,
        status: 'yielding',
        decisionState: 'needs_follow_up',
        awaitingInput: false,
        nextRecheckAt,
        lastForcedYieldReason: 'scheduled_recheck',
        promptHash: null,
        lastTaskSnapshotHash: null,
        lastTaskSnapshotAt: null,
        activeRunId: fixture.runId,
      })
      return { supersession, nextRecheckAt }
    })
    expect(first.supersession.supersededCauseIds).toEqual([oldFiveMinuteTimer])
    expect(first.nextRecheckAt).toEqual(newTwentyFourHourWakeAt)

    const supersededTimer = await db
      .selectFrom('agent_session_pending_event')
      .select(['processed_at', 'event_payload'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', oldFiveMinuteTimer)
      .executeTakeFirstOrThrow()
    expect(supersededTimer.processed_at).toEqual(boundaryTime)
    expect(supersededTimer.event_payload[SESSION_WAKE_CAUSE_SUPERSESSION_KEY]).toMatchObject({
      run_id: fixture.runId,
      reason: 'newer_timer_recheck',
    })
    let session = await db
      .selectFrom('agent_session')
      .select('next_recheck_at')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.sessionId)
      .executeTakeFirstOrThrow()
    expect(session.next_recheck_at).toEqual(newTwentyFourHourWakeAt)

    const laterTimer = await insertWakeCause({
      eventType: 'session.timer_wake',
      reason: 'timer.recheck',
      sourceRunId: id(),
      availableAt: new Date('2026-10-01T12:00:00.000Z'),
    })
    const humanWakeAt = new Date('2026-09-28T12:02:00.000Z')
    const humanWake = await insertWakeCause({
      eventType: 'ask.resolved',
      reason: 'ask.resolved',
      sourceRunId: null,
      availableAt: humanWakeAt,
    })
    await db
      .updateTable('agent_session')
      .set({ next_recheck_at: humanWakeAt })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.sessionId)
      .execute()

    const humanPreserving = await db.transaction().execute(async (trx) => {
      const supersession = await supersedeFutureSessionTimerWakeCauses({
        db: trx,
        tenantId,
        sessionId: fixture.sessionId,
        supersedingRunId: fixture.runId,
        supersededAt: boundaryTime,
      })
      const nextRecheckAt = nextSessionWakeAtAfterTimerSupersession({
        currentNextRecheckAt: humanWakeAt,
        requestedNextRecheckAt: new Date('2026-10-02T12:00:00.000Z'),
        supersededAvailableAt: supersession.supersededAvailableAt,
        earliestRemainingCauseAt: supersession.earliestRemainingCauseAt,
      })
      return { supersession, nextRecheckAt }
    })
    expect(humanPreserving.supersession.supersededCauseIds).toEqual([laterTimer])
    expect(humanPreserving.nextRecheckAt).toEqual(humanWakeAt)
    const preservedHumanWake = await db
      .selectFrom('agent_session_pending_event')
      .select('processed_at')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', humanWake)
      .executeTakeFirstOrThrow()
    expect(preservedHumanWake.processed_at).toBeNull()
    session = await db
      .selectFrom('agent_session')
      .select('next_recheck_at')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.sessionId)
      .executeTakeFirstOrThrow()
    expect(session.next_recheck_at).toEqual(humanWakeAt)
  })

  it('replays an unacknowledged staged cause after a crash and includes later arrivals', async () => {
    const first = await insertWakeCause({ availableAt: boundaryTime })
    await expect(load()).resolves.toMatchObject({
      outcome: 'ready',
      causes: [{ causeId: first }],
    })

    const second = await insertWakeCause({ availableAt: boundaryTime })
    const replay = await load()
    const stableOrder = [first, second].sort((left, right) => left.localeCompare(right))
    expect(replay).toMatchObject({
      outcome: 'ready',
      causes: stableOrder.map((causeId) => ({ causeId })),
    })
    const pending = await db
      .selectFrom('agent_session_pending_event')
      .select(['id', 'processed_at'])
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', fixture.sessionId)
      .where('id', 'in', [first, second])
      .execute()
    expect(pending).toHaveLength(2)
    expect(pending.every((row) => row.processed_at === null)).toBe(true)
  })

  it('keeps all causes pending when tenant, active run, owner or lease generation is stale', async () => {
    const causeId = await insertWakeCause({ availableAt: boundaryTime })

    await expect(load({ tenantId: otherTenantId })).resolves.toEqual({
      outcome: 'fenced',
      causes: [],
    })
    await expect(load({ runId: id() })).resolves.toEqual({ outcome: 'fenced', causes: [] })
    await expect(load({ leaseOwner: `stale-${id()}` })).resolves.toEqual({
      outcome: 'fenced',
      causes: [],
    })
    await expect(load({ leaseGeneration: fixture.leaseGeneration + 1 })).resolves.toEqual({
      outcome: 'fenced',
      causes: [],
    })

    const row = await db
      .selectFrom('agent_session_pending_event')
      .select('processed_at')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', causeId)
      .executeTakeFirstOrThrow()
    expect(row.processed_at).toBeNull()
  })

  it('blocks terminalization only for due causes not already presented by this run', async () => {
    await insertWakeCause({ availableAt: new Date('2026-09-28T12:01:00.000Z') })
    let terminalCalls = 0
    const terminalize = async () => {
      terminalCalls += 1
      return 'terminal'
    }
    const terminalParams = {
      db,
      tenantId,
      sessionId: fixture.sessionId,
      runId: fixture.runId,
      runLeaseOwner: fixture.leaseOwner,
      runLeaseGeneration: fixture.leaseGeneration,
      now: () => boundaryTime,
      terminalize,
    }

    await expect(withPendingRunInputTerminalFence(terminalParams)).resolves.toEqual({
      outcome: 'terminalized',
      value: 'terminal',
    })
    const due = await insertWakeCause({ availableAt: new Date('2026-09-28T11:59:59.000Z') })
    await expect(withPendingRunInputTerminalFence(terminalParams)).resolves.toEqual({
      outcome: 'pending_input',
    })
    await expect(
      withPendingRunInputTerminalFence({ ...terminalParams, presentedWakeCauseIds: [due] })
    ).resolves.toEqual({ outcome: 'terminalized', value: 'terminal' })
    expect(terminalCalls).toBe(2)
  })

  it('fails closed when an allowlisted marker mismatches its row authority', async () => {
    const causeId = id()
    await db
      .insertInto('agent_session_pending_event')
      .values({
        id: causeId,
        tenant_id: tenantId,
        session_id: fixture.sessionId,
        event_type: 'task.snapshot.changed',
        dedupe_key: `bad:${causeId}`,
        merge_key: null,
        event_payload: withSessionWakeCause(
          {},
          {
            causeId: id(),
            tenantId,
            sessionId: fixture.sessionId,
            sourceRunId: fixture.runId,
            reason: 'task.snapshot.changed',
            availableAt: boundaryTime,
          }
        ),
        created_at: boundaryTime,
        processed_at: null,
      })
      .execute()

    await expect(load()).rejects.toThrow('mismatched authority fields')
    const row = await db
      .selectFrom('agent_session_pending_event')
      .select('processed_at')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', causeId)
      .executeTakeFirstOrThrow()
    expect(row.processed_at).toBeNull()
  })

  it('keeps a non-abortive failed session runnable with its earliest pending wake cause', async () => {
    const wakeAt = new Date('2026-09-28T11:59:00.000Z')
    await insertWakeCause({ availableAt: wakeAt })

    await finishRun('failed')

    const session = await db
      .selectFrom('agent_session')
      .select(['status', 'decision_state', 'next_recheck_at'])
      .where('id', '=', fixture.sessionId)
      .executeTakeFirstOrThrow()
    expect(session).toEqual({
      status: 'yielding',
      decision_state: 'wake_successor_pending',
      next_recheck_at: wakeAt,
    })
    const due = await loadDueSessions(db as never, { tenantId, limit: 50 })
    expect(due.map((candidate) => candidate.id)).toContain(fixture.sessionId)
  })

  it.each(['deleted', 'done', 'cancelled', 'missing'] as const)(
    'retires %s Task due/timer causes before a future recheck without queueing a run',
    async (retirement) => {
      const futureAt = new Date(Date.now() + 24 * 60 * 60 * 1_000)
      const active = await seedRuntime()
      await db
        .updateTable('agent_session')
        .set({ next_recheck_at: futureAt })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', active.sessionId)
        .execute()
      const dueCause = await insertWakeCause({
        eventType: 'session.task_due_wake',
        availableAt: futureAt,
        reason: 'task.due_date',
      })
      const timerCause = await insertWakeCause({
        eventType: 'session.timer_wake',
        availableAt: futureAt,
        reason: 'scheduled_recheck',
      })
      const independentCause = await insertWakeCause({
        eventType: 'subprocess.result.available',
        availableAt: futureAt,
      })
      await db
        .updateTable('agent_session')
        .set({ status: retirement === 'done' ? 'done' : 'yielding', next_recheck_at: futureAt })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', fixture.sessionId)
        .execute()
      if (retirement === 'missing') {
        await db
          .deleteFrom('task')
          .where('tenant_id', '=', tenantId)
          .where('id', '=', fixture.taskId)
          .execute()
      } else {
        await db
          .updateTable('task')
          .set(retirement === 'deleted' ? { deleted_at: new Date() } : { status: retirement })
          .where('tenant_id', '=', tenantId)
          .where('id', '=', fixture.taskId)
          .execute()
      }

      // An unrelated tenant's orphan must not be retired by this tenant's bounded page.
      const foreignSessionId = id()
      const foreignCauseId = id()
      await db
        .insertInto('agent_session')
        .values({
          id: foreignSessionId,
          tenant_id: otherTenantId,
          session_type: 'task',
          source_entity_type: 'task',
          source_entity_id: id(),
          agent_id: otherAgentId,
          agent_loop_version: 'canonical',
          status: 'yielding',
          next_recheck_at: futureAt,
        } as never)
        .execute()
      await db
        .insertInto('agent_session_pending_event')
        .values({
          id: foreignCauseId,
          tenant_id: otherTenantId,
          session_id: foreignSessionId,
          event_type: 'session.timer_wake',
          dedupe_key: foreignCauseId,
          merge_key: null,
          event_payload: {},
          created_at: new Date(),
          processed_at: null,
        })
        .execute()

      const runtimeDb = createTenantContextTestDb()
      scheduledQueue.add.mockClear()
      scheduledQueue.getJob.mockClear()
      try {
        const identity = await sql<{ runtime_role: string }>`
          select current_user as runtime_role
        `.execute(runtimeDb)
        expect(identity.rows[0]?.runtime_role).toBe('sara_app')
        const foreignRead = await runWithDatabaseTenantContext(
          { tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false },
          () =>
            runtimeDb
              .selectFrom('agent_session')
              .select('id')
              .where('tenant_id', '=', otherTenantId)
              .where('id', '=', foreignSessionId)
              .executeTakeFirst()
        )
        expect(foreignRead).toBeUndefined()
        const candidates = await runWithDatabaseTenantContext(
          { tenantId: null, userId: null, tenantRole: 'platform_worker', isPlatformAdmin: true },
          () => loadDueSessions(runtimeDb as never, { tenantId, limit: 50 }, { configured: false })
        )
        const candidate = candidates.find((row) => row.id === fixture.sessionId)
        expect(candidate).toBeDefined()
        expect(candidates.some((row) => row.id === foreignSessionId)).toBe(false)
        expect(candidates.some((row) => row.id === active.sessionId)).toBe(false)
        if (!candidate) throw new Error('Future retired-source session was not discovered')
        const result = await enqueueDueSession({
          db: runtimeDb as never,
          session: candidate,
          releaseSha: 'e'.repeat(40),
        })
        expect(result.dispatched).toBe(false)
        expect(scheduledQueue.add).not.toHaveBeenCalled()
        expect(scheduledQueue.getJob).not.toHaveBeenCalled()

        const session = await db
          .selectFrom('agent_session')
          .select('next_recheck_at')
          .where('tenant_id', '=', tenantId)
          .where('id', '=', fixture.sessionId)
          .executeTakeFirstOrThrow()
        expect(session.next_recheck_at).toBeNull()
        const causes = await db
          .selectFrom('agent_session_pending_event')
          .select(['id', 'processed_at'])
          .where('tenant_id', '=', tenantId)
          .where('session_id', '=', fixture.sessionId)
          .execute()
        const byId = new Map(causes.map((cause) => [cause.id, cause.processed_at]))
        expect(byId.get(dueCause)).toBeInstanceOf(Date)
        expect(byId.get(timerCause)).toEqual(byId.get(dueCause))
        expect(byId.get(independentCause)).toBeNull()
        const foreignCause = await db
          .selectFrom('agent_session_pending_event')
          .select('processed_at')
          .where('tenant_id', '=', otherTenantId)
          .where('id', '=', foreignCauseId)
          .executeTakeFirstOrThrow()
        expect(foreignCause.processed_at).toBeNull()
        const activeSession = await db
          .selectFrom('agent_session')
          .select('next_recheck_at')
          .where('tenant_id', '=', tenantId)
          .where('id', '=', active.sessionId)
          .executeTakeFirstOrThrow()
        expect(activeSession.next_recheck_at).toEqual(futureAt)
        const runs = await db
          .selectFrom('agent_session_run')
          .select('id')
          .where('tenant_id', '=', tenantId)
          .where('session_id', '=', fixture.sessionId)
          .execute()
        expect(runs.map((run) => run.id)).toEqual([fixture.runId])

        const repeated = await runWithDatabaseTenantContext(
          { tenantId: null, userId: null, tenantRole: 'platform_worker', isPlatformAdmin: true },
          () => loadDueSessions(runtimeDb as never, { tenantId, limit: 50 }, { configured: false })
        )
        expect(repeated.some((row) => row.id === fixture.sessionId)).toBe(false)
      } finally {
        await runtimeDb.destroy()
      }
    }
  )

  it('parks the final-result timer after a proven self status move without hiding an earlier human edit under sara_app', async () => {
    const finalAt = new Date('2026-09-28T12:00:08.000Z')
    const humanAt = new Date('2026-09-28T12:00:09.000Z')
    const moveAt = new Date('2026-09-28T12:00:10.000Z')
    const stepId = id()
    const activityId = id()
    await db
      .updateTable('task')
      .set({ status: 'review', updated_at: moveAt })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.taskId)
      .execute()
    await db
      .insertInto('task_result')
      .values({
        id: id(),
        tenant_id: tenantId,
        task_id: fixture.taskId,
        result_type: 'text',
        title: 'Final due result',
        content: 'Exactly one completed due action.',
        content_json: null,
        metadata_json: {},
        status: 'final',
        created_by_agent_id: agentId,
        // Reproduce the live result shape; runtime lineage pins were absent.
        agent_session_id: null,
        agent_session_run_id: null,
        agent_session_step_id: null,
        created_at: finalAt,
        updated_at: finalAt,
      })
      .execute()
    await db
      .insertInto('agent_session_step')
      .values({
        id: stepId,
        tenant_id: tenantId,
        session_id: fixture.sessionId,
        run_id: fixture.runId,
        step_index: 1,
        tool_call_id: `self-move-${stepId}`,
        tool_key: 'task_status_move',
        handler_kind: 'tool',
        input_json: { task_ids: [fixture.taskId], status: 'review' },
        normalized_input_json: { task_ids: [fixture.taskId], status: 'review' },
        result_json: {},
        result_status: 'success',
        latency_ms: 2_500,
        error_json: null,
        checkpoint_json: null,
        status: 'completed',
        started_at: new Date('2026-09-28T12:00:09.500Z'),
        completed_at: new Date('2026-09-28T12:00:12.000Z'),
        created_at: moveAt,
      })
      .execute()
    async function insertTaskRevision(input: {
      activityId: string
      actorType: 'user' | 'ai_employee'
      actorId: string
      at: Date
      field: 'status' | 'title'
    }) {
      await db
        .insertInto('audit_activity')
        .values({
          id: input.activityId,
          tenant_id: tenantId,
          trace_id: id(),
          actor_type: input.actorType,
          actor_id: input.actorId,
          source: input.actorType === 'ai_employee' ? 'canonical-agent' : 'owner-task-ui',
          action: 'update',
          status: 'success',
          entity_type: 'task',
          entity_id: fixture.taskId,
          created_at: input.at,
        })
        .execute()
      await db
        .insertInto('audit_revisions')
        .values({
          id: id(),
          tenant_id: tenantId,
          activity_id: input.activityId,
          activity_created_at: input.at,
          table_name: 'task',
          record_pk: fixture.taskId,
          op: 'U',
          patch: { [input.field]: input.field === 'status' ? 'review' : 'Owner clarification' },
          before: { [input.field]: input.field === 'status' ? 'in_progress' : 'Original title' },
          after: { [input.field]: input.field === 'status' ? 'review' : 'Owner clarification' },
          changed_fields: [input.field, 'updated_at'],
          created_at: input.at,
        })
        .execute()
    }
    await insertTaskRevision({
      activityId,
      actorType: 'ai_employee',
      actorId: agentId,
      at: moveAt,
      field: 'status',
    })
    const runtimeDb = createTenantContextTestDb()
    const context = { tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false }
    const finalGuard = () =>
      runWithDatabaseTenantContext(context, () =>
        hasFinalTaskResultWithoutNewInput({
          db: runtimeDb,
          tenantId,
          taskId: fixture.taskId,
          sessionId: fixture.sessionId,
        })
      )
    try {
      const identity = await sql<{
        runtime_role: string
      }>`select current_user as runtime_role`.execute(runtimeDb)
      expect(identity.rows[0]?.runtime_role).toBe('sara_app')
      const privacyAuthors = await runWithDatabaseTenantContext(context, () =>
        loadTaskHumanAuthors(runtimeDb, tenantId, fixture.taskId, finalAt)
      )
      expect(privacyAuthors).toEqual([{ userId: agentId, at: moveAt, kind: 'change' }])
      // The guard runs before finalization writes run.finished_at; it must work at this seam too.
      expect(await finalGuard()).toBe(true)
      await db
        .updateTable('agent_session_run')
        .set({ finished_at: new Date('2026-09-28T12:00:20.000Z'), stop_reason: 'final' })
        .where('id', '=', fixture.runId)
        .where('tenant_id', '=', tenantId)
        .execute()
      await db
        .updateTable('agent_session')
        .set({ status: 'yielding', lock_status: 'idle', active_run_id: null })
        .where('id', '=', fixture.sessionId)
        .where('tenant_id', '=', tenantId)
        .execute()
      const timerCause = await insertWakeCause({
        eventType: 'session.timer_wake',
        reason: 'timer.recheck',
        availableAt: boundaryTime,
      })
      const candidates = await runWithDatabaseTenantContext(
        { tenantId: null, userId: null, tenantRole: 'platform_worker', isPlatformAdmin: true },
        () => loadDueSessions(runtimeDb as never, { tenantId, limit: 100 }, { configured: false })
      )
      const candidate = candidates.find((row) => row.id === fixture.sessionId)
      expect(candidate).toBeDefined()
      if (!candidate) throw new Error('Final-result timer fixture was not discovered')
      scheduledQueue.add.mockClear()
      const outcome = await enqueueDueSession({
        db: runtimeDb as never,
        session: candidate,
        releaseSha: 'e'.repeat(40),
      })
      expect(outcome.dispatched).toBe(false)
      expect(scheduledQueue.add).not.toHaveBeenCalled()
      const retired = await db
        .selectFrom('agent_session')
        .select('next_recheck_at')
        .where('id', '=', fixture.sessionId)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirstOrThrow()
      expect(retired.next_recheck_at).toBeNull()
      const timer = await db
        .selectFrom('agent_session_pending_event')
        .select('processed_at')
        .where('id', '=', timerCause)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirstOrThrow()
      expect(timer.processed_at).toBeInstanceOf(Date)
      // A real earlier human edit is not erased by the later self status move.
      await insertTaskRevision({
        activityId: id(),
        actorType: 'user',
        actorId: id(),
        at: humanAt,
        field: 'title',
      })
      expect(await finalGuard()).toBe(false)
      const foreignRead = await runWithDatabaseTenantContext(context, () =>
        runtimeDb.selectFrom('task').select('id').where('tenant_id', '=', otherTenantId).execute()
      )
      expect(foreignRead).toEqual([])
    } finally {
      await runtimeDb.destroy()
    }
  })

  it('preserves an earlier legacy schedule through terminalization and acknowledgement', async () => {
    const legacyRecheckAt = new Date('2026-09-28T11:30:00.000Z')
    const causeId = await insertWakeCause({ availableAt: new Date('2026-09-28T11:59:00.000Z') })
    await db
      .updateTable('agent_session')
      .set({ next_recheck_at: legacyRecheckAt })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.sessionId)
      .execute()
    await expect(load()).resolves.toMatchObject({ outcome: 'ready', causes: [{ causeId }] })

    await finishRun()
    await acknowledgeSessionWakeCausesForDurableRunOutcome({
      db,
      tenantId,
      sessionId: fixture.sessionId,
      runId: fixture.runId,
      applications: [{ causeId, iteration: 2 }],
      acknowledgedAt: boundaryTime,
    })

    const session = await db
      .selectFrom('agent_session')
      .select(['status', 'next_recheck_at'])
      .where('id', '=', fixture.sessionId)
      .executeTakeFirstOrThrow()
    expect(session).toEqual({ status: 'completed', next_recheck_at: legacyRecheckAt })
  })

  it('acknowledges a durably completed chat-style run after lifecycle clears active_run_id', async () => {
    const due = await insertWakeCause({ availableAt: new Date('2026-09-28T11:59:00.000Z') })
    const futureAt = new Date('2026-09-28T12:05:00.000Z')
    await insertWakeCause({ availableAt: futureAt })
    await expect(load()).resolves.toMatchObject({ outcome: 'ready', causes: [{ causeId: due }] })
    await finishRun()
    await db
      .updateTable('agent_session')
      .set({ active_run_id: null, next_recheck_at: null })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.sessionId)
      .execute()

    await expect(
      acknowledgeSessionWakeCausesForDurableRunOutcome({
        db,
        tenantId,
        sessionId: fixture.sessionId,
        runId: fixture.runId,
        applications: [{ causeId: due, iteration: 2 }],
        acknowledgedAt: boundaryTime,
      })
    ).resolves.toEqual({ outcome: 'acknowledged', causeIds: [due] })

    const session = await db
      .selectFrom('agent_session')
      .select(['status', 'active_run_id', 'next_recheck_at'])
      .where('id', '=', fixture.sessionId)
      .executeTakeFirstOrThrow()
    expect(session).toEqual({
      status: 'completed',
      active_run_id: null,
      next_recheck_at: futureAt,
    })
  })

  it('does not let an older completed run acknowledge after a newer session run exists', async () => {
    const causeId = await insertWakeCause({ availableAt: boundaryTime })
    await expect(load()).resolves.toMatchObject({ outcome: 'ready', causes: [{ causeId }] })
    await finishRun()
    await db
      .updateTable('agent_session')
      .set({ active_run_id: null })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', fixture.sessionId)
      .execute()
    const newerRunId = id()
    const newerAt = new Date('2026-09-28T12:01:00.000Z')
    await db
      .insertInto('agent_session_run')
      .values({
        id: newerRunId,
        session_id: fixture.sessionId,
        tenant_id: tenantId,
        run_type: 'scheduled_recheck',
        execution_mode: 'native',
        agent_loop_version: 'canonical',
        cumulative_prompt_tokens: 0,
        cumulative_completion_tokens: 0,
        executed_action_count: 0,
        started_at: newerAt,
        finished_at: newerAt,
        created_at: newerAt,
        updated_at: newerAt,
      } as never)
      .execute()

    await expect(
      acknowledgeSessionWakeCausesForDurableRunOutcome({
        db,
        tenantId,
        sessionId: fixture.sessionId,
        runId: fixture.runId,
        applications: [{ causeId, iteration: 2 }],
        acknowledgedAt: newerAt,
      })
    ).resolves.toEqual({ outcome: 'fenced', causeIds: [] })
    const cause = await db
      .selectFrom('agent_session_pending_event')
      .select('processed_at')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', causeId)
      .executeTakeFirstOrThrow()
    expect(cause.processed_at).toBeNull()
  })

  it('keeps cancellation abortive even when a wake marker remains pending', async () => {
    await insertWakeCause({ availableAt: boundaryTime })
    await updateSessionState({ tenantId: tenantId,
      db,
      sessionId: fixture.sessionId,
      runId: fixture.runId,
      status: 'cancelled',
      decisionState: 'cancelled_by_user',
      awaitingInput: false,
      nextRecheckAt: null,
      lastForcedYieldReason: 'cancelled_by_user',
      promptHash: null,
      lastTaskSnapshotHash: null,
      lastTaskSnapshotAt: null,
      activeRunId: null,
    })
    const session = await db
      .selectFrom('agent_session')
      .select(['status', 'next_recheck_at'])
      .where('id', '=', fixture.sessionId)
      .executeTakeFirstOrThrow()
    expect(session).toEqual({ status: 'cancelled', next_recheck_at: null })
  })

  it('loads generic wake causes before task-only input and acks only from durable resultStatus', () => {
    const loopSource = readFileSync(join(__dirname, 'loop.ts'), 'utf8')
    const inboxSource = readFileSync(join(__dirname, 'SessionWakeInbox.ts'), 'utf8')
    const boundary = loopSource.indexOf('const applyRedirectsAtIterationBoundary')
    const wakeConsumption = loopSource.indexOf('await loadDueSessionWakeCausesForRun({', boundary)
    const taskOnlyGuard = loopSource.indexOf("if (sourceRuntime.sourceType !== 'task')", boundary)
    const subprocessConsumption = loopSource.indexOf(
      'await consumeSubprocessResultPendingInputs({',
      boundary
    )

    expect(boundary).toBeGreaterThan(-1)
    expect(wakeConsumption).toBeGreaterThan(boundary)
    expect(loopSource.slice(wakeConsumption, taskOnlyGuard)).toContain(
      'presentedCauseIds: [...stagedSessionWakeCauseApplications.keys()]'
    )
    expect(taskOnlyGuard).toBeGreaterThan(wakeConsumption)
    expect(subprocessConsumption).toBeGreaterThan(taskOnlyGuard)

    const resultStatus = loopSource.indexOf('const resultStatus = async')
    const wakeAcknowledgement = loopSource.indexOf(
      'await acknowledgeSessionWakeCausesForDurableRunOutcome({',
      resultStatus
    )
    expect(wakeAcknowledgement).toBeGreaterThan(resultStatus)
    const durableAckGate = loopSource.slice(resultStatus, wakeAcknowledgement).replace(/\s+/g, ' ')
    expect(durableAckGate).toContain(
      "(status === 'completed' || status === 'yielded' || (status === 'failed' && (errorCode === REPEATED_NON_RETRYABLE_TOOL_FAILURE_ERROR_CODE || errorCode === PRINCIPAL_MAIL_OUTPUT_BLOCKED_ERROR_CODE))) && stagedSessionWakeCauseApplications.size > 0"
    )
    expect(inboxSource).toContain(".select('last_agent_run_id')")
    expect(inboxSource).toContain('thread?.last_agent_run_id !== params.runId')
  })

  it('keeps completed scheduled sessions eligible for the due loader and canonical bootstrap', async () => {
    const wakeAt = new Date('2026-09-28T11:59:00.000Z')
    await insertWakeCause({ availableAt: wakeAt })
    await finishRun()

    const due = await loadDueSessions(db as never, { tenantId, limit: 50 })
    expect(due).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: fixture.sessionId })])
    )

    const lifecycleSource = readFileSync(join(__dirname, 'loopLifecycle.ts'), 'utf8')
    const terminalPredicate = lifecycleSource.slice(
      lifecycleSource.indexOf('function isTerminalChatSessionRecord'),
      lifecycleSource.indexOf('export function disabledAssistantRunIdsFromChatContext')
    )
    expect(terminalPredicate).not.toContain("session.status === 'completed'")
    const reusableExistingStart = lifecycleSource.indexOf('const reusableExisting =')
    const reentryGuard = lifecycleSource.indexOf(
      'if (input.scheduledWakeClaim',
      reusableExistingStart
    )
    expect(reusableExistingStart).toBeGreaterThan(-1)
    expect(reentryGuard).toBeGreaterThan(reusableExistingStart)
    const reusableExisting = lifecycleSource
      .slice(reusableExistingStart, reentryGuard)
      .replace(/\s+/g, ' ')
    expect(reusableExisting).toContain(
      "existing && (sourceRuntime.sourceType === 'chat' || !isTerminalChatSessionRecord(existing) || reenterFailedTaskSession) ? existing : null"
    )
  })
})
