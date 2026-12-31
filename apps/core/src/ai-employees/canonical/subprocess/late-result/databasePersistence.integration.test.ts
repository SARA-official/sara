import { randomUUID } from 'node:crypto'

import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

import type { Database } from '../../../../config/database'
import { createTestDb, ensureTenant } from '../../../../tests/heartbeat/test-fixtures'
import type { SubprocessDelegationEnvelope } from '../contracts'
import { SubprocessResultPersistenceService } from '../resultPersistence'
import {
  recordLatePostCancellationResultInDatabase,
  type RecordLatePostCancellationResultInput,
} from '.'

type Fixture = {
  tenantId: string
  ownerId: string
  parentSessionId: string
  childSessionId: string
  parentRunId: string
  parentStepId: string
  subprocessId: string
  cancelledResultId: string
  cancellationIdempotencyKey: string
  cancellationCorrelationId: string
  envelope: SubprocessDelegationEnvelope
}

const validator = {
  validate: () => ({ valid: true, issueRefs: [] }),
}

describe.sequential('AR10-DRAIN database late-result persistence', () => {
  let db: Kysely<Database>

  beforeAll(() => {
    db = createTestDb()
  })

  afterAll(async () => {
    await db.destroy()
  })

  it('appends evidence while cancellation remains the only terminal and delivery winner', async () => {
    const fixture = await seedCancelledFixture(db)
    const service = new SubprocessResultPersistenceService(db, validator)
    const outcome = await service.recordLatePostCancellationResult(lateInput(fixture))

    expect(outcome).toMatchObject({
      status: 'recorded',
      authoritativeTerminalStatus: 'cancelled',
      completionTransition: 'none',
      deliveryTransition: 'none',
    })
    const terminal = await db
      .selectFrom('agent_subprocess_result')
      .select(['id', 'terminal_status', 'outbox_state', 'delivered_at'])
      .where('tenant_id', '=', fixture.tenantId)
      .where('subprocess_id', '=', fixture.subprocessId)
      .executeTakeFirstOrThrow()
    expect(terminal).toEqual({
      id: fixture.cancelledResultId,
      terminal_status: 'cancelled',
      outbox_state: 'pending',
      delivered_at: null,
    })
    expect(await lateRows(db, fixture.tenantId, fixture.subprocessId)).toHaveLength(1)

    const pendingDelivery = await db
      .selectFrom('agent_session_pending_event')
      .select(sql<number>`count(*)::int`.as('count'))
      .where('tenant_id', '=', fixture.tenantId)
      .where('session_id', '=', fixture.parentSessionId)
      .executeTakeFirstOrThrow()
    expect(pendingDelivery.count).toBe(0)
  })

  it('deduplicates an exact replay and preserves the first observation metadata', async () => {
    const fixture = await seedCancelledFixture(db)
    const service = new SubprocessResultPersistenceService(db, validator)
    const first = lateInput(fixture)
    const replay = lateInput(fixture, {
      ...first,
      metadata: {
        ...first.metadata,
        observed_at: '2026-09-25T03:00:01.000Z',
        producer_attempt: 2,
      },
    })

    await expect(service.recordLatePostCancellationResult(first)).resolves.toMatchObject({
      status: 'recorded',
    })
    await expect(service.recordLatePostCancellationResult(replay)).resolves.toMatchObject({
      status: 'duplicate',
    })
    const rows = await lateRows(db, fixture.tenantId, fixture.subprocessId)
    expect(rows).toHaveLength(1)
    expect(rows[0]?.producer_attempt).toBe(1)
    expect(rows[0]?.observed_at.toISOString()).toBe(first.metadata.observed_at)
  })

  it('returns a conflict for the same late-result identity with different payload', async () => {
    const fixture = await seedCancelledFixture(db)
    const service = new SubprocessResultPersistenceService(db, validator)
    const first = lateInput(fixture)
    const changed = lateInput(fixture, {
      lateResult: {
        ...first.lateResult,
        result_json: { answer_ref: 'object:answer:changed' },
      },
    })

    await service.recordLatePostCancellationResult(first)
    await expect(service.recordLatePostCancellationResult(changed)).resolves.toMatchObject({
      status: 'conflict',
      reason: 'late_result_identity_mismatch',
      authoritativeTerminalStatus: 'cancelled',
      deliveryTransition: 'none',
    })
    expect(await lateRows(db, fixture.tenantId, fixture.subprocessId)).toHaveLength(1)
  })

  it.each(['tenant', 'subprocess'] as const)(
    'rejects a consistently forged %s binding against the real database authority',
    async (binding) => {
      const fixture = await seedCancelledFixture(db)
      const forgedId = randomUUID()
      const original = lateInput(fixture)
      const forgedEnvelope: SubprocessDelegationEnvelope =
        binding === 'tenant'
          ? { ...fixture.envelope, tenant_id: forgedId }
          : {
              ...fixture.envelope,
              lineage: {
                ...fixture.envelope.lineage,
                dispatch_id: forgedId,
                subprocess_id: forgedId,
              },
            }
      const forged = lateInput(fixture, {
        dispatch: forgedEnvelope,
        cancelledTerminal: {
          ...original.cancelledTerminal,
          ...(binding === 'tenant'
            ? { tenant_id: forgedId }
            : { dispatch_id: forgedId, subprocess_id: forgedId }),
        },
        lateResult: {
          ...original.lateResult,
          ...(binding === 'tenant' ? { tenant_id: forgedId } : { subprocess_id: forgedId }),
        },
      })

      await expect(
        new SubprocessResultPersistenceService(db, validator).recordLatePostCancellationResult(
          forged
        )
      ).resolves.toMatchObject({
        status: 'conflict',
        reason: 'cancelled_terminal_mismatch',
        authoritativeTerminalStatus: 'cancelled',
      })
      expect(await lateRows(db, fixture.tenantId, fixture.subprocessId)).toHaveLength(0)
    }
  )

  it('serializes concurrent late appends behind the cancellation winner', async () => {
    const fixture = await seedCancelledFixture(db)
    const service = new SubprocessResultPersistenceService(db, validator)
    const input = lateInput(fixture)
    const outcomes = await Promise.all([
      service.recordLatePostCancellationResult(input),
      service.recordLatePostCancellationResult(input),
    ])

    expect(outcomes.map((outcome) => outcome.status).sort()).toEqual(['duplicate', 'recorded'])
    expect(await lateRows(db, fixture.tenantId, fixture.subprocessId)).toHaveLength(1)
    const terminal = await service.loadResult({
      tenantId: fixture.tenantId,
      subprocessId: fixture.subprocessId,
    })
    expect(terminal?.terminalStatus).toBe('cancelled')
  })

  it('rejects a cancellation key that the journaled cancellation authority did not commit', async () => {
    const fixture = await seedCancelledFixture(db)
    const original = lateInput(fixture)
    const forged = lateInput(fixture, {
      cancelledTerminal: {
        ...original.cancelledTerminal,
        cancellation_idempotency_key: 'f'.repeat(64),
      },
    })

    await expect(
      new SubprocessResultPersistenceService(db, validator).recordLatePostCancellationResult(forged)
    ).resolves.toMatchObject({ status: 'conflict', reason: 'cancelled_terminal_mismatch' })
    expect(await lateRows(db, fixture.tenantId, fixture.subprocessId)).toHaveLength(0)
  })

  it('AR07-AC04: retains a late terminal candidate through the canonical result owner without delivering it', async () => {
    const fixture = await seedCancelledFixture(db)
    const schedule = vi.fn()
    const service = new SubprocessResultPersistenceService(db, validator, { schedule })
    const candidate = lateInput(fixture).lateResult
    const observation = {
      observedAt: new Date('2026-09-25T03:00:00.000Z'),
      runtimeRunId: randomUUID(),
      runtimeStepId: randomUUID(),
      producerAttempt: 1,
    }

    await expect(
      service.commitTerminalResult({
        tenantId: fixture.tenantId,
        subprocessId: fixture.subprocessId,
        candidate,
        observation,
      })
    ).resolves.toMatchObject({
      status: 'late_after_cancellation',
      cancelledResultId: fixture.cancelledResultId,
      authoritativeTerminalStatus: 'cancelled',
      deliveryTransition: 'none',
      retention: { status: 'recorded' },
    })
    // A restarted producer re-reporting the same output is one duplicate, not a second row.
    await expect(
      service.commitTerminalResult({
        tenantId: fixture.tenantId,
        subprocessId: fixture.subprocessId,
        candidate,
        observation: { ...observation, producerAttempt: 2 },
      })
    ).resolves.toMatchObject({ retention: { status: 'duplicate' } })

    expect(schedule).not.toHaveBeenCalled()
    expect(await lateRows(db, fixture.tenantId, fixture.subprocessId)).toHaveLength(1)
    await expect(
      service.loadResult({ tenantId: fixture.tenantId, subprocessId: fixture.subprocessId })
    ).resolves.toMatchObject({
      id: fixture.cancelledResultId,
      terminalStatus: 'cancelled',
      outboxState: 'pending',
      deliveredAt: null,
    })
  })

  it('returns a typed, retain-nothing outcome when the additive schema is absent', async () => {
    const fixture = await seedCancelledFixture(db)
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await db.transaction().execute(async (trx) => {
        await sql`ALTER TABLE public.agent_subprocess_late_result RENAME TO agent_subprocess_late_result_unavailable`.execute(
          trx
        )
        await expect(
          recordLatePostCancellationResultInDatabase(trx, lateInput(fixture))
        ).resolves.toEqual({
          status: 'unavailable',
          code: 'SUBPROCESS_LATE_RESULT_LEDGER_SCHEMA_UNAVAILABLE',
          missingRequirements: ['relation:public.agent_subprocess_late_result'],
          authoritativeTerminalStatus: 'cancelled',
          completionTransition: 'none',
          deliveryTransition: 'none',
        })
        await sql`ALTER TABLE public.agent_subprocess_late_result_unavailable RENAME TO agent_subprocess_late_result`.execute(
          trx
        )
      })
    } finally {
      log.mockRestore()
    }
    expect(await lateRows(db, fixture.tenantId, fixture.subprocessId)).toHaveLength(0)
  })
})

