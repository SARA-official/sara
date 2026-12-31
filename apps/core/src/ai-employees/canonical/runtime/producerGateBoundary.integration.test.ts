import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'

import type { Database } from '../../../config/database'
import {
  cleanupTenant,
  createTenantContextTestDb,
  createTestDb,
  ensureTenant,
  id,
} from '../../../tests/heartbeat/test-fixtures'
import { emitRuntimeEvent } from './emitRuntimeEvent'
import { beginStepRecord, recoverInterruptedAgentRunSteps, settleStepRecord } from './stepRecovery'
import { runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import {
  RunAlreadyTerminalError,
  readRunCancellationState,
  writeRunTerminalState,
} from './runTerminalGuards'
import { RunLeaseLostError } from './RunLeaseService'

/**
 * The E08 Phase B acceptance probe against the applied Schema V1 shape.
 *
 * Phase B restored four write paths that the 2026-08-17 withdrawal had removed, each behind
 * `isAgentRuntimeDurabilityReady`. The non-negotiable is that **with the gate closed the producers
 * behave exactly as they did before the restore**, even though the additive columns are now applied.
 * Schema presence and producer activation are separate gates. TD-034 is what happens when that is
 * assumed instead of measured: a durable dependency on the path every turn takes, against a database
 * that does not carry it, and the whole AI-employee product answers HTTP 400 for three days.
 *
 * ## Why this suite applies no `DRAFT_*.sql`
 *
 * This suite uses the isolated test database provisioned from the canonical Schema V1 migration
 * train, including `V20260918162300__agent_session_event_envelope.sql`. The five nullable envelope
 * columns are therefore present. The fixture guard below requires those applied columns rather
 * than refusing them, so a passing durable pole cannot depend on another suite applying a draft.
 *
 * ## Both poles
 *
 * A probe that only ever sees the legacy pole cannot distinguish a working gate from an absent one.
 * The first event test proves that a closed gate leaves the envelope columns unused; the final test
 * forces the durable pole, verifies its sequence and event id, and retries the same id to prove
 * deduplication. Together they show that migration presence does not silently activate producers,
 * while the enabled branch works against the applied schema.
 *
 * ## Run this file in its own invocation
 *
 * The test database is shared by every suite in one Vitest run. Running this path alone keeps the
 * measurement tied to the migration-provisioned fixture, independent of any sibling suite setup.
 */

const tenantId = id()
const agentId = id()
const sessionId = id()
const runId = id()

const LEASE_OWNER = 'e08-phase-b-probe'
const LEASE_GENERATION = 1

const db: Kysely<Database> = createTestDb()

async function insertRun(withLease: boolean): Promise<void> {
  const now = new Date()
  await db
    .insertInto('agent_session_run')
    .values({
      id: runId,
      session_id: sessionId,
      tenant_id: tenantId,
      run_type: 'task',
      execution_mode: 'native',
      agent_loop_version: 'canonical',
      started_at: now,
      finished_at: null,
      created_at: now,
      updated_at: now,
      ...(withLease
        ? {
            lease_owner: LEASE_OWNER,
            lease_expires_at: new Date(now.getTime() + 600_000),
            lease_generation: LEASE_GENERATION,
          }
        : {}),
    } as never)
    .execute()
}

/**
 * Refuses an old or incomplete fixture before the producer probes run. The durable pole must be
 * measured against the columns installed by the canonical migration, not columns supplied by a
 * test-specific draft.
 */
async function assertAppliedSchemaFixture(): Promise<void> {
  const columns = await sql<{ table_name: string; column_name: string }>`
    select table_name, column_name
    from information_schema.columns
    where table_schema = 'public'
      and table_name in ('agent_session_run', 'agent_session_step', 'agent_session_event')
  `.execute(db)
  const present = new Set(columns.rows.map((row) => `${row.table_name}.${row.column_name}`))

  const requiredColumns = [
    'agent_session_run.lease_owner',
    'agent_session_step.checkpoint_json',
    'agent_session_event.event_id',
    'agent_session_event.sequence',
    'agent_session_event.step_id',
    'agent_session_event.expected_next_within_ms',
    'agent_session_event.occurred_at',
  ]
  const missing = requiredColumns.filter((column) => !present.has(column))
  if (missing.length > 0) {
    throw new Error(
      `Required applied Schema V1 columns are missing: ${missing.join(', ')}. This suite requires the canonical agent_session_event envelope migration.`
    )
  }
}

describe('the durability gate on the canonical producers', () => {
  beforeAll(async () => {
    // The environment this suite runs in is the environment every live process runs in.
    expect(process.env.AGENT_RUNTIME_DURABILITY_ENABLED).toBeUndefined()
    await assertAppliedSchemaFixture()

    const now = new Date()
    await ensureTenant(db, tenantId)
    await db
      .insertInto('agent')
      .values({
        id: agentId,
        tenant_id: tenantId,
        name: 'e08-phase-b-probe',
        agent_key: `e08-${agentId}`,
        display_name: 'E08 Phase B Probe',
        role: 'communicator',
        capabilities: [],
        active_projects: [],
        status: 'active',
        created_by: 'system',
        created_at: now,
        updated_at: now,
      } as never)
      .execute()
    await db
      .insertInto('agent_session')
      .values({
        id: sessionId,
        tenant_id: tenantId,
        session_type: 'task',
        source_entity_type: 'task',
        source_entity_id: id(),
        agent_id: agentId,
      } as never)
      .execute()
  })

  afterAll(async () => {
    await db.deleteFrom('agent_session_step').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('agent_session_event').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('agent_session_run').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('agent_session').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('agent').where('tenant_id', '=', tenantId).execute()
    await cleanupTenant(db, tenantId)
    await db.destroy()
  })

  beforeEach(async () => {
    await db.deleteFrom('agent_session_step').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('agent_session_event').where('tenant_id', '=', tenantId).execute()
    await db.deleteFrom('agent_session_run').where('tenant_id', '=', tenantId).execute()
  })

  it('keeps the legacy event insert when durability is disabled on the migrated schema', async () => {
    const emitted = await emitRuntimeEvent(
      {
        tenant_id: tenantId,
        session_id: sessionId,
        type: 'run.started',
        payload_json: { status_key: 'running', run_index: 1 },
      } as never,
      { db }
    )

    // Envelope columns exist, but a closed gate still writes only the legacy columns: no ordinal
    // is allocated and no event_id is persisted for deduplication.
    expect(emitted.event.sequence).toBeNull()
    expect(emitted.deduplicated).toBe(false)

    const rows = await db
      .selectFrom('agent_session_event')
      .select([
        'id',
        'event_type',
        'event_id',
        'sequence',
        'step_id',
        'expected_next_within_ms',
        'occurred_at',
      ])
      .where('tenant_id', '=', tenantId)
      .execute()
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({
      event_type: 'run.started',
      event_id: null,
      sequence: null,
      step_id: null,
      expected_next_within_ms: null,
      occurred_at: null,
    })
  })

  it('writes and settles a step without a lease fence', async () => {
    await insertRun(false)

    const stepId = await beginStepRecord(
      {
        db,
        sessionId,
        tenantId,
        runId,
        runLeaseOwner: LEASE_OWNER,
        runLeaseGeneration: LEASE_GENERATION,
        stepIndex: 1,
        toolCallId: 'probe-call-1',
        toolKey: 'task_list',
        inputJson: {},
        normalizedInputJson: {},
      },
      { startedAt: new Date() }
    )

    // A run row with no lease value at all still accepts the write: with the gate closed the
    // statement carries no lease predicate, which is the behaviour every run on `dev` depends on.
    const afterBegin = await db
      .selectFrom('agent_session_step')
      .select(['result_status', 'status', 'completed_at'])
      .where('id', '=', stepId)
      .executeTakeFirstOrThrow()
    expect(afterBegin.result_status).toBe('running')
    // The durable lifecycle columns exist but are left to their defaults, not written.
    expect(afterBegin.completed_at).toBeNull()

    await settleStepRecord({
      db,
      tenantId,
      runId,
      runLeaseOwner: LEASE_OWNER,
      runLeaseGeneration: LEASE_GENERATION,
      stepId,
      toolKey: 'task_list',
      resultStatus: 'success',
      resultJson: { ok: true },
      latencyMs: 5,
      actionLogId: null,
    })

    const afterSettle = await db
      .selectFrom('agent_session_step')
      .select(['result_status', 'completed_at'])
      .where('id', '=', stepId)
      .executeTakeFirstOrThrow()
    expect(afterSettle.result_status).toBe('success')
    expect(afterSettle.completed_at).toBeNull()
  })

  it('terminalizes a run once, and refuses the second write, with no lease fence', async () => {
    await insertRun(false)

    await writeRunTerminalState({ tenantId: tenantId,
      db,
      runId,
      patch: { finished_at: new Date(), stop_reason: 'completed', updated_at: new Date() },
      leaseFence: null,
    })
    await expect(
      writeRunTerminalState({ tenantId: tenantId,
        db,
        runId,
        patch: { finished_at: new Date(), stop_reason: 'completed', updated_at: new Date() },
        leaseFence: null,
      })
    ).rejects.toBeInstanceOf(RunAlreadyTerminalError)
  })

  it('polls cancellation state without reading a lease column', async () => {
    await insertRun(false)

    await expect(readRunCancellationState({ tenantId: tenantId, db, runId })).resolves.toEqual({
      decision_state_after: null,
      stop_reason: null,
    })
  })

  it('fences the terminal write and the cancellation poll on the applied lease columns', async () => {
    await insertRun(true)
    const fence = { owner: LEASE_OWNER, generation: LEASE_GENERATION }

    // The lease columns ARE applied, so the durable branch works here and the fence is real:
    // a foreign generation is refused, the owning one is not.
    await expect(
      readRunCancellationState({ tenantId: tenantId, db, runId, leaseFence: { owner: 'someone-else', generation: 7 } })
    ).rejects.toBeInstanceOf(RunLeaseLostError)
    await expect(readRunCancellationState({ tenantId: tenantId, db, runId, leaseFence: fence })).resolves.toEqual({
      decision_state_after: null,
      stop_reason: null,
    })

    await expect(
      writeRunTerminalState({ tenantId: tenantId,
        db,
        runId,
        patch: { finished_at: new Date(), updated_at: new Date() },
        leaseFence: { owner: 'someone-else', generation: 7 },
      })
    ).rejects.toBeInstanceOf(RunLeaseLostError)

    await writeRunTerminalState({ tenantId: tenantId,
      db,
      runId,
      patch: { finished_at: new Date(), stop_reason: 'completed', updated_at: new Date() },
      leaseFence: fence,
    })
  })

  it('writes and deduplicates the event envelope when durability is enabled', async () => {
    const eventId = id()
    const draft = {
      tenant_id: tenantId,
      session_id: sessionId,
      event_id: eventId,
      type: 'run.started',
      payload_json: { status_key: 'running', run_index: 1 },
    } as never

    const emitted = await emitRuntimeEvent(draft, { db, durabilityReady: true })
    expect(emitted.deduplicated).toBe(false)
    expect(emitted.event.event_id).toBe(eventId)
    expect(emitted.event.sequence).toBe('1')

    const retried = await emitRuntimeEvent(draft, { db, durabilityReady: true })
    expect(retried.deduplicated).toBe(true)
    expect(retried.event.event_id).toBe(eventId)
    expect(retried.event.sequence).toBe(emitted.event.sequence)

    const rows = await db
      .selectFrom('agent_session_event')
      .select(['event_id', 'sequence', 'event_type'])
      .where('tenant_id', '=', tenantId)
      .execute()
    expect(rows).toHaveLength(1)
    expect(rows[0]!.event_id).toBe(eventId)
    expect(String(rows[0]!.sequence)).toBe('1')
    expect(rows[0]!.event_type).toBe('run.started')
  })

  it('retires only old stepless NULL-lease non-active runs once under tenant-scoped sara_app', async () => {
    const keys = {
      old: id(),
      young: id(),
      stepped: id(),
      leased: id(),
      expired: id(),
      terminal: id(),
      active: id(),
    }
    const now = new Date()
    const old = new Date(now.getTime() - 31 * 24 * 60 * 60_000)
    const young = new Date(now.getTime() - 29 * 24 * 60 * 60_000)
    const originalError = { error_code: 'ORIGINAL_SETUP_FAILURE', retained: true }
    for (const [kind, runKey] of Object.entries(keys)) {
      await db
        .insertInto('agent_session_run')
        .values({
          id: runKey,
          session_id: sessionId,
          tenant_id: tenantId,
          run_type: 'task',
          execution_mode: 'native',
          agent_loop_version: 'canonical',
          started_at: old,
          created_at: old,
          updated_at: kind === 'young' ? young : old,
          lease_owner: kind === 'leased' || kind === 'expired' ? LEASE_OWNER : null,
          lease_expires_at:
            kind === 'leased'
              ? new Date(now.getTime() + 60_000)
              : kind === 'expired'
                ? new Date(now.getTime() - 60_000)
                : null,
          finished_at: kind === 'terminal' ? old : null,
          stop_reason: kind === 'terminal' ? 'final' : null,
          decision_state_before: 'needs_follow_up',
          decision_state_after: null,
          error_json: originalError,
          cumulative_prompt_tokens: 7,
          cumulative_completion_tokens: 11,
          executed_action_count: 3,
        } as never)
        .execute()
    }
    await db
      .updateTable('agent_session')
      .set({ active_run_id: keys.active })
      .where('id', '=', sessionId)
      .execute()
    const stepId = await beginStepRecord(
      {
        db,
        sessionId,
        tenantId,
        runId: keys.stepped,
        runLeaseOwner: LEASE_OWNER,
        runLeaseGeneration: LEASE_GENERATION,
        stepIndex: 1,
        toolCallId: 'historical-completed-read',
        toolKey: 'task_list',
        inputJson: {},
        normalizedInputJson: {},
      },
      { startedAt: old }
    )
    await settleStepRecord({
      db,
      tenantId,
      runId: keys.stepped,
      runLeaseOwner: LEASE_OWNER,
      runLeaseGeneration: LEASE_GENERATION,
      stepId,
      toolKey: 'task_list',
      resultStatus: 'success',
      resultJson: { retained: true },
      latencyMs: 1,
      actionLogId: null,
    })
    const readRows = () =>
      db
        .selectFrom('agent_session_run')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .orderBy('id')
        .execute()
    const before = await readRows()
    const runtimeDb = createTenantContextTestDb()
    const activationBefore = process.env.AGENT_RUNTIME_DURABILITY_ENABLED
    try {
      await runWithDatabaseTenantContext(
        { tenantId, userId: null, tenantRole: 'worker', isPlatformAdmin: false },
        async () => {
          const identity = await sql<{ current_user: string }>`SELECT current_user`.execute(
            runtimeDb
          )
          expect(identity.rows[0]?.current_user).toBe('sara_app')

          // A closed producer gate must not run even on the fully migrated schema.
          delete process.env.AGENT_RUNTIME_DURABILITY_ENABLED
          await recoverInterruptedAgentRunSteps({ db: runtimeDb, tenantId })
          expect(await readRows()).toEqual(before)

          process.env.AGENT_RUNTIME_DURABILITY_ENABLED = '1'
          // Explicit foreign-tenant scope cannot see or retire this tenant's candidate.
          await recoverInterruptedAgentRunSteps({ db: runtimeDb, tenantId: id() })
          expect(await readRows()).toEqual(before)

          await recoverInterruptedAgentRunSteps({ db: runtimeDb, tenantId, limit: 1 })
          const after = await readRows()
          const retired = after.find((row) => row.id === keys.old)!
          expect(retired.finished_at).toBeInstanceOf(Date)
          expect(retired).toMatchObject({
            stop_reason: 'historical_orphan_retired',
            decision_state_after: 'blocked',
            cumulative_prompt_tokens: 7,
            cumulative_completion_tokens: 11,
            executed_action_count: 3,
            lease_owner: null,
            lease_expires_at: null,
            error_json: {
              error_code: 'HISTORICAL_ORPHAN_RUN_RETIRED',
              previous_state: {
                decision_state_before: 'needs_follow_up',
                decision_state_after: null,
                stop_reason: null,
                error_json: originalError,
              },
            },
          })
          for (const unchanged of before.filter((row) => row.id !== keys.old)) {
            expect(after.find((row) => row.id === unchanged.id)).toEqual(unchanged)
          }
          expect(
            await db
              .selectFrom('agent_session')
              .select('active_run_id')
              .where('id', '=', sessionId)
              .executeTakeFirstOrThrow()
          ).toEqual({ active_run_id: keys.active })
          expect(
            await db
              .selectFrom('agent_session_step')
              .select(['id', 'status', 'result_json'])
              .where('id', '=', stepId)
              .executeTakeFirstOrThrow()
          ).toMatchObject({ id: stepId, result_json: { retained: true } })

          await recoverInterruptedAgentRunSteps({ db: runtimeDb, tenantId })
          expect(await readRows()).toEqual(after)
        }
      )
    } finally {
      if (activationBefore === undefined) delete process.env.AGENT_RUNTIME_DURABILITY_ENABLED
      else process.env.AGENT_RUNTIME_DURABILITY_ENABLED = activationBefore
      await runtimeDb.destroy()
    }
  })
})
