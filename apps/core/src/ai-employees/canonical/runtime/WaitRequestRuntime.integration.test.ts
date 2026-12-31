import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import type { Database } from '../../../config/database'
import { createTestDb, ensureTenant, id } from '../../../tests/heartbeat/test-fixtures'
import { processDueAgentSessionWaits } from './WaitRequestRuntime'
import { WaitRequestService, type OpenedWaitRequest } from './WaitRequestService'
import { processDueSubprocessResultDeliveries } from '../subprocess/resultDelivery'
import { SubprocessResultPersistenceService } from '../subprocess/resultPersistence'

const tenantId = id()
const agentId = id()
const hatId = id()

describe('runtime-reentry wait sweep', () => {
  let db: Kysely<Database>
  let waits: WaitRequestService
  let durabilityActivationBefore: string | undefined

  async function createSession(
    input: { tenantId?: string; agentId?: string } = {}
  ): Promise<string> {
    const sessionId = id()
    await db
      .insertInto('agent_session')
      .values({
        id: sessionId,
        tenant_id: input.tenantId ?? tenantId,
        session_type: 'task',
        source_entity_type: 'task',
        source_entity_id: id(),
        agent_id: input.agentId ?? agentId,
        agent_loop_version: 'canonical',
        status: 'yielding',
        decision_state: 'waiting_for_ai',
        awaiting_input: false,
        lock_status: 'idle',
        session_version: 1,
        active_run_id: null,
        next_recheck_at: null,
        cumulative_prompt_tokens: 0,
        cumulative_completion_tokens: 0,
        compaction_generation: 0,
        consecutive_failures: 0,
        created_at: new Date(),
        updated_at: new Date(),
      } as any)
      .execute()
    return sessionId
  }

  async function openWait(
    sessionId: string,
    input: Parameters<WaitRequestService['openWait']>[0]
  ): Promise<OpenedWaitRequest> {
    const opened = await waits.openWait({
      ...input,
      refs: { ...input.refs, tenantId, sessionId },
    })
    expect(opened.outcome).toBe('opened')
    if (opened.outcome !== 'opened') throw new Error('wait did not open')
    return opened.wait
  }

  beforeAll(async () => {
    durabilityActivationBefore = process.env.AGENT_RUNTIME_DURABILITY_ENABLED
    process.env.AGENT_RUNTIME_DURABILITY_ENABLED = '1'
    db = createTestDb()
    waits = new WaitRequestService(db)
    await ensureTenant(db, tenantId)
    await db
      .insertInto('hats')
      .values({
        id: hatId,
        tenant_id: tenantId,
        name: 'P07 runtime wait fixture',
        description: 'Fixture for dependency readiness.',
        links: {},
        icon: 'test',
        color: '#005f5b',
        sort_order: 1,
        prompt_fragment: null,
        is_default: false,
        is_system: false,
        created_at: new Date(),
        updated_at: new Date(),
      } as any)
      .execute()
    await db
      .insertInto('agent')
      .values({
        id: agentId,
        tenant_id: tenantId,
        name: 'p07-runtime-wait',
        display_name: 'P07 Runtime Wait',
        agent_key: `p07-runtime-wait-${agentId.slice(0, 8)}`,
        role: 'project',
        capabilities: {},
        active_projects: [],
        status: 'active',
        created_by: 'system',
        created_at: new Date(),
        updated_at: new Date(),
      } as any)
      .execute()
  })

  beforeEach(async () => {
    await db.deleteFrom('agent_session_pending_event').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('agent_session_event').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('agent_session_wait').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('agent_session').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('task_subtask').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('task').where('tenant_id', '=', tenantId).execute()
  })

  afterAll(async () => {
    if (!db) return
    await db.deleteFrom('agent_session_pending_event').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('agent_session_event').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('agent_session_wait').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('agent_session').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('task_subtask').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('task').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('agent').where('id', '=', agentId).execute()
    await db.deleteFrom('hats').where('id', '=', hatId).execute()
    await db.deleteFrom('tenant').where('id', '=', tenantId).execute()
    await db.destroy()
    if (durabilityActivationBefore === undefined) {
      delete process.env.AGENT_RUNTIME_DURABILITY_ENABLED
    } else {
      process.env.AGENT_RUNTIME_DURABILITY_ENABLED = durabilityActivationBefore
    }
  })

  it('resolves due timers and expires deadlines before handing sessions to normal dispatch', async () => {
    const now = new Date()
    const timerSessionId = await createSession()
    const expiredSessionId = await createSession()
    const futureSessionId = await createSession()
    const timer = await openWait(timerSessionId, {
      kind: 'timer',
      refs: { tenantId, sessionId: timerSessionId },
      payload: { reason: 'scheduled_recheck' },
      wakeAt: new Date(now.getTime() - 1_000),
    })
    const expired = await openWait(expiredSessionId, {
      kind: 'dependency',
      refs: { tenantId, sessionId: expiredSessionId },
      payload: { reason: 'deadline proof' },
      deadlineAt: new Date(now.getTime() - 1_000),
    })
    const future = await openWait(futureSessionId, {
      kind: 'timer',
      refs: { tenantId, sessionId: futureSessionId },
      payload: { reason: 'not yet' },
      wakeAt: new Date(now.getTime() + 60_000),
    })
    const earlierRecheck = new Date(now.getTime() - 60_000)
    await db
      .updateTable('agent_session')
      .set({ next_recheck_at: earlierRecheck })
      .where('id', '=', timerSessionId)
      .execute()

    const result = await processDueAgentSessionWaits(db, { tenantId, now })
    expect(result).toMatchObject({
      timersResolved: 1,
      dependenciesResolved: 0,
      expired: 1,
      sessionsWoken: 2,
    })

    const stored = await db
      .selectFrom('agent_session_wait')
      .select(['request_id', 'status'])
      .where('request_id', 'in', [timer.requestId, expired.requestId, future.requestId])
      .execute()
    expect(Object.fromEntries(stored.map((row) => [row.request_id, row.status]))).toEqual({
      [timer.requestId]: 'resolved',
      [expired.requestId]: 'expired',
      [future.requestId]: 'open',
    })

    const woken = await db
      .selectFrom('agent_session')
      .select(['id', 'status', 'lock_status', 'next_recheck_at'])
      .where('id', 'in', [timerSessionId, expiredSessionId, futureSessionId])
      .execute()
    const byId = Object.fromEntries(woken.map((row) => [row.id, row]))
    expect(byId[timerSessionId]).toMatchObject({ status: 'active', lock_status: 'idle' })
    expect(byId[timerSessionId].next_recheck_at).toEqual(earlierRecheck)
    expect(byId[expiredSessionId]).toMatchObject({ status: 'active', lock_status: 'idle' })
    expect(byId[expiredSessionId].next_recheck_at).not.toBeNull()
    expect(byId[futureSessionId].next_recheck_at).toBeNull()

    const pending = await db
      .selectFrom('agent_session_pending_event')
      .select(['id', 'session_id', 'event_type', 'event_payload'])
      .where('tenant_id', '=', tenantId)
      .execute()
    expect(pending).toHaveLength(2)
    expect(pending.find((row) => row.session_id === timerSessionId)?.event_payload).toMatchObject({
      request_id: timer.requestId,
      kind: 'timer',
      outcome: 'timer_fired',
      session_wake_cause: {
        schema: 'sara.session-wake-cause.v1',
        tenant_id: tenantId,
        session_id: timerSessionId,
        source_run_id: null,
        reason: 'wait.resolved',
        available_at: now.toISOString(),
      },
    })
    const timerPending = pending.find((row) => row.session_id === timerSessionId)
    expect((timerPending?.event_payload as any).session_wake_cause.cause_id).toBe(timerPending?.id)
    expect(pending.find((row) => row.session_id === expiredSessionId)?.event_payload).toMatchObject(
      {
        request_id: expired.requestId,
        kind: 'dependency',
        error_code: 'WAIT_DEADLINE_EXCEEDED',
        retryable: false,
        session_wake_cause: {
          schema: 'sara.session-wake-cause.v1',
          tenant_id: tenantId,
          session_id: expiredSessionId,
          source_run_id: null,
          reason: 'wait.expired',
          available_at: now.toISOString(),
        },
      }
    )
  })

  it('resolves only terminal dependencies and carries their typed outcome into the next wake', async () => {
    const doneTaskId = id()
    const openTaskId = id()
    const now = new Date()
    for (const [taskId, status] of [
      [doneTaskId, 'done'],
      [openTaskId, 'in_progress'],
    ] as const) {
      await db
        .insertInto('task')
        .values({
          id: taskId,
          tenant_id: tenantId,
          title: `Dependency ${status}`,
          description: null,
          status,
          control_state: 'active',
          priority: 'medium',
          hat_id: hatId,
          assigned_agent_id: agentId,
          agent_loop_version: 'canonical',
          completed_at: status === 'done' ? now : null,
          created_at: now,
          updated_at: now,
        } as any)
        .execute()
    }

    const doneSessionId = await createSession()
    const openSessionId = await createSession()
    const doneWait = await openWait(doneSessionId, {
      kind: 'dependency',
      refs: { tenantId, sessionId: doneSessionId },
      payload: { dependency_task_id: doneTaskId },
    })
    const openWaitRow = await openWait(openSessionId, {
      kind: 'dependency',
      refs: { tenantId, sessionId: openSessionId },
      payload: { dependency_task_id: openTaskId },
    })

    const result = await processDueAgentSessionWaits(db, { tenantId, now })
    expect(result).toMatchObject({ dependenciesResolved: 1, sessionsWoken: 1 })

    const rows = await db
      .selectFrom('agent_session_wait')
      .select(['request_id', 'status', 'resolution_json'])
      .where('request_id', 'in', [doneWait.requestId, openWaitRow.requestId])
      .execute()
    expect(rows.find((row) => row.request_id === doneWait.requestId)).toMatchObject({
      status: 'resolved',
      resolution_json: {
        dependency_task_id: doneTaskId,
        dependency_task_status: 'done',
        outcome: 'completed',
      },
    })
    expect(rows.find((row) => row.request_id === openWaitRow.requestId)?.status).toBe('open')

    const pending = await db
      .selectFrom('agent_session_pending_event')
      .select(['event_type', 'event_payload'])
      .where('session_id', '=', doneSessionId)
      .executeTakeFirstOrThrow()
    expect(pending.event_type).toBe('wait.resolved')
    expect(pending.event_payload).toMatchObject({
      request_id: doneWait.requestId,
      kind: 'dependency',
      dependency_task_status: 'done',
      outcome: 'completed',
    })
  })

  it('resolves dependency waits only for their bound dispatch after its subprocess result is delivered', async () => {
    const subprocessTenantId = id()
    const subprocessOwnerId = id()
    const now = new Date(Date.now() + 10_000)
    await ensureTenant(db, subprocessTenantId)
    await db
      .insertInto('agent')
      .values({
        id: subprocessOwnerId,
        tenant_id: subprocessTenantId,
        name: 'P07 subprocess dependency fixture',
        display_name: 'P07 Subprocess Dependency Fixture',
        agent_key: `p07-subprocess-${subprocessOwnerId.slice(0, 8)}`,
        role: 'project',
        capabilities: {},
        active_projects: [],
        status: 'active',
        created_by: 'system',
        created_at: now,
        updated_at: now,
      } as any)
      .execute()

    const createRun = async (sessionId: string): Promise<string> => {
      const runId = id()
      await db
        .insertInto('agent_session_run')
        .values({
          id: runId,
          session_id: sessionId,
          tenant_id: subprocessTenantId,
          run_type: 'task_execution',
          execution_mode: 'live',
          agent_loop_version: 'canonical_agent',
          cumulative_prompt_tokens: 0,
          cumulative_completion_tokens: 0,
          executed_action_count: 0,
          started_at: now,
          created_at: now,
          updated_at: now,
        } as any)
        .execute()
      await db
        .updateTable('agent_session')
        .set({ active_run_id: runId })
        .where('tenant_id', '=', subprocessTenantId)
        .where('id', '=', sessionId)
        .execute()
      return runId
    }

    const createDispatch = async (
      parentSessionId: string,
      parentRunId: string
    ): Promise<{ dispatchId: string; parentStepId: string; callId: string }> => {
      const dispatchId = id()
      const childSessionId = id()
      const parentStepId = id()
      const callId = `p07-subprocess-${dispatchId}`
      await db
        .insertInto('agent_session')
        .values({
          id: childSessionId,
          tenant_id: subprocessTenantId,
          session_type: 'task',
          source_entity_type: 'task',
          source_entity_id: dispatchId,
          agent_id: subprocessOwnerId,
          agent_loop_version: 'canonical_agent',
          status: 'active',
          awaiting_input: false,
          lock_status: 'idle',
          session_version: 1,
          cumulative_prompt_tokens: 0,
          cumulative_completion_tokens: 0,
          compaction_generation: 0,
          consecutive_failures: 0,
          created_at: now,
          updated_at: now,
        } as any)
        .execute()
      await db
        .insertInto('agent_session_step')
        .values({
          id: parentStepId,
          session_id: parentSessionId,
          run_id: parentRunId,
          tenant_id: subprocessTenantId,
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
          tenant_id: subprocessTenantId,
          owner_employee_id: subprocessOwnerId,
          root_session_id: parentSessionId,
          parent_session_id: parentSessionId,
          parent_run_id: parentRunId,
          parent_step_id: parentStepId,
          parent_tool_call_id: callId,
          child_session_id: childSessionId,
          objective: 'Return a terminal result to the parent session.',
          expected_output_schema_json: sql`'{"type":"object"}'::jsonb`,
          context_refs_json: sql`'[]'::jsonb`,
          evidence_refs_json: sql`'[]'::jsonb`,
          allowed_tools_json: sql`'["connected_system_read"]'::jsonb`,
          denied_tools_json: sql`'["chat_message_create"]'::jsonb`,
          write_scope_json: sql`'{"data_scopes":["object:read"],"write_scopes":[]}'::jsonb`,
          budget_reserved_json: sql`'{"input_tokens":100,"output_tokens":100,"tool_calls":2,"cost_micros":100}'::jsonb`,
          policy_snapshot_ref: 'policy:subprocess:v1',
          idempotency_key: `p07-dispatch-${dispatchId}`,
          deadline_at: new Date(now.getTime() + 60_000),
          created_at: now,
        } as any)
        .execute()
      return { dispatchId, parentStepId, callId }
    }

    const openDependencyWait = async (input: {
      sessionId: string
      runId: string
      stepId?: string
      callId?: string
      dispatchId: string
    }): Promise<OpenedWaitRequest> => {
      const opened = await waits.openWait({
        kind: 'dependency',
        refs: {
          tenantId: subprocessTenantId,
          sessionId: input.sessionId,
          runId: input.runId,
          ...(input.stepId ? { stepId: input.stepId } : {}),
          ...(input.callId ? { callId: input.callId } : {}),
        },
        payload: { dependency_subprocess_id: input.dispatchId },
        expectedSessionVersion: 1,
        now: new Date(now.getTime() + 1_000),
      })
      expect(opened.outcome).toBe('opened')
      if (opened.outcome !== 'opened') throw new Error('dependency wait did not open')
      return opened.wait
    }

    const exactParentId = await createSession({
      tenantId: subprocessTenantId,
      agentId: subprocessOwnerId,
    })
    const foreignParentId = await createSession({
      tenantId: subprocessTenantId,
      agentId: subprocessOwnerId,
    })
    const pendingParentId = await createSession({
      tenantId: subprocessTenantId,
      agentId: subprocessOwnerId,
    })
    const exactRunId = await createRun(exactParentId)
    const foreignRunId = await createRun(foreignParentId)
    const pendingRunId = await createRun(pendingParentId)
    const exactDispatch = await createDispatch(exactParentId, exactRunId)
    const pendingDispatch = await createDispatch(pendingParentId, pendingRunId)
    const exactWait = await openDependencyWait({
      sessionId: exactParentId,
      runId: exactRunId,
      stepId: exactDispatch.parentStepId,
      callId: exactDispatch.callId,
      dispatchId: exactDispatch.dispatchId,
    })
    const foreignWait = await openDependencyWait({
      sessionId: foreignParentId,
      runId: foreignRunId,
      dispatchId: exactDispatch.dispatchId,
    })
    const pendingWait = await openDependencyWait({
      sessionId: pendingParentId,
      runId: pendingRunId,
      stepId: pendingDispatch.parentStepId,
      callId: pendingDispatch.callId,
      dispatchId: pendingDispatch.dispatchId,
    })

    const resultPersistence = new SubprocessResultPersistenceService(db, {
      validate: ({ expectedOutputSchema, output }) => ({
        valid:
          expectedOutputSchema.type === 'object' &&
          output !== null &&
          typeof output === 'object' &&
          !Array.isArray(output),
        issueRefs: ['schema#/type'],
      }),
    })
    const exactResultId = id()
    const pendingResultId = id()
    for (const [dispatchId, resultId] of [
      [exactDispatch.dispatchId, exactResultId],
      [pendingDispatch.dispatchId, pendingResultId],
    ] as const) {
      await resultPersistence.commitTerminalResult({
        tenantId: subprocessTenantId,
        subprocessId: dispatchId,
        candidate: {
          id: resultId,
          tenant_id: subprocessTenantId,
          subprocess_id: dispatchId,
          terminal_status: 'completed',
          result_json: { answer_ref: `object:${resultId}` },
          evidence_refs: [],
          artifact_refs: [],
          created_refs: [],
          unresolved: [],
          next_actions: [],
        },
      })
    }

    const delivered = await processDueSubprocessResultDeliveries(db, {
      tenantId: subprocessTenantId,
      resultId: exactResultId,
      now: new Date(now.getTime() + 2_000),
      leaseOwner: 'p07-dependency-result-delivery',
    })
    expect(delivered).toMatchObject({
      scanned: 1,
      delivered: 1,
      waitsResolved: 0,
      sessionsWoken: 0,
      errors: 0,
    })
    const storedResults = await db
      .selectFrom('agent_subprocess_result')
      .select(['id', 'outbox_state'])
      .where('tenant_id', '=', subprocessTenantId)
      .where('id', 'in', [exactResultId, pendingResultId])
      .execute()
    const resultStates = Object.fromEntries(
      storedResults.map((result) => [result.id, result.outbox_state])
    )
    expect(resultStates).toEqual({
      [exactResultId]: 'delivered',
      [pendingResultId]: 'pending',
    })

    const firstSweep = await processDueAgentSessionWaits(db, {
      tenantId: subprocessTenantId,
      now: new Date(now.getTime() + 3_000),
    })
    const secondSweep = await processDueAgentSessionWaits(db, {
      tenantId: subprocessTenantId,
      now: new Date(now.getTime() + 4_000),
    })
    expect(firstSweep).toMatchObject({ dependenciesResolved: 1, sessionsWoken: 1 })
    expect(secondSweep).toMatchObject({ dependenciesResolved: 0, sessionsWoken: 0 })

    const storedWaits = await db
      .selectFrom('agent_session_wait')
      .select(['request_id', 'status', 'resolution_json'])
      .where('tenant_id', '=', subprocessTenantId)
      .where('request_id', 'in', [
        exactWait.requestId,
        foreignWait.requestId,
        pendingWait.requestId,
      ])
      .execute()
    const byRequestId = Object.fromEntries(storedWaits.map((wait) => [wait.request_id, wait]))
    expect(byRequestId[exactWait.requestId]).toMatchObject({
      status: 'resolved',
      resolution_json: {
        outcome: 'subprocess_result_available',
        subprocess_id: exactDispatch.dispatchId,
        result_id: exactResultId,
        subprocess_status: 'completed',
      },
    })
    expect(byRequestId[foreignWait.requestId]?.status).toBe('open')
    expect(byRequestId[pendingWait.requestId]?.status).toBe('open')

    const sessions = await db
      .selectFrom('agent_session')
      .select(['id', 'status', 'next_recheck_at'])
      .where('tenant_id', '=', subprocessTenantId)
      .where('id', 'in', [exactParentId, foreignParentId, pendingParentId])
      .execute()
    const bySessionId = Object.fromEntries(sessions.map((session) => [session.id, session]))
    expect(bySessionId[exactParentId]?.status).toBe('active')
    expect(bySessionId[exactParentId]?.next_recheck_at).toEqual(new Date(now.getTime() + 3_000))
    expect(bySessionId[foreignParentId]?.status).toBe('yielding')
    expect(bySessionId[pendingParentId]?.status).toBe('yielding')

    const wakeEvents = await db
      .selectFrom('agent_session_pending_event')
      .select(['session_id', 'event_type', 'event_payload'])
      .where('tenant_id', '=', subprocessTenantId)
      .where('event_type', '=', 'wait.resolved')
      .execute()
    expect(wakeEvents).toHaveLength(1)
    expect(wakeEvents[0]).toMatchObject({
      session_id: exactParentId,
      event_payload: {
        request_id: exactWait.requestId,
        kind: 'dependency',
        outcome: 'subprocess_result_available',
        subprocess_id: exactDispatch.dispatchId,
        result_id: exactResultId,
      },
    })
  })

  it('emits one durable wait event after commit and never duplicates an already-resolved wait', async () => {
    const now = new Date('2026-08-14T12:00:00.000Z')
    const sessionId = await createSession()
    const timer = await openWait(sessionId, {
      kind: 'timer',
      refs: { tenantId, sessionId },
      payload: { reason: 'single emission proof' },
      wakeAt: new Date(now.getTime() - 1_000),
    })
    // `RuntimeEventEnvelope.sequence` is a decimal string or null; the ordinal assertions below
    // assert the real contract (the fanout carries exactly the stored ordinal). See TD-051.
    const delivered: Array<{ eventId: string; sequence: string | null }> = []

    const first = await processDueAgentSessionWaits(db, {
      tenantId,
      now,
      eventFanout: {
        publishRealtime: (event) =>
          delivered.push({ eventId: event.event_id, sequence: event.sequence }),
      },
    })
    const second = await processDueAgentSessionWaits(db, {
      tenantId,
      now: new Date(now.getTime() + 1_000),
      eventFanout: {
        publishRealtime: (event) =>
          delivered.push({ eventId: event.event_id, sequence: event.sequence }),
      },
    })

    expect(first).toMatchObject({ timersResolved: 1, sessionsWoken: 1 })
    expect(second).toMatchObject({ timersResolved: 0, sessionsWoken: 0 })
    expect(delivered).toHaveLength(1)
    expect(delivered[0]?.sequence).toBe('1')
    const events = await db
      .selectFrom('agent_session_event')
      .select(['event_id', 'event_type', 'sequence', 'event_payload'])
      .where('tenant_id', '=', tenantId)
      .where('session_id', '=', sessionId)
      .orderBy('sequence', 'asc')
      .execute()
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      event_id: delivered[0]?.eventId,
      event_type: 'wait.resolved',
      sequence: '1',
      event_payload: {
        wait_ref: { ref_kind: 'session_wait', ref_id: timer.requestId },
      },
    })
  })

  it('rolls back the wait transition and wake when durable event persistence fails', async () => {
    const now = new Date('2026-08-14T12:00:00.000Z')
    const sessionId = await createSession()
    const timer = await openWait(sessionId, {
      kind: 'timer',
      refs: { tenantId, sessionId },
      wakeAt: new Date(now.getTime() - 1_000),
    })
    const delivered: string[] = []

    await expect(
      processDueAgentSessionWaits(db, {
        tenantId,
        now,
        persistEventInTransaction: async () => {
          throw new Error('event store unavailable')
        },
        eventFanout: { publishRealtime: (event) => delivered.push(event.event_id) },
      })
    ).rejects.toThrow('event store unavailable')

    const wait = await db
      .selectFrom('agent_session_wait')
      .select('status')
      .where('request_id', '=', timer.requestId)
      .executeTakeFirstOrThrow()
    const session = await db
      .selectFrom('agent_session')
      .select(['status', 'next_recheck_at'])
      .where('id', '=', sessionId)
      .executeTakeFirstOrThrow()
    const pending = await db
      .selectFrom('agent_session_pending_event')
      .select('id')
      .where('session_id', '=', sessionId)
      .execute()
    expect(wait.status).toBe('open')
    expect(session).toMatchObject({ status: 'yielding', next_recheck_at: null })
    expect(pending).toEqual([])
    expect(delivered).toEqual([])
  })

  it('emits nothing for stale or already-resolved timer paths', async () => {
    const now = new Date('2026-08-14T12:00:00.000Z')
    const staleSessionId = await createSession()
    const stale = await openWait(staleSessionId, {
      kind: 'timer',
      refs: { tenantId, sessionId: staleSessionId },
      wakeAt: new Date(now.getTime() - 1_000),
    })
    await db
      .updateTable('agent_session')
      .set((eb) => ({ session_version: eb('session_version', '+', 1) }))
      .where('id', '=', staleSessionId)
      .execute()

    const resolvedSessionId = await createSession()
    const alreadyResolved = await openWait(resolvedSessionId, {
      kind: 'timer',
      refs: { tenantId, sessionId: resolvedSessionId },
      wakeAt: new Date(now.getTime() - 1_000),
    })
    const won = await waits.resolveWait({
      requestId: alreadyResolved.requestId,
      tenantId,
      resumeToken: alreadyResolved.resumeToken,
      resolution: { outcome: 'pre_resolved' },
      now,
    })
    expect(won.outcome).toBe('resolved')

    const result = await processDueAgentSessionWaits(db, { tenantId, now })
    expect(result).toMatchObject({ timersResolved: 0, sessionsWoken: 0 })
    const storedStale = await db
      .selectFrom('agent_session_wait')
      .select('status')
      .where('request_id', '=', stale.requestId)
      .executeTakeFirstOrThrow()
    const eventCount = await db
      .selectFrom('agent_session_event')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .where('tenant_id', '=', tenantId)
      .executeTakeFirstOrThrow()
    expect(storedStale.status).toBe('open')
    expect(Number(eventCount.count)).toBe(0)
  })
})