async function seedCancelledFixture(db: Kysely<Database>): Promise<Fixture> {
  const tenantId = randomUUID()
  const ownerId = randomUUID()
  const parentSessionId = randomUUID()
  const childSessionId = randomUUID()
  const parentRunId = randomUUID()
  const parentStepId = randomUUID()
  const subprocessId = randomUUID()
  const cancelledResultId = randomUUID()
  const now = new Date()

  const hatId = randomUUID()
  await ensureTenant(db, tenantId)
  await db
    .insertInto('hats')
    .values({ id: hatId, tenant_id: tenantId, name: 'AR10 Late Result Hat' } as never)
    .execute()
  await db
    .insertInto('agent')
    .values({
      id: ownerId,
      tenant_id: tenantId,
      name: 'AR10 Late Result Owner',
      display_name: 'AR10 Late Result Owner',
      agent_key: `ar10-owner-${ownerId}`,
      role: 'project',
      capabilities: {},
      active_projects: [],
      status: 'active',
      created_by: 'system',
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  for (const [sessionId, sourceId] of [
    [parentSessionId, randomUUID()],
    [childSessionId, subprocessId],
  ] as const) {
    await db
      .insertInto('agent_session')
      .values({
        id: sessionId,
        tenant_id: tenantId,
        session_type: 'task',
        source_entity_type: 'task',
        source_entity_id: sourceId,
        agent_id: ownerId,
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
      } as never)
      .execute()
  }

  await db
    .insertInto('agent_session_run')
    .values({
      id: parentRunId,
      session_id: parentSessionId,
      tenant_id: tenantId,
      run_type: 'task_execution',
      execution_mode: 'live',
      agent_loop_version: 'canonical_agent',
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      executed_action_count: 0,
      started_at: now,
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
      tool_call_id: `ar10-tool-${subprocessId}`,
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
    } as never)
    .execute()

  const envelope: SubprocessDelegationEnvelope = {
    schema_version: 'agent_subprocess.v1',
    tenant_id: tenantId,
    owner_employee_id: ownerId,
    principal: { principal_type: 'agent', principal_id: ownerId },
    reporting_target: { target_type: 'owner_parent_session', session_id: parentSessionId },
    lineage: {
      root_session_id: parentSessionId,
      parent_session_id: parentSessionId,
      parent_run_id: parentRunId,
      parent_step_id: parentStepId,
      parent_tool_call_id: `ar10-tool-${subprocessId}`,
      dispatch_id: subprocessId,
      subprocess_id: subprocessId,
      child_session_id: childSessionId,
    },
    objective: 'Return structured evidence to the owning employee.',
    expected_output_schema_json: { type: 'object' },
    context_refs: [],
    evidence_refs: [],
    authority: {
      allowed_tools: ['connected_system_read'],
      denied_tools: ['chat_message_create'],
      data_scopes: ['object:read'],
      write_scopes: [],
    },
    budget_reserved: {
      input_tokens: 100,
      output_tokens: 100,
      tool_calls: 2,
      cost_micros: 100,
    },
    policy_snapshot_ref: 'policy:subprocess:v1',
    idempotency_key: `ar10-dispatch-${subprocessId}`,
    correlation_id: `ar10-correlation-${subprocessId}`,
    deadline_at: new Date(now.getTime() + 60_000).toISOString(),
  }

  await db
    .insertInto('agent_subprocess_dispatch')
    .values({
      id: subprocessId,
      tenant_id: tenantId,
      owner_employee_id: ownerId,
      root_session_id: parentSessionId,
      parent_session_id: parentSessionId,
      parent_run_id: parentRunId,
      parent_step_id: parentStepId,
      parent_tool_call_id: envelope.lineage.parent_tool_call_id,
      child_session_id: childSessionId,
      objective: envelope.objective,
      expected_output_schema_json: sql`'{"type":"object"}'::jsonb`,
      context_refs_json: sql`'[]'::jsonb`,
      evidence_refs_json: sql`'[]'::jsonb`,
      allowed_tools_json: sql`'["connected_system_read"]'::jsonb`,
      denied_tools_json: sql`'["chat_message_create"]'::jsonb`,
      write_scope_json: sql`'{"data_scopes":["object:read"],"write_scopes":[]}'::jsonb`,
      budget_reserved_json: sql`'{"input_tokens":100,"output_tokens":100,"tool_calls":2,"cost_micros":100}'::jsonb`,
      policy_snapshot_ref: envelope.policy_snapshot_ref,
      idempotency_key: envelope.idempotency_key,
      deadline_at: new Date(envelope.deadline_at),
      created_at: now,
    })
    .execute()
  await db
    .insertInto('agent_subprocess_result')
    .values({
      id: cancelledResultId,
      tenant_id: tenantId,
      subprocess_id: subprocessId,
      terminal_status: 'cancelled',
      result_json: sql`'{"reason_code":"owner_cancelled"}'::jsonb`,
      evidence_refs_json: sql`'[]'::jsonb`,
      artifact_refs_json: sql`'[]'::jsonb`,
      created_refs_json: sql`'[]'::jsonb`,
      unresolved_json: sql`'[]'::jsonb`,
      next_actions_json: sql`'[]'::jsonb`,
      schema_valid: false,
      outbox_state: 'pending',
      attempt: 0,
      next_attempt_at: now,
      lease_owner: null,
      lease_generation: 0,
      lease_until: null,
      blocked_reason: null,
      delivered_at: null,
      created_at: now,
    })
    .execute()

  // The journal row the cancellation authority commits with its cancelled result; only the fields
  // the ledger re-proves are populated.
  const cancellationIdempotencyKey = `cancel-${subprocessId}`
  const cancellationCorrelationId = `cancel-correlation-${subprocessId}`
  await db
    .insertInto('action_log')
    .values({
      id: randomUUID(),
      tenant_id: tenantId,
      hat_id: hatId,
      agent_id: ownerId,
      trace_id: randomUUID(),
      source: 'agent',
      actor_type: 'agent',
      actor_id: ownerId,
      idempotency_key: cancellationIdempotencyKey,
      intent_json: sql`'{}'::jsonb`,
      result_json: sql`${JSON.stringify({
        subprocess_authority: {
          action: {
            idempotencyKey: cancellationIdempotencyKey,
            correlationId: cancellationCorrelationId,
            cancellationState: { resultId: cancelledResultId, terminalStatus: 'cancelled' },
          },
        },
      })}::jsonb`,
      status: 'success',
      created_at: now,
      updated_at: now,
    } as never)
    .execute()

  return {
    tenantId,
    ownerId,
    parentSessionId,
    childSessionId,
    parentRunId,
    parentStepId,
    subprocessId,
    cancelledResultId,
    cancellationIdempotencyKey,
    cancellationCorrelationId,
    envelope,
  }
}

function lateInput(
  fixture: Fixture,
  overrides: Partial<RecordLatePostCancellationResultInput> = {}
): RecordLatePostCancellationResultInput {
  const base: RecordLatePostCancellationResultInput = {
    dispatch: fixture.envelope,
    cancelledTerminal: {
      tenant_id: fixture.tenantId,
      dispatch_id: fixture.subprocessId,
      subprocess_id: fixture.subprocessId,
      cancelled_result_id: fixture.cancelledResultId,
      terminal_status: 'cancelled',
      cancellation_idempotency_key: fixture.cancellationIdempotencyKey,
      cancellation_correlation_id: fixture.cancellationCorrelationId,
    },
    lateResult: {
      id: randomUUID(),
      tenant_id: fixture.tenantId,
      subprocess_id: fixture.subprocessId,
      terminal_status: 'completed',
      result_json: { answer_ref: 'object:answer:1' },
      evidence_refs: [{ evidence_ref: 'evidence:1', version_ref: 'v1' }],
      artifact_refs: [],
      created_refs: [],
      unresolved: [],
      next_actions: [],
    },
    metadata: {
      observed_at: '2026-09-25T03:00:00.000Z',
      source: 'internal_subprocess_runtime',
      runtime_run_id: randomUUID(),
      runtime_step_id: randomUUID(),
      producer_attempt: 1,
    },
  }
  return { ...base, ...overrides }
}

async function lateRows(db: Kysely<Database>, tenantId: string, subprocessId: string) {
  return (
    await sql<{ observed_at: Date; producer_attempt: number }>`
      SELECT observed_at, producer_attempt
      FROM public.agent_subprocess_late_result
      WHERE tenant_id = ${tenantId}::uuid
        AND subprocess_id = ${subprocessId}::uuid
      ORDER BY created_at, id
    `.execute(db)
  ).rows
}
