import { randomUUID } from 'node:crypto'

import { sql, type Kysely } from 'kysely'
import pg from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Database } from '../../../config/database'
import {
  createTestDb,
  ensureTenant,
  requireDraftMigrationTestDatabaseUrl,
} from '../../../tests/heartbeat/test-fixtures'
import {
  SubprocessDeliveryFenceError,
  SubprocessResultConflictError,
  SubprocessResultPersistenceService,
  type SubprocessOwnerDelivery,
} from './resultPersistence'
import { SUBPROCESS_RESULT_MAX_JSON_BYTES } from './boundedJson'
import { processDueSubprocessResultDeliveries } from './resultDelivery'
import {
  buildSubprocessResultRuntimeMessage,
  consumeSubprocessResultPendingInputs,
  SUBPROCESS_RESULT_CONTEXT_BLOCK_TYPE,
  SUBPROCESS_RESULT_PENDING_INPUT_SCHEMA,
  SUBPROCESS_RESULT_PENDING_EVENT_TYPE,
} from './resultPendingInput'
import { WaitRequestService } from '../runtime/WaitRequestService'
import { processDueAgentSessionWaits } from '../runtime/WaitRequestRuntime'

interface DispatchFixture {
  tenantId: string
  ownerEmployeeId: string
  parentSessionId: string
  childSessionId: string
  parentRunId: string
  parentStepId: string
  subprocessId: string
}

async function seedDispatch(
  db: Kysely<Database>,
  tenantId: string = randomUUID()
): Promise<DispatchFixture> {
  const fixture: DispatchFixture = {
    tenantId,
    ownerEmployeeId: randomUUID(),
    parentSessionId: randomUUID(),
    childSessionId: randomUUID(),
    parentRunId: randomUUID(),
    parentStepId: randomUUID(),
    subprocessId: randomUUID(),
  }
  const now = new Date()
  await ensureTenant(db, tenantId)
  await db
    .insertInto('agent')
    .values({
      id: fixture.ownerEmployeeId,
      tenant_id: tenantId,
      name: 'P11 Result Owner',
      display_name: 'P11 Result Owner',
      agent_key: `p11-owner-${fixture.ownerEmployeeId}`,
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
    [fixture.parentSessionId, randomUUID()],
    [fixture.childSessionId, fixture.subprocessId],
  ] as const) {
    await db
      .insertInto('agent_session')
      .values({
        id: sessionId,
        tenant_id: tenantId,
        session_type: 'task',
        source_entity_type: 'task',
        source_entity_id: sourceId,
        agent_id: fixture.ownerEmployeeId,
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
      id: fixture.parentRunId,
      session_id: fixture.parentSessionId,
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
      id: fixture.parentStepId,
      session_id: fixture.parentSessionId,
      run_id: fixture.parentRunId,
      tenant_id: tenantId,
      step_index: 1,
      tool_call_id: `p11-tool-${fixture.subprocessId}`,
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

  await db
    .insertInto('agent_subprocess_dispatch')
    .values({
      id: fixture.subprocessId,
      tenant_id: tenantId,
      owner_employee_id: fixture.ownerEmployeeId,
      root_session_id: fixture.parentSessionId,
      parent_session_id: fixture.parentSessionId,
      parent_run_id: fixture.parentRunId,
      parent_step_id: fixture.parentStepId,
      parent_tool_call_id: `p11-tool-${fixture.subprocessId}`,
      child_session_id: fixture.childSessionId,
      objective: 'Return one ref-backed structured result to the owning employee.',
      expected_output_schema_json: sql`'{"type":"object"}'::jsonb`,
      context_refs_json: sql`'[]'::jsonb`,
      evidence_refs_json: sql`'[]'::jsonb`,
      allowed_tools_json: sql`'["connected_system_read"]'::jsonb`,
      denied_tools_json: sql`'["chat_message_create"]'::jsonb`,
      write_scope_json: sql`'{"data_scopes":["object:read"],"write_scopes":[]}'::jsonb`,
      budget_reserved_json: sql`'{"input_tokens":100,"output_tokens":100,"tool_calls":2,"cost_micros":100}'::jsonb`,
      policy_snapshot_ref: 'policy:subprocess:v1',
      idempotency_key: `p11-dispatch-${fixture.subprocessId}`,
      deadline_at: new Date(Date.now() + 60_000),
      created_at: now,
    })
    .execute()

  return fixture
}

function terminalCandidate(
  fixture: DispatchFixture,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    id: randomUUID(),
    tenant_id: fixture.tenantId,
    subprocess_id: fixture.subprocessId,
    terminal_status: 'completed',
    result_json: { answer_ref: 'object:answer:1' },
    evidence_refs: [{ evidence_ref: 'evidence:1', version_ref: 'v1' }],
    artifact_refs: [{ artifact_ref: 'artifact:1' }],
    created_refs: [{ created_ref: 'object:1', created_type: 'object' }],
    unresolved: [],
    next_actions: [{ action_ref: 'action:1', action_code: 'owner_review' }],
    ...overrides,
  }
}

const validator = {
  validate: ({ expectedOutputSchema, output }: Record<string, unknown>) => ({
    valid:
      expectedOutputSchema !== null &&
      typeof expectedOutputSchema === 'object' &&
      (expectedOutputSchema as Record<string, unknown>).type === 'object' &&
      output !== null &&
      typeof output === 'object' &&
      !Array.isArray(output),
    issueRefs: ['schema#/type'],
  }),
}

async function openSubprocessWait(
  db: Kysely<Database>,
  fixture: DispatchFixture,
  input: { now: Date; deadlineAt?: Date | null }
) {
  const opened = await new WaitRequestService(db).openWait({
    kind: 'subprocess',
    refs: {
      tenantId: fixture.tenantId,
      sessionId: fixture.parentSessionId,
      runId: fixture.parentRunId,
      stepId: fixture.parentStepId,
      callId: `p11-tool-${fixture.subprocessId}`,
    },
    payload: {
      subprocess_id: fixture.subprocessId,
      dispatch_id: fixture.subprocessId,
    },
    expectedSessionVersion: 1,
    deadlineAt: input.deadlineAt,
    now: input.now,
  })
  expect(opened.outcome).toBe('opened')
  await db
    .updateTable('agent_session')
    .set({
      status: 'yielding',
      awaiting_input: true,
      lock_status: 'idle',
      active_run_id: fixture.parentRunId,
      next_recheck_at: null,
      updated_at: input.now,
    })
    .where('tenant_id', '=', fixture.tenantId)
    .where('id', '=', fixture.parentSessionId)
    .execute()
  return opened.outcome === 'opened' ? opened.wait : null
}

async function activateParentRun(
  db: Kysely<Database>,
  fixture: DispatchFixture,
  now: Date
): Promise<{ runId: string; owner: string; generation: number }> {
  const runId = randomUUID()
  const owner = `p11-loop-${runId}`
  const generation = 1
  await db
    .insertInto('agent_session_run')
    .values({
      id: runId,
      session_id: fixture.parentSessionId,
      tenant_id: fixture.tenantId,
      run_type: 'task_execution',
      execution_mode: 'live',
      agent_loop_version: 'canonical',
      cumulative_prompt_tokens: 0,
      cumulative_completion_tokens: 0,
      executed_action_count: 0,
      lease_owner: owner,
      lease_expires_at: new Date(now.getTime() + 60_000),
      lease_generation: generation,
      started_at: now,
      created_at: now,
      updated_at: now,
    } as never)
    .execute()
  await db
    .updateTable('agent_session')
    .set({
      status: 'active',
      awaiting_input: false,
      lock_status: 'processing',
      active_run_id: runId,
      next_recheck_at: null,
      updated_at: now,
    })
    .where('tenant_id', '=', fixture.tenantId)
    .where('id', '=', fixture.parentSessionId)
    .execute()
  return { runId, owner, generation }
}

async function seedSiblingDispatch(
  db: Kysely<Database>,
  parent: DispatchFixture,
  ordinal: number
): Promise<DispatchFixture> {
  const now = new Date()
  const subprocessId = randomUUID()
  const childSessionId = randomUUID()
  const parentStepId = randomUUID()
  await db
    .insertInto('agent_session')
    .values({
      id: childSessionId,
      tenant_id: parent.tenantId,
      session_type: 'task',
      source_entity_type: 'task',
      source_entity_id: subprocessId,
      agent_id: parent.ownerEmployeeId,
      agent_loop_version: 'canonical',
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
  await db
    .insertInto('agent_session_step')
    .values({
      id: parentStepId,
      session_id: parent.parentSessionId,
      run_id: parent.parentRunId,
      tenant_id: parent.tenantId,
      step_index: 100 + ordinal,
      tool_call_id: `p11-sibling-${subprocessId}`,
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
  await db
    .insertInto('agent_subprocess_dispatch')
    .values({
      id: subprocessId,
      tenant_id: parent.tenantId,
      owner_employee_id: parent.ownerEmployeeId,
      root_session_id: parent.parentSessionId,
      parent_session_id: parent.parentSessionId,
      parent_run_id: parent.parentRunId,
      parent_step_id: parentStepId,
      parent_tool_call_id: `p11-sibling-${subprocessId}`,
      child_session_id: childSessionId,
      objective: `Return sibling result ${ordinal} to the owning employee.`,
      expected_output_schema_json: sql`'{"type":"object"}'::jsonb`,
      context_refs_json: sql`'[]'::jsonb`,
      evidence_refs_json: sql`'[]'::jsonb`,
      allowed_tools_json: sql`'["connected_system_read"]'::jsonb`,
      denied_tools_json: sql`'["chat_message_create"]'::jsonb`,
      write_scope_json: sql`'{"data_scopes":["object:read"],"write_scopes":[]}'::jsonb`,
      budget_reserved_json: sql`'{"input_tokens":100,"output_tokens":100,"tool_calls":2,"cost_micros":100}'::jsonb`,
      policy_snapshot_ref: 'policy:subprocess:v1',
      idempotency_key: `p11-sibling-dispatch-${subprocessId}`,
      deadline_at: new Date(Date.now() + 60_000),
      created_at: now,
    })
    .execute()
  return {
    ...parent,
    childSessionId,
    parentStepId,
    subprocessId,
  }
}

describe('P11 subprocess result persistence and owner-delivery outbox', () => {
  let db: Kysely<Database>
  let durabilityActivationBefore: string | undefined

  beforeAll(async () => {
    // The P11 delivery, pending-input and wait paths refuse or drop to their applied half unless
    // `AGENT_RUNTIME_DURABILITY_ENABLED` is set, and it is set in no environment. This suite
    // measures the durable mechanics, so activation is turned on process-locally here and restored
    // in `afterAll`. No `DRAFT_*.sql` is applied: step durability, `agent_session_wait` and both
    // `agent_subprocess_*` relations are in the immutable Schema V1 baseline and the event envelope
    // arrives as a registered Flyway migration, so the suite measures the schema production has
    // (TD-041). Applying the subprocess drafts on top of that baseline fails with 42P07.
    durabilityActivationBefore = process.env.AGENT_RUNTIME_DURABILITY_ENABLED
    process.env.AGENT_RUNTIME_DURABILITY_ENABLED = '1'
    db = createTestDb()
  }, 120_000)

  afterAll(async () => {
    // The managed lifecycle destroys this unique clone. Dispatch is deliberately immutable even
    // to the test administrator, so row cleanup would weaken the contract being exercised.
    if (db) await db.destroy()
    if (durabilityActivationBefore === undefined) {
      delete process.env.AGENT_RUNTIME_DURABILITY_ENABLED
    } else {
      process.env.AGENT_RUNTIME_DURABILITY_ENABLED = durabilityActivationBefore
    }
  }, 60_000)

  async function fixture(): Promise<DispatchFixture> {
    return seedDispatch(db)
  }

  it('deparses every result CHECK without scalar-array text-IN rewriting', async () => {
    const constraints = await sql<{ constraint_name: string; definition: string }>`
      SELECT constraint_record.conname AS constraint_name,
             pg_catalog.pg_get_constraintdef(constraint_record.oid, TRUE) AS definition
      FROM pg_catalog.pg_constraint constraint_record
      WHERE constraint_record.conrelid = 'public.agent_subprocess_result'::regclass
        AND constraint_record.contype = 'c'
      ORDER BY constraint_record.conname
    `.execute(db)

    expect(constraints.rows.length).toBeGreaterThanOrEqual(10)
    expect(constraints.rows.map((row) => row.constraint_name)).toContain(
      'agent_subprocess_result_outbox_shape_ck'
    )
    for (const row of constraints.rows) {
      expect(row.definition, row.constraint_name).not.toMatch(/\bANY\s*\(|\bARRAY\s*\[/iu)
    }
  })

  it('enforces result visibility and outbox updates under the sara_app tenant role', async () => {
    const tenantA = await fixture()
    const tenantB = await fixture()
    const crossTenantInsertTarget = await seedDispatch(db, tenantB.tenantId)
    const service = new SubprocessResultPersistenceService(db, validator)
    for (const seeded of [tenantA, tenantB]) {
      await service.commitTerminalResult({
        tenantId: seeded.tenantId,
        subprocessId: seeded.subprocessId,
        candidate: terminalCandidate(seeded),
      })
    }
    const tenantAResult = await service.loadResult({
      tenantId: tenantA.tenantId,
      subprocessId: tenantA.subprocessId,
    })
    const tenantBResult = await service.loadResult({
      tenantId: tenantB.tenantId,
      subprocessId: tenantB.subprocessId,
    })

    const client = new pg.Client({ connectionString: requireDraftMigrationTestDatabaseUrl() })
    await client.connect()
    try {
      await client.query('BEGIN')
      await client.query('SET LOCAL ROLE sara_app')
      await client.query("SELECT set_config('app.tenant_id', $1, true)", [tenantA.tenantId])

      const visible = await client.query<{ id: string }>(
        'SELECT id FROM public.agent_subprocess_result ORDER BY id'
      )
      expect(visible.rows).toEqual([{ id: tenantAResult!.id }])

      const sameTenantUpdate = await client.query(
        `UPDATE public.agent_subprocess_result
         SET next_attempt_at = next_attempt_at + INTERVAL '1 second'
         WHERE id = $1`,
        [tenantAResult!.id]
      )
      expect(sameTenantUpdate.rowCount).toBe(1)

      const crossTenantUpdate = await client.query(
        `UPDATE public.agent_subprocess_result
         SET next_attempt_at = next_attempt_at + INTERVAL '1 second'
         WHERE id = $1`,
        [tenantBResult!.id]
      )
      expect(crossTenantUpdate.rowCount).toBe(0)

      await client.query('SAVEPOINT before_cross_tenant_insert')
      await expect(
        client.query(
          `INSERT INTO public.agent_subprocess_result (
             id, tenant_id, subprocess_id, terminal_status, result_json, schema_valid
           ) VALUES ($1, $2, $3, 'failed', '{"failure_ref":"failure:cross-tenant"}'::jsonb, FALSE)`,
          [randomUUID(), tenantB.tenantId, crossTenantInsertTarget.subprocessId]
        )
      ).rejects.toMatchObject({ code: '42501' })
      await client.query('ROLLBACK TO SAVEPOINT before_cross_tenant_insert')
      await client.query('COMMIT')
    } finally {
      await client.end()
    }
  })

  it('survives a kill after commit and replays one canonical result into one owner target', async () => {
    const seeded = await fixture()
    const candidate = terminalCandidate(seeded)
    const beforeCommit = Date.now()
    const schedules: SubprocessOwnerDelivery[] = []
    let killed = false
    const service = new SubprocessResultPersistenceService(
      db,
      validator,
      {
        schedule: (delivery) => {
          schedules.push(delivery)
        },
      },
      {
        checkpoint: ({ checkpoint }) => {
          if (!killed && checkpoint === 'after_result_commit_before_delivery') {
            killed = true
            throw new Error('injected kill after result commit')
          }
        },
      }
    )

    await expect(
      service.commitTerminalResult({
        tenantId: seeded.tenantId,
        subprocessId: seeded.subprocessId,
        candidate,
      })
    ).rejects.toThrow('injected kill after result commit')
    expect(schedules).toHaveLength(0)

    const durable = await service.loadResult({
      tenantId: seeded.tenantId,
      subprocessId: seeded.subprocessId,
    })
    expect(durable).toMatchObject({ outboxState: 'pending', attempt: 0, schemaValid: true })
    expect(durable!.createdAt.getTime()).toBeGreaterThanOrEqual(beforeCommit)

    const replay = await service.commitTerminalResult({
      tenantId: seeded.tenantId,
      subprocessId: seeded.subprocessId,
      candidate,
    })
    if (replay.status !== 'replayed') throw new Error(`expected replay, got ${replay.status}`)
    expect(schedules).toHaveLength(1)
    expect(replay.delivery.target).toEqual({
      targetType: 'owner_parent_session',
      tenantId: seeded.tenantId,
      ownerEmployeeId: seeded.ownerEmployeeId,
      parentSessionId: seeded.parentSessionId,
    })
    expect(replay.delivery.businessDeliveryIdentity).toContain(seeded.ownerEmployeeId)
    expect(
      await db
        .selectFrom('agent_subprocess_result')
        .select(({ fn }) => fn.countAll<number>().as('count'))
        .where('subprocess_id', '=', seeded.subprocessId)
        .executeTakeFirstOrThrow()
    ).toMatchObject({ count: '1' })
  })

  it('rejects invalid completed output before persistence', async () => {
    const seeded = await fixture()
    const service = new SubprocessResultPersistenceService(db, validator)

    await expect(
      service.commitTerminalResult({
        tenantId: seeded.tenantId,
        subprocessId: seeded.subprocessId,
        candidate: terminalCandidate(seeded, { result_json: 'not-an-object' }),
      })
    ).rejects.toThrow('SUBPROCESS_RESULT_SCHEMA_INVALID: schema#/type')
    expect(
      await service.loadResult({ tenantId: seeded.tenantId, subprocessId: seeded.subprocessId })
    ).toBeNull()
  })

  it('rejects an oversized result before insert and before replay comparison', async () => {
    const seeded = await fixture()
    const service = new SubprocessResultPersistenceService(db, validator)
    const resultId = randomUUID()
    const oversized = terminalCandidate(seeded, {
      id: resultId,
      result_json: { text: 'x'.repeat(SUBPROCESS_RESULT_MAX_JSON_BYTES) },
    })

    await expect(
      service.commitTerminalResult({
        tenantId: seeded.tenantId,
        subprocessId: seeded.subprocessId,
        candidate: oversized,
      })
    ).rejects.toThrow(
      `result_json exceeds ${SUBPROCESS_RESULT_MAX_JSON_BYTES} canonical JSON bytes`
    )
    expect(
      await service.loadResult({ tenantId: seeded.tenantId, subprocessId: seeded.subprocessId })
    ).toBeNull()

    await service.commitTerminalResult({
      tenantId: seeded.tenantId,
      subprocessId: seeded.subprocessId,
      candidate: terminalCandidate(seeded, { id: resultId }),
    })
    await expect(
      service.commitTerminalResult({
        tenantId: seeded.tenantId,
        subprocessId: seeded.subprocessId,
        candidate: oversized,
      })
    ).rejects.toThrow(
      `result_json exceeds ${SUBPROCESS_RESULT_MAX_JSON_BYTES} canonical JSON bytes`
    )
    expect(
      await service.loadResult({ tenantId: seeded.tenantId, subprocessId: seeded.subprocessId })
    ).toMatchObject({ result: { answer_ref: 'object:answer:1' } })
  })

  it('generation-fences reclaim and treats a lost delivery acknowledgement retry as a no-op', async () => {
    const seeded = await fixture()
    const service = new SubprocessResultPersistenceService(db, validator)
    const candidate = terminalCandidate(seeded)
    await service.commitTerminalResult({
      tenantId: seeded.tenantId,
      subprocessId: seeded.subprocessId,
      candidate,
    })
    const now = new Date(Date.now() + 1_000)
    const first = await service.leaseNextDelivery({
      tenantId: seeded.tenantId,
      leaseOwner: 'p11-worker-a',
      now,
      leaseDurationMs: 100,
    })
    expect(first?.lease).toMatchObject({ owner: 'p11-worker-a', generation: 1 })

    expect(
      await service.leaseNextDelivery({
        tenantId: seeded.tenantId,
        leaseOwner: 'p11-worker-b',
        now: new Date(now.getTime() + 99),
        leaseDurationMs: 100,
      })
    ).toBeNull()
    const reclaimed = await service.leaseNextDelivery({
      tenantId: seeded.tenantId,
      leaseOwner: 'p11-worker-b',
      now: new Date(now.getTime() + 100),
      leaseDurationMs: 100,
    })
    expect(reclaimed?.lease).toMatchObject({ owner: 'p11-worker-b', generation: 2 })

    await expect(
      service.acknowledgeDelivered({
        tenantId: seeded.tenantId,
        resultId: first!.result.id,
        leaseOwner: first!.lease.owner,
        leaseGeneration: first!.lease.generation,
        businessDeliveryIdentity: first!.businessDeliveryIdentity,
        deliveredAt: new Date(now.getTime() + 101),
      })
    ).rejects.toBeInstanceOf(SubprocessDeliveryFenceError)

    const delivered = await service.acknowledgeDelivered({
      tenantId: seeded.tenantId,
      resultId: reclaimed!.result.id,
      leaseOwner: reclaimed!.lease.owner,
      leaseGeneration: reclaimed!.lease.generation,
      businessDeliveryIdentity: reclaimed!.businessDeliveryIdentity,
      deliveredAt: new Date(now.getTime() + 150),
    })
    expect(delivered).toMatchObject({ outboxState: 'delivered', leaseOwner: null })
    const lostAcknowledgementReplay = await service.acknowledgeDelivered({
      tenantId: seeded.tenantId,
      resultId: reclaimed!.result.id,
      leaseOwner: reclaimed!.lease.owner,
      leaseGeneration: reclaimed!.lease.generation,
      businessDeliveryIdentity: reclaimed!.businessDeliveryIdentity,
      deliveredAt: new Date(now.getTime() + 151),
    })
    expect(lostAcknowledgementReplay).toEqual(delivered)
    await expect(
      service.acknowledgeDelivered({
        tenantId: seeded.tenantId,
        resultId: reclaimed!.result.id,
        leaseOwner: reclaimed!.lease.owner,
        leaseGeneration: reclaimed!.lease.generation,
        businessDeliveryIdentity: `${reclaimed!.businessDeliveryIdentity}:wrong-owner`,
        deliveredAt: new Date(now.getTime() + 152),
      })
    ).rejects.toThrow('business delivery identity does not match owner')
    expect(
      await service.leaseNextDelivery({
        tenantId: seeded.tenantId,
        leaseOwner: 'p11-worker-c',
        now: new Date(now.getTime() + 1_000),
        leaseDurationMs: 100,
      })
    ).toBeNull()
  })

  it('rejects an expired generation after same-owner ABA reclaim and replays the winner acknowledgement once', async () => {
    const seeded = await fixture()
    const service = new SubprocessResultPersistenceService(db, validator)
    const candidate = terminalCandidate(seeded)
    await service.commitTerminalResult({
      tenantId: seeded.tenantId,
      subprocessId: seeded.subprocessId,
      candidate,
    })

    const leaseOwner = 'p11-worker-same-owner-aba'
    const now = new Date(Date.now() + 1_000)
    const generation1 = await service.leaseNextDelivery({
      tenantId: seeded.tenantId,
      leaseOwner,
      now,
      leaseDurationMs: 100,
    })
    expect(generation1?.lease).toMatchObject({ owner: leaseOwner, generation: 1 })

    const generation2 = await service.leaseNextDelivery({
      tenantId: seeded.tenantId,
      leaseOwner,
      now: new Date(now.getTime() + 100),
      leaseDurationMs: 100,
    })
    expect(generation2?.lease).toMatchObject({ owner: leaseOwner, generation: 2 })
    expect(generation2?.result.id).toBe(generation1?.result.id)
    expect(generation2?.businessDeliveryIdentity).toBe(generation1?.businessDeliveryIdentity)

    await expect(
      service.acknowledgeDelivered({
        tenantId: seeded.tenantId,
        resultId: generation1!.result.id,
        leaseOwner,
        leaseGeneration: generation1!.lease.generation,
        businessDeliveryIdentity: generation1!.businessDeliveryIdentity,
        deliveredAt: new Date(now.getTime() + 101),
      })
    ).rejects.toBeInstanceOf(SubprocessDeliveryFenceError)

    const afterStaleAcknowledgement = await service.loadResult({
      tenantId: seeded.tenantId,
      subprocessId: seeded.subprocessId,
    })
    expect(afterStaleAcknowledgement).toMatchObject({
      id: candidate.id,
      terminalStatus: 'completed',
      result: candidate.result_json,
      outboxState: 'delivering',
      attempt: 2,
      leaseOwner,
      leaseGeneration: 2,
      deliveredAt: null,
    })

    const acknowledgement = {
      tenantId: seeded.tenantId,
      resultId: generation2!.result.id,
      leaseOwner,
      leaseGeneration: generation2!.lease.generation,
      businessDeliveryIdentity: generation2!.businessDeliveryIdentity,
      deliveredAt: new Date(now.getTime() + 150),
    }
    const delivered = await service.acknowledgeDelivered(acknowledgement)
    expect(delivered).toMatchObject({
      id: candidate.id,
      terminalStatus: 'completed',
      result: candidate.result_json,
      outboxState: 'delivered',
      attempt: 2,
      leaseOwner: null,
      leaseGeneration: 2,
      deliveredAt: acknowledgement.deliveredAt,
    })

    const lostAcknowledgementReplay = await service.acknowledgeDelivered(acknowledgement)
    expect(lostAcknowledgementReplay).toEqual(delivered)
    expect(
      await db
        .selectFrom('agent_subprocess_result')
        .select('id')
        .where('tenant_id', '=', seeded.tenantId)
        .where('subprocess_id', '=', seeded.subprocessId)
        .execute()
    ).toEqual([{ id: candidate.id }])
    expect(
      await service.loadResult({
        tenantId: seeded.tenantId,
        subprocessId: seeded.subprocessId,
      })
    ).toEqual(delivered)
  })

  it('uses deterministic backoff and exposes exhausted delivery as blocked', async () => {
    const seeded = await fixture()
    const service = new SubprocessResultPersistenceService(db, validator)
    await service.commitTerminalResult({
      tenantId: seeded.tenantId,
      subprocessId: seeded.subprocessId,
      candidate: terminalCandidate(seeded, {
        terminal_status: 'failed',
        result_json: { failure_ref: 'failure:1' },
      }),
    })
    const now = new Date(Date.now() + 1_000)
    const policy = {
      initialDelayMs: 100,
      multiplier: 2,
      maximumDelayMs: 1_000,
      maximumAttempts: 2,
    }
    const first = await service.leaseNextDelivery({
      tenantId: seeded.tenantId,
      leaseOwner: 'p11-retry-worker',
      now,
      leaseDurationMs: 500,
    })
    const pending = await service.recordDeliveryFailure({
      tenantId: seeded.tenantId,
      resultId: first!.result.id,
      leaseOwner: first!.lease.owner,
      leaseGeneration: first!.lease.generation,
      observedAt: new Date(now.getTime() + 10),
      retryPolicy: policy,
    })
    expect(pending).toMatchObject({
      outboxState: 'pending',
      attempt: 1,
      nextAttemptAt: new Date(now.getTime() + 110),
    })
    expect(
      await service.leaseNextDelivery({
        tenantId: seeded.tenantId,
        leaseOwner: 'p11-early-worker',
        now: new Date(now.getTime() + 109),
        leaseDurationMs: 500,
      })
    ).toBeNull()

    const second = await service.leaseNextDelivery({
      tenantId: seeded.tenantId,
      leaseOwner: 'p11-retry-worker',
      now: new Date(now.getTime() + 110),
      leaseDurationMs: 500,
    })
    const blocked = await service.recordDeliveryFailure({
      tenantId: seeded.tenantId,
      resultId: second!.result.id,
      leaseOwner: second!.lease.owner,
      leaseGeneration: second!.lease.generation,
      observedAt: new Date(now.getTime() + 120),
      retryPolicy: policy,
    })
    expect(blocked).toMatchObject({
      outboxState: 'delivery_blocked',
      attempt: 2,
      blockedReason: 'attempts_exhausted',
    })
  })

  it('leases only within the requested tenant and derives each target from dispatch lineage', async () => {
    const firstTenant = await fixture()
    const secondTenant = await fixture()
    const service = new SubprocessResultPersistenceService(db, validator)
    for (const seeded of [firstTenant, secondTenant]) {
      await service.commitTerminalResult({
        tenantId: seeded.tenantId,
        subprocessId: seeded.subprocessId,
        candidate: terminalCandidate(seeded),
      })
    }

    const leased = await service.leaseNextDelivery({
      tenantId: firstTenant.tenantId,
      leaseOwner: 'p11-tenant-worker',
      now: new Date(Date.now() + 1_000),
      leaseDurationMs: 500,
    })
    expect(leased?.result.tenantId).toBe(firstTenant.tenantId)
    expect(leased?.target).toMatchObject({
      ownerEmployeeId: firstTenant.ownerEmployeeId,
      parentSessionId: firstTenant.parentSessionId,
    })
    expect(leased?.target.ownerEmployeeId).not.toBe(secondTenant.ownerEmployeeId)

    await expect(
      service.commitTerminalResult({
        tenantId: firstTenant.tenantId,
        subprocessId: secondTenant.subprocessId,
        candidate: terminalCandidate(secondTenant, { tenant_id: firstTenant.tenantId }),
      })
    ).rejects.toBeInstanceOf(SubprocessResultConflictError)
  })

  it('keeps a canonical cancelled result and never commits or delivers late post-cancellation output', async () => {
    const seeded = await fixture()
    const service = new SubprocessResultPersistenceService(db, validator)
    await service.commitTerminalResult({
      tenantId: seeded.tenantId,
      subprocessId: seeded.subprocessId,
      candidate: terminalCandidate(seeded, {
        terminal_status: 'cancelled',
        result_json: { cancellation_ref: 'cancellation:1' },
      }),
    })

    // No observation provenance and no journaled cancellation authority: refused visibly, and the
    // cancellation stays the only terminal and delivery winner.
    await expect(
      service.commitTerminalResult({
        tenantId: seeded.tenantId,
        subprocessId: seeded.subprocessId,
        candidate: terminalCandidate(seeded),
      })
    ).resolves.toMatchObject({
      status: 'late_after_cancellation',
      authoritativeTerminalStatus: 'cancelled',
      deliveryTransition: 'none',
      retention: { status: 'unavailable', code: 'SUBPROCESS_LATE_RESULT_OBSERVATION_REQUIRED' },
    })
    await expect(
      service.commitTerminalResult({
        tenantId: seeded.tenantId,
        subprocessId: seeded.subprocessId,
        candidate: terminalCandidate(seeded),
        observation: {
          observedAt: new Date(),
          runtimeRunId: randomUUID(),
          runtimeStepId: randomUUID(),
          producerAttempt: 1,
        },
      })
    ).resolves.toMatchObject({
      status: 'late_after_cancellation',
      retention: {
        status: 'unavailable',
        code: 'SUBPROCESS_LATE_RESULT_CANCELLATION_BINDING_UNAVAILABLE',
      },
    })
    expect(
      await service.loadResult({ tenantId: seeded.tenantId, subprocessId: seeded.subprocessId })
    ).toMatchObject({ terminalStatus: 'cancelled', outboxState: 'pending' })
  })

  it('resolves one exact subprocess wait, delivers one ref-only input, and reconstructs it after restart exactly once', async () => {
    const seeded = await fixture()
    const openedAt = new Date(Date.now() + 1_000)
    const wait = await openSubprocessWait(db, seeded, { now: openedAt })
    const candidate = terminalCandidate(seeded)
    await new SubprocessResultPersistenceService(db, validator).commitTerminalResult({
      tenantId: seeded.tenantId,
      subprocessId: seeded.subprocessId,
      candidate,
    })

    const delivery = await processDueSubprocessResultDeliveries(db, {
      tenantId: seeded.tenantId,
      now: new Date(openedAt.getTime() + 1_000),
      leaseOwner: 'p11-owner-delivery',
    })
    expect(delivery).toMatchObject({
      scanned: 1,
      leased: 1,
      delivered: 1,
      waitsResolved: 1,
      sessionsWoken: 1,
      errors: 0,
    })

    const storedWait = await db
      .selectFrom('agent_session_wait')
      .select(['status', 'resolution_json'])
      .where('tenant_id', '=', seeded.tenantId)
      .where('request_id', '=', wait!.requestId)
      .executeTakeFirstOrThrow()
    expect(storedWait).toMatchObject({
      status: 'resolved',
      resolution_json: { result_id: candidate.id },
    })
    const pending = await db
      .selectFrom('agent_session_pending_event')
      .select(['id', 'event_payload', 'processed_at'])
      .where('tenant_id', '=', seeded.tenantId)
      .where('session_id', '=', seeded.parentSessionId)
      .where('event_type', '=', SUBPROCESS_RESULT_PENDING_EVENT_TYPE)
      .execute()
    expect(pending).toHaveLength(1)
    expect(pending[0]).toMatchObject({
      event_payload: {
        subprocess_ref: { ref_kind: 'subprocess', ref_id: seeded.subprocessId },
        result_ref: { ref_kind: 'subprocess_result', ref_id: candidate.id },
        terminal_status: 'completed',
      },
      processed_at: null,
    })
    expect(pending[0]!.event_payload).not.toHaveProperty('result_json')

    const firstRun = await activateParentRun(db, seeded, new Date(openedAt.getTime() + 2_000))
    const consume = () =>
      consumeSubprocessResultPendingInputs({
        db,
        tenantId: seeded.tenantId,
        sessionId: seeded.parentSessionId,
        runId: firstRun.runId,
        runLeaseOwner: firstRun.owner,
        runLeaseGeneration: firstRun.generation,
        expectedSessionVersion: 1,
        now: () => new Date(openedAt.getTime() + 2_100),
      })
    const firstConsumption = await consume()
    expect(firstConsumption).toMatchObject({
      outcome: 'ready',
      newlyProcessed: 1,
      inputs: [
        {
          resultId: candidate.id,
          subprocessId: seeded.subprocessId,
          terminalStatus: 'completed',
          resultJson: { answer_ref: 'object:answer:1' },
        },
      ],
    })
    const duplicateConsumption = await consume()
    expect(duplicateConsumption).toMatchObject({ outcome: 'ready', newlyProcessed: 0 })
    expect(duplicateConsumption.inputs).toHaveLength(1)

    const block = await db
      .selectFrom('agent_session_context_block')
      .select(['id', 'block_type', 'content'])
      .where('tenant_id', '=', seeded.tenantId)
      .where('session_id', '=', seeded.parentSessionId)
      .where('block_type', '=', SUBPROCESS_RESULT_CONTEXT_BLOCK_TYPE)
      .execute()
    expect(block).toHaveLength(1)
    expect(block[0]!.id).toBe(candidate.id)
    expect(block[0]!.content).not.toContain('answer_ref')

    await db
      .updateTable('agent_session_run')
      .set({ finished_at: new Date(openedAt.getTime() + 3_000) })
      .where('tenant_id', '=', seeded.tenantId)
      .where('id', '=', firstRun.runId)
      .execute()
    const restartedRun = await activateParentRun(db, seeded, new Date(openedAt.getTime() + 4_000))
    const restarted = await consumeSubprocessResultPendingInputs({
      db,
      tenantId: seeded.tenantId,
      sessionId: seeded.parentSessionId,
      runId: restartedRun.runId,
      runLeaseOwner: restartedRun.owner,
      runLeaseGeneration: restartedRun.generation,
      expectedSessionVersion: 1,
      now: () => new Date(openedAt.getTime() + 4_100),
    })
    expect(restarted).toMatchObject({ outcome: 'ready', newlyProcessed: 0 })
    expect(restarted.inputs).toHaveLength(1)
    expect(buildSubprocessResultRuntimeMessage(restarted.inputs[0]!).content).toContain(
      'object:answer:1'
    )
  })

  it('rolls back the business delivery kill window and later converges without duplicate fanout', async () => {
    const seeded = await fixture()
    const candidate = terminalCandidate(seeded)
    const service = new SubprocessResultPersistenceService(db, validator)
    await service.commitTerminalResult({
      tenantId: seeded.tenantId,
      subprocessId: seeded.subprocessId,
      candidate,
    })
    const firstAt = new Date(Date.now() + 1_000)
    let injected = false
    const first = await processDueSubprocessResultDeliveries(db, {
      tenantId: seeded.tenantId,
      now: firstAt,
      leaseOwner: 'p11-kill-worker',
      killBoundary: {
        checkpoint: ({ checkpoint }) => {
          if (!injected && checkpoint === 'after_business_delivery_before_outbox_ack') {
            injected = true
            throw new Error('injected lost ACK kill')
          }
        },
      },
    })
    expect(first).toMatchObject({ delivered: 0, retried: 1, errors: 1 })
    expect(
      await db
        .selectFrom('agent_session_pending_event')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .where('tenant_id', '=', seeded.tenantId)
        .where('session_id', '=', seeded.parentSessionId)
        .where('event_type', '=', SUBPROCESS_RESULT_PENDING_EVENT_TYPE)
        .executeTakeFirstOrThrow()
    ).toMatchObject({ count: '0' })

    const fanoutIds: string[] = []
    const second = await processDueSubprocessResultDeliveries(db, {
      tenantId: seeded.tenantId,
      now: new Date(firstAt.getTime() + 2_000),
      leaseOwner: 'p11-reclaim-worker',
      eventFanout: { publishRealtime: (event) => fanoutIds.push(event.event_id) },
    })
    expect(second).toMatchObject({ delivered: 1, errors: 0 })
    const third = await processDueSubprocessResultDeliveries(db, {
      tenantId: seeded.tenantId,
      now: new Date(firstAt.getTime() + 4_000),
      leaseOwner: 'p11-replay-worker',
      eventFanout: { publishRealtime: (event) => fanoutIds.push(event.event_id) },
    })
    expect(third).toMatchObject({ scanned: 0, delivered: 0, errors: 0 })
    expect(fanoutIds).toHaveLength(1)
    const counts = await Promise.all([
      db
        .selectFrom('agent_subprocess_result')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .where('tenant_id', '=', seeded.tenantId)
        .where('subprocess_id', '=', seeded.subprocessId)
        .where('outbox_state', '=', 'delivered')
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_pending_event')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .where('tenant_id', '=', seeded.tenantId)
        .where('session_id', '=', seeded.parentSessionId)
        .where('event_type', '=', SUBPROCESS_RESULT_PENDING_EVENT_TYPE)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_event')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .where('tenant_id', '=', seeded.tenantId)
        .where('session_id', '=', seeded.parentSessionId)
        .where('event_type', '=', 'subprocess.completed')
        .executeTakeFirstOrThrow(),
    ])
    expect(counts.map((row) => Number(row.count))).toEqual([1, 1, 1])
  })

  it('rolls back business delivery when its unchanged outbox lease expires before ACK', async () => {
    const seeded = await fixture()
    const candidate = terminalCandidate(seeded)
    await new SubprocessResultPersistenceService(db, validator).commitTerminalResult({
      tenantId: seeded.tenantId,
      subprocessId: seeded.subprocessId,
      candidate,
    })
    const first = await processDueSubprocessResultDeliveries(db, {
      tenantId: seeded.tenantId,
      now: new Date(),
      leaseOwner: 'p11-expire-before-ack-worker',
      leaseDurationMs: 10,
      killBoundary: {
        checkpoint: async ({ checkpoint }) => {
          if (checkpoint === 'after_business_delivery_before_outbox_ack') {
            await new Promise((resolve) => setTimeout(resolve, 50))
          }
        },
      },
    })
    expect(first).toMatchObject({ delivered: 0, retried: 0, errors: 1 })
    const afterExpiredAttempt = await db
      .selectFrom('agent_subprocess_result')
      .select(['outbox_state', 'lease_owner'])
      .where('tenant_id', '=', seeded.tenantId)
      .where('id', '=', candidate.id as string)
      .executeTakeFirstOrThrow()
    expect(afterExpiredAttempt).toMatchObject({
      outbox_state: 'delivering',
      lease_owner: 'p11-expire-before-ack-worker',
    })
    expect(
      await db
        .selectFrom('agent_session_pending_event')
        .select('id')
        .where('tenant_id', '=', seeded.tenantId)
        .where('session_id', '=', seeded.parentSessionId)
        .where('event_type', '=', SUBPROCESS_RESULT_PENDING_EVENT_TYPE)
        .execute()
    ).toEqual([])

    const reclaimed = await processDueSubprocessResultDeliveries(db, {
      tenantId: seeded.tenantId,
      now: new Date(Date.now() + 1_000),
      leaseOwner: 'p11-expire-before-ack-reclaimer',
    })
    expect(reclaimed).toMatchObject({ delivered: 1, errors: 0 })
  })

  it('accepts an exact replay pending payload even when jsonb returns a different key order', async () => {
    const seeded = await fixture()
    const candidate = terminalCandidate(seeded)
    await new SubprocessResultPersistenceService(db, validator).commitTerminalResult({
      tenantId: seeded.tenantId,
      subprocessId: seeded.subprocessId,
      candidate,
    })
    await db
      .insertInto('agent_session_pending_event')
      .values({
        id: randomUUID(),
        tenant_id: seeded.tenantId,
        session_id: seeded.parentSessionId,
        event_type: SUBPROCESS_RESULT_PENDING_EVENT_TYPE,
        dedupe_key: `subprocess.result:${candidate.id}`,
        merge_key: SUBPROCESS_RESULT_PENDING_EVENT_TYPE,
        event_payload: sql`jsonb_build_object(
          'terminal_status', 'completed',
          'result_ref', jsonb_build_object('ref_id', ${candidate.id as string}::text, 'ref_kind', 'subprocess_result'),
          'subprocess_ref', jsonb_build_object('ref_id', ${seeded.subprocessId}::text, 'ref_kind', 'subprocess')
        )`,
        created_at: new Date(),
        processed_at: null,
      })
      .execute()

    const delivered = await processDueSubprocessResultDeliveries(db, {
      tenantId: seeded.tenantId,
      now: new Date(Date.now() + 1_000),
      leaseOwner: 'p11-jsonb-replay-worker',
    })
    expect(delivered).toMatchObject({ delivered: 1, retried: 0, errors: 0 })
    const pendingCount = await db
      .selectFrom('agent_session_pending_event')
      .select(({ fn }) => fn.countAll<string>().as('count'))
      .where('tenant_id', '=', seeded.tenantId)
      .where('session_id', '=', seeded.parentSessionId)
      .where('dedupe_key', '=', `subprocess.result:${candidate.id}`)
      .executeTakeFirstOrThrow()
    expect(Number(pendingCount.count)).toBe(1)
  })

  it('activates only verified P11 terminal event producers with exact status semantics', async () => {
    const cases = [
      {
        terminalStatus: 'completed',
        eventType: 'subprocess.completed',
        statusKey: 'completed',
        errorCode: null,
      },
      {
        terminalStatus: 'needs_input',
        eventType: 'subprocess.completed',
        statusKey: 'needs_input',
        errorCode: null,
      },
      {
        terminalStatus: 'failed',
        eventType: 'subprocess.failed',
        statusKey: 'failed',
        errorCode: 'SUBPROCESS_FAILED',
      },
      {
        terminalStatus: 'budget_exhausted',
        eventType: 'subprocess.failed',
        statusKey: 'failed',
        errorCode: 'SUBPROCESS_BUDGET_EXHAUSTED',
      },
      {
        terminalStatus: 'deadline_exceeded',
        eventType: 'subprocess.failed',
        statusKey: 'failed',
        errorCode: 'SUBPROCESS_DEADLINE_EXCEEDED',
      },
      {
        terminalStatus: 'cancelled',
        eventType: null,
        statusKey: null,
        errorCode: null,
      },
    ] as const
    for (const [index, expected] of cases.entries()) {
      const seeded = await fixture()
      const candidate = terminalCandidate(seeded, {
        terminal_status: expected.terminalStatus,
        result_json: { status_ref: `status:${expected.terminalStatus}` },
      })
      await new SubprocessResultPersistenceService(db, validator).commitTerminalResult({
        tenantId: seeded.tenantId,
        subprocessId: seeded.subprocessId,
        candidate,
      })
      const delivery = await processDueSubprocessResultDeliveries(db, {
        tenantId: seeded.tenantId,
        now: new Date(Date.now() + 2_000 + index),
        leaseOwner: `p11-status-${expected.terminalStatus}`,
      })
      expect(delivery).toMatchObject({ delivered: 1, errors: 0 })
      const events = await db
        .selectFrom('agent_session_event')
        .select(['event_type', 'event_payload'])
        .where('tenant_id', '=', seeded.tenantId)
        .where('session_id', '=', seeded.parentSessionId)
        .where('event_type', 'like', 'subprocess.%')
        .execute()
      if (!expected.eventType) {
        expect(events).toEqual([])
        continue
      }
      expect(events).toHaveLength(1)
      expect(events[0]).toMatchObject({
        event_type: expected.eventType,
        event_payload: {
          status_key: expected.statusKey,
          state: expected.terminalStatus,
          result_ref: { ref_kind: 'subprocess_result', ref_id: candidate.id },
        },
      })
      if (expected.errorCode) {
        expect(events[0]!.event_payload).toMatchObject({ error_code: expected.errorCode })
      } else {
        expect(events[0]!.event_payload).not.toHaveProperty('error_code')
      }
    }
  })

  it('makes an ambiguous owner subprocess wait visibly delivery_blocked without choosing semantics', async () => {
    const seeded = await fixture()
    const now = new Date(Date.now() + 1_000)
    await openSubprocessWait(db, seeded, { now })
    const second = await new WaitRequestService(db).openWait({
      kind: 'subprocess',
      refs: {
        tenantId: seeded.tenantId,
        sessionId: seeded.parentSessionId,
        runId: seeded.parentRunId,
        stepId: seeded.parentStepId,
        callId: `p11-ambiguous-${seeded.subprocessId}`,
      },
      payload: { subprocess_id: seeded.subprocessId, dispatch_id: seeded.subprocessId },
      expectedSessionVersion: 1,
      now,
    })
    expect(second.outcome).toBe('opened')
    const candidate = terminalCandidate(seeded)
    await new SubprocessResultPersistenceService(db, validator).commitTerminalResult({
      tenantId: seeded.tenantId,
      subprocessId: seeded.subprocessId,
      candidate,
    })
    const delivery = await processDueSubprocessResultDeliveries(db, {
      tenantId: seeded.tenantId,
      now: new Date(now.getTime() + 1_000),
      leaseOwner: 'p11-ambiguous-wait-worker',
    })
    expect(delivery).toMatchObject({
      delivered: 0,
      deliveryBlocked: 1,
      waitsResolved: 0,
      errors: 0,
    })
    const result = await db
      .selectFrom('agent_subprocess_result')
      .select(['outbox_state', 'blocked_reason'])
      .where('tenant_id', '=', seeded.tenantId)
      .where('id', '=', candidate.id as string)
      .executeTakeFirstOrThrow()
    expect(result).toEqual({
      outbox_state: 'delivery_blocked',
      blocked_reason: 'ambiguous_subprocess_wait',
    })
    const blockedEvent = await db
      .selectFrom('agent_session_event')
      .select(['event_type', 'event_payload'])
      .where('tenant_id', '=', seeded.tenantId)
      .where('session_id', '=', seeded.parentSessionId)
      .where('event_type', '=', 'subprocess.delivery_blocked')
      .executeTakeFirstOrThrow()
    expect(blockedEvent.event_payload).toMatchObject({
      status_key: 'blocked',
      error_code: 'SUBPROCESS_DELIVERY_BLOCKED',
      result_ref: { ref_id: candidate.id },
    })
  })

  it.each(['completed', 'escalated'] as const)(
    'never reactivates a %s parent or appends a post-terminal wait/result lifecycle event',
    async (terminalStatus) => {
      const seeded = await fixture()
      const now = new Date(Date.now() + 2_000)
      await openSubprocessWait(db, seeded, {
        now: new Date(now.getTime() - 2_000),
        deadlineAt: new Date(now.getTime() - 1_000),
      })
      await db
        .updateTable('agent_session')
        .set({ status: terminalStatus, lock_status: 'idle', next_recheck_at: null } as never)
        .where('tenant_id', '=', seeded.tenantId)
        .where('id', '=', seeded.parentSessionId)
        .execute()

      const waitSweep = await processDueAgentSessionWaits(db, {
        tenantId: seeded.tenantId,
        now,
      })
      expect(waitSweep).toMatchObject({ expired: 1, sessionsWoken: 0 })
      const candidate = terminalCandidate(seeded)
      await new SubprocessResultPersistenceService(db, validator).commitTerminalResult({
        tenantId: seeded.tenantId,
        subprocessId: seeded.subprocessId,
        candidate,
      })
      const delivery = await processDueSubprocessResultDeliveries(db, {
        tenantId: seeded.tenantId,
        now: new Date(now.getTime() + 1_000),
        leaseOwner: `p11-terminal-${terminalStatus}`,
      })
      expect(delivery).toMatchObject({
        delivered: 0,
        deliveryBlocked: 1,
        sessionsWoken: 0,
        eventsPersisted: 0,
        errors: 0,
      })
      const session = await db
        .selectFrom('agent_session')
        .select(['status', 'next_recheck_at'])
        .where('tenant_id', '=', seeded.tenantId)
        .where('id', '=', seeded.parentSessionId)
        .executeTakeFirstOrThrow()
      expect(session).toEqual({ status: terminalStatus, next_recheck_at: null })
      const result = await db
        .selectFrom('agent_subprocess_result')
        .select(['outbox_state', 'blocked_reason'])
        .where('tenant_id', '=', seeded.tenantId)
        .where('id', '=', candidate.id as string)
        .executeTakeFirstOrThrow()
      expect(result).toEqual({
        outbox_state: 'delivery_blocked',
        blocked_reason: 'parent_session_terminal',
      })
      const [events, pending] = await Promise.all([
        db
          .selectFrom('agent_session_event')
          .select('event_type')
          .where('tenant_id', '=', seeded.tenantId)
          .where('session_id', '=', seeded.parentSessionId)
          .execute(),
        db
          .selectFrom('agent_session_pending_event')
          .select('event_type')
          .where('tenant_id', '=', seeded.tenantId)
          .where('session_id', '=', seeded.parentSessionId)
          .execute(),
      ])
      expect(events).toEqual([])
      expect(pending).toEqual([])
    }
  )

  it('does not resurrect an already-expired subprocess wait or enqueue the parent twice in one tick', async () => {
    const seeded = await fixture()
    const now = new Date(Date.now() + 2_000)
    const wait = await openSubprocessWait(db, seeded, {
      now: new Date(now.getTime() - 2_000),
      deadlineAt: new Date(now.getTime() - 1_000),
    })
    const candidate = terminalCandidate(seeded)
    await new SubprocessResultPersistenceService(db, validator).commitTerminalResult({
      tenantId: seeded.tenantId,
      subprocessId: seeded.subprocessId,
      candidate,
    })

    const due = await processDueAgentSessionWaits(db, { tenantId: seeded.tenantId, now })
    const delivery = await processDueSubprocessResultDeliveries(db, {
      tenantId: seeded.tenantId,
      now,
      leaseOwner: 'p11-after-p07-worker',
    })
    expect(due).toMatchObject({ expired: 1, sessionsWoken: 1 })
    expect(delivery).toMatchObject({ delivered: 1, waitsResolved: 0, sessionsWoken: 0 })
    const storedWait = await db
      .selectFrom('agent_session_wait')
      .select('status')
      .where('tenant_id', '=', seeded.tenantId)
      .where('request_id', '=', wait!.requestId)
      .executeTakeFirstOrThrow()
    expect(storedWait.status).toBe('expired')
    const pendingTypes = await db
      .selectFrom('agent_session_pending_event')
      .select('event_type')
      .where('tenant_id', '=', seeded.tenantId)
      .where('session_id', '=', seeded.parentSessionId)
      .orderBy('event_type', 'asc')
      .execute()
    expect(pendingTypes.map((row) => row.event_type)).toEqual([
      SUBPROCESS_RESULT_PENDING_EVENT_TYPE,
      'wait.expired',
    ])
  })

  it('re-observes time after leasing and refuses a commit authorized only by the scan timestamp', async () => {
    const seeded = await fixture()
    const candidate = terminalCandidate(seeded)
    await new SubprocessResultPersistenceService(db, validator).commitTerminalResult({
      tenantId: seeded.tenantId,
      subprocessId: seeded.subprocessId,
      candidate,
    })
    const scanAt = new Date(Date.now() + 1_000)
    const observations = [
      scanAt,
      new Date(scanAt.getTime() + 1),
      new Date(scanAt.getTime() + 10),
      new Date(scanAt.getTime() + 11),
    ]
    const first = await processDueSubprocessResultDeliveries(db, {
      tenantId: seeded.tenantId,
      leaseOwner: 'p11-advancing-clock-worker',
      leaseDurationMs: 5,
      clock: () => observations.shift() ?? new Date(scanAt.getTime() + 12),
    })
    expect(first).toMatchObject({ scanned: 1, leased: 1, delivered: 0, errors: 1 })
    const afterExpiredAttempt = await db
      .selectFrom('agent_subprocess_result')
      .select(['outbox_state', 'lease_until'])
      .where('tenant_id', '=', seeded.tenantId)
      .where('id', '=', candidate.id as string)
      .executeTakeFirstOrThrow()
    expect(afterExpiredAttempt.outbox_state).toBe('delivering')
    expect(afterExpiredAttempt.lease_until!.getTime()).toBeLessThan(scanAt.getTime() + 10)
    expect(
      await db
        .selectFrom('agent_session_pending_event')
        .select('id')
        .where('tenant_id', '=', seeded.tenantId)
        .where('session_id', '=', seeded.parentSessionId)
        .where('event_type', '=', SUBPROCESS_RESULT_PENDING_EVENT_TYPE)
        .execute()
    ).toEqual([])

    const reclaimed = await processDueSubprocessResultDeliveries(db, {
      tenantId: seeded.tenantId,
      now: new Date(scanAt.getTime() + 20),
      leaseOwner: 'p11-expired-lease-reclaimer',
    })
    expect(reclaimed).toMatchObject({ scanned: 1, leased: 1, delivered: 1, errors: 0 })
  })

  it('reconstructs the newest five historical results after restart with a UUID tie-break independent of Unicode content', async () => {
    const parent = await fixture()
    const dispatches = [parent]
    for (let index = 1; index < 6; index += 1) {
      dispatches.push(await seedSiblingDispatch(db, parent, index))
    }
    const resultIds = dispatches.map(
      (_, index) => `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`
    )
    const labels = ['Zulu', 'Äther', '東京', '😀', 'alpha', 'Ωmega']
    const service = new SubprocessResultPersistenceService(db, validator)
    for (const [index, dispatch] of dispatches.entries()) {
      await service.commitTerminalResult({
        tenantId: dispatch.tenantId,
        subprocessId: dispatch.subprocessId,
        candidate: terminalCandidate(dispatch, {
          id: resultIds[index],
          result_json: { index, label: labels[index] },
        }),
      })
    }
    const deliveredAt = new Date(Date.now() + 2_000)
    const delivery = await processDueSubprocessResultDeliveries(db, {
      tenantId: parent.tenantId,
      now: deliveredAt,
      leaseOwner: 'p11-history-window-worker',
    })
    expect(delivery).toMatchObject({ scanned: 6, delivered: 6, errors: 0 })
    const run = await activateParentRun(db, parent, new Date(deliveredAt.getTime() + 1_000))
    const first = await consumeSubprocessResultPendingInputs({
      db,
      tenantId: parent.tenantId,
      sessionId: parent.parentSessionId,
      runId: run.runId,
      runLeaseOwner: run.owner,
      runLeaseGeneration: run.generation,
      expectedSessionVersion: 1,
    })
    expect(first).toMatchObject({ outcome: 'ready', newlyProcessed: 6 })
    expect(first.inputs.map((input) => input.resultId)).toEqual(resultIds.slice(1))
    expect(first.inputs.at(-1)?.resultId).toBe(resultIds.at(-1))
    const durableCounts = await Promise.all([
      db
        .selectFrom('agent_session_pending_event')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .where('tenant_id', '=', parent.tenantId)
        .where('session_id', '=', parent.parentSessionId)
        .where('event_type', '=', SUBPROCESS_RESULT_PENDING_EVENT_TYPE)
        .where('processed_at', 'is not', null)
        .executeTakeFirstOrThrow(),
      db
        .selectFrom('agent_session_context_block')
        .select(({ fn }) => fn.countAll<string>().as('count'))
        .where('tenant_id', '=', parent.tenantId)
        .where('session_id', '=', parent.parentSessionId)
        .where('block_type', '=', SUBPROCESS_RESULT_CONTEXT_BLOCK_TYPE)
        .executeTakeFirstOrThrow(),
    ])
    expect(durableCounts.map((row) => Number(row.count))).toEqual([6, 6])

    await db
      .updateTable('agent_session_run')
      .set({ finished_at: new Date(deliveredAt.getTime() + 2_000) })
      .where('tenant_id', '=', parent.tenantId)
      .where('id', '=', run.runId)
      .execute()
    const restartedRun = await activateParentRun(
      db,
      parent,
      new Date(deliveredAt.getTime() + 3_000)
    )
    const restarted = await consumeSubprocessResultPendingInputs({
      db,
      tenantId: parent.tenantId,
      sessionId: parent.parentSessionId,
      runId: restartedRun.runId,
      runLeaseOwner: restartedRun.owner,
      runLeaseGeneration: restartedRun.generation,
      expectedSessionVersion: 1,
    })
    expect(restarted).toMatchObject({ outcome: 'ready', newlyProcessed: 0 })
    expect(restarted.inputs.map((input) => input.resultId)).toEqual(resultIds.slice(1))
  })

  it('rolls back result projection when the unchanged parent lease expires at write time', async () => {
    const parent = await fixture()
    const candidate = terminalCandidate(parent)
    const startedAt = new Date()
    await new SubprocessResultPersistenceService(db, validator).commitTerminalResult({
      tenantId: parent.tenantId,
      subprocessId: parent.subprocessId,
      candidate,
    })
    await processDueSubprocessResultDeliveries(db, {
      tenantId: parent.tenantId,
      now: new Date(startedAt.getTime() + 1_000),
      leaseOwner: 'p11-write-time-fence-delivery',
    })
    const run = await activateParentRun(db, parent, new Date(startedAt.getTime() + 2_000))
    const observations = [
      new Date(startedAt.getTime() + 30_000),
      new Date(startedAt.getTime() + 120_000),
    ]
    let observation = 0

    const result = await consumeSubprocessResultPendingInputs({
      db,
      tenantId: parent.tenantId,
      sessionId: parent.parentSessionId,
      runId: run.runId,
      runLeaseOwner: run.owner,
      runLeaseGeneration: run.generation,
      expectedSessionVersion: 1,
      now: () => observations[Math.min(observation++, observations.length - 1)]!,
    })

    expect(result).toEqual({ outcome: 'fenced', inputs: [] })
    const pending = await db
      .selectFrom('agent_session_pending_event')
      .select('processed_at')
      .where('tenant_id', '=', parent.tenantId)
      .where('session_id', '=', parent.parentSessionId)
      .where('event_type', '=', SUBPROCESS_RESULT_PENDING_EVENT_TYPE)
      .executeTakeFirstOrThrow()
    expect(pending.processed_at).toBeNull()
    const projection = await db
      .selectFrom('agent_session_context_block')
      .select('id')
      .where('tenant_id', '=', parent.tenantId)
      .where('session_id', '=', parent.parentSessionId)
      .where('block_type', '=', SUBPROCESS_RESULT_CONTEXT_BLOCK_TYPE)
      .execute()
    expect(projection).toEqual([])
  })

  it('fails closed on a forged cross-tenant result ref without processing or projecting it', async () => {
    const owner = await fixture()
    const foreign = await fixture()
    const candidate = terminalCandidate(owner)
    await new SubprocessResultPersistenceService(db, validator).commitTerminalResult({
      tenantId: owner.tenantId,
      subprocessId: owner.subprocessId,
      candidate,
    })
    await processDueSubprocessResultDeliveries(db, {
      tenantId: owner.tenantId,
      now: new Date(Date.now() + 1_000),
      leaseOwner: 'p11-owner-worker',
    })
    const forgedId = randomUUID()
    await db
      .insertInto('agent_session_pending_event')
      .values({
        id: forgedId,
        tenant_id: foreign.tenantId,
        session_id: foreign.parentSessionId,
        event_type: SUBPROCESS_RESULT_PENDING_EVENT_TYPE,
        dedupe_key: `subprocess.result:${candidate.id}`,
        merge_key: SUBPROCESS_RESULT_PENDING_EVENT_TYPE,
        event_payload: {
          subprocess_ref: { ref_kind: 'subprocess', ref_id: owner.subprocessId },
          result_ref: { ref_kind: 'subprocess_result', ref_id: candidate.id },
          terminal_status: 'completed',
        },
        created_at: new Date(),
        processed_at: null,
      })
      .execute()
    const run = await activateParentRun(db, foreign, new Date(Date.now() + 2_000))
    await expect(
      consumeSubprocessResultPendingInputs({
        db,
        tenantId: foreign.tenantId,
        sessionId: foreign.parentSessionId,
        runId: run.runId,
        runLeaseOwner: run.owner,
        runLeaseGeneration: run.generation,
        expectedSessionVersion: 1,
      })
    ).rejects.toThrow('foreign, forged, or undelivered')
    const pending = await db
      .selectFrom('agent_session_pending_event')
      .select('processed_at')
      .where('tenant_id', '=', foreign.tenantId)
      .where('id', '=', forgedId)
      .executeTakeFirstOrThrow()
    expect(pending.processed_at).toBeNull()
    const blocks = await db
      .selectFrom('agent_session_context_block')
      .select('id')
      .where('tenant_id', '=', foreign.tenantId)
      .where('session_id', '=', foreign.parentSessionId)
      .where('block_type', '=', SUBPROCESS_RESULT_CONTEXT_BLOCK_TYPE)
      .execute()
    expect(blocks).toEqual([])
  })

  it('fails closed on a same-tenant result ref projected into a different parent session', async () => {
    const owner = await fixture()
    const candidate = terminalCandidate(owner)
    await new SubprocessResultPersistenceService(db, validator).commitTerminalResult({
      tenantId: owner.tenantId,
      subprocessId: owner.subprocessId,
      candidate,
    })
    await processDueSubprocessResultDeliveries(db, {
      tenantId: owner.tenantId,
      now: new Date(Date.now() + 1_000),
      leaseOwner: 'p11-same-tenant-parent-delivery',
    })

    const differentParentSessionId = randomUUID()
    const now = new Date()
    await db
      .insertInto('agent_session')
      .values({
        id: differentParentSessionId,
        tenant_id: owner.tenantId,
        session_type: 'task',
        source_entity_type: 'task',
        source_entity_id: randomUUID(),
        agent_id: owner.ownerEmployeeId,
        agent_loop_version: 'canonical',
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
    const differentParent = { ...owner, parentSessionId: differentParentSessionId }
    const run = await activateParentRun(db, differentParent, now)
    const pendingEventId = randomUUID()
    const metadata = {
      schema: SUBPROCESS_RESULT_PENDING_INPUT_SCHEMA,
      pending_event_id: pendingEventId,
      subprocess_ref: { ref_kind: 'subprocess', ref_id: owner.subprocessId },
      result_ref: { ref_kind: 'subprocess_result', ref_id: candidate.id as string },
      terminal_status: 'completed',
    }
    await db
      .insertInto('agent_session_context_block')
      .values({
        id: candidate.id as string,
        tenant_id: owner.tenantId,
        session_id: differentParentSessionId,
        block_type: SUBPROCESS_RESULT_CONTEXT_BLOCK_TYPE,
        generation: 0,
        content: JSON.stringify({
          schema: SUBPROCESS_RESULT_PENDING_INPUT_SCHEMA,
          subprocess_ref: metadata.subprocess_ref,
          result_ref: metadata.result_ref,
          terminal_status: metadata.terminal_status,
        }),
        metadata,
        created_at: now,
      } as never)
      .execute()

    await expect(
      consumeSubprocessResultPendingInputs({
        db,
        tenantId: owner.tenantId,
        sessionId: differentParentSessionId,
        runId: run.runId,
        runLeaseOwner: run.owner,
        runLeaseGeneration: run.generation,
        expectedSessionVersion: 1,
      })
    ).rejects.toThrow('result context block')
  })
})
