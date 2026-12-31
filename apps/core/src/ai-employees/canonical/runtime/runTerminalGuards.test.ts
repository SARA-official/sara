import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import type { CompiledQuery, DatabaseConnection, Driver, QueryResult } from 'kysely'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../../../config/database'
import { currentStepTimingsSnapshot, recordStepTiming, timeStepAwait, withStepTimings } from './stepTimings'
import {
  DOUBLE_TERMINALIZATION_REFUSED_TOKEN,
  RunAlreadyTerminalError,
  RunRecordMissingError,
  readRunCancellationState,
  reportRefusedDoubleTerminalization,
  whereRunLeaseHeld,
  writeRunTerminalState,
  writeRunToolScopeSnapshot,
} from './runTerminalGuards'

/**
 * The two applied-column guards on `agent_session_run`, driven for real.
 *
 * ## No database, and no DRAFT migration
 *
 * This suite opens no connection, applies no migration, and in particular does not apply any of the
 * `supabase/migrations/DRAFT_*.sql` files. That matters here specifically:
 * `stepRecovery.integration.test.ts` applies those three DRAFT files in its own setup, which creates
 * the P06/P07/P08 schema whose absence is the defect this branch exists to fix — which is exactly
 * why its green never surfaced the outage. A suite that provisions the schema it is testing the
 * absence of is measuring its own fixture.
 *
 * Instead the guards run against a real `Kysely` instance on a fake **driver**. Only transport is
 * faked: Kysely's own query compiler produces the SQL, so the assertions below are against the
 * genuine compiled statement, and the row set the "server" returns is what decides which branch the
 * guard takes. Deleting `.where('finished_at', 'is', null)` changes the compiled SQL and turns the
 * predicate assertions red; deleting the zero-row check turns the raise assertions red. Both were
 * A/B-verified by removing each guard and re-running.
 */

class RecordingDriver implements Driver {
  readonly executed: CompiledQuery[] = []
  /** Row sets handed back in order, so a test can say "the second write matched nothing". */
  constructor(private readonly responses: unknown[][]) {}

  async init(): Promise<void> {}
  async destroy(): Promise<void> {}
  async beginTransaction(): Promise<void> {}
  async commitTransaction(): Promise<void> {}
  async rollbackTransaction(): Promise<void> {}
  async releaseConnection(): Promise<void> {}

  async acquireConnection(): Promise<DatabaseConnection> {
    return {
      executeQuery: async <R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> => {
        this.executed.push(compiledQuery)
        const rows = (this.responses[this.executed.length - 1] ?? []) as R[]
        return { rows, numAffectedRows: BigInt(rows.length) }
      },
      // Neither guard streams; a call here means the statement under test changed shape.
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streamQuery is not used by the run guards')
      },
    }
  }
}

function fakeDb(responses: unknown[][]): { db: Kysely<Database>; driver: RecordingDriver } {
  const driver = new RecordingDriver(responses)
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, driver }
}

describe('writeRunToolScopeSnapshot retains the schema-ready write fence', () => {
  const params = {
    tenantId: 'tenant-1',
    sessionId: 'session-1',
    runId: 'run-1',
    toolScopeHash: 'scope-hash',
    toolScopeSnapshot: { tools: [{ name: 'helper_run_start' }] },
  }

  it('names no lease column when durability is not ready and binds tenant/session/run', async () => {
    const { db, driver } = fakeDb([[{ id: 'run-1' }]])
    await expect(writeRunToolScopeSnapshot({ db, ...params, leaseFence: null })).resolves.toBe(true)
    const query = driver.executed[0]!
    expect(query.sql).not.toContain('lease_')
    expect(query.sql).toContain('"tenant_id" =')
    expect(query.sql).toContain('"session_id" =')
    expect(query.sql).toContain('"finished_at" is null')
    expect(query.parameters).toEqual(expect.arrayContaining(['tenant-1', 'session-1', 'run-1']))
  })

  it('requires the held generation and database-time expiry when durability is ready', async () => {
    const { db, driver } = fakeDb([[]])
    await expect(
      writeRunToolScopeSnapshot({ db, ...params, leaseFence: { owner: 'worker-1', generation: 3 } })
    ).resolves.toBe(false)
    const query = driver.executed[0]!
    expect(query.sql).toContain('"lease_owner" =')
    expect(query.sql).toContain('"lease_generation" =')
    expect(query.sql).toContain('"lease_expires_at" > statement_timestamp()')
    expect(query.parameters).toEqual(expect.arrayContaining(['worker-1', 3]))
  })
})

describe('writeRunTerminalState terminalizes a run at most once', () => {
  it('accepts the first terminal write and rejects the second', async () => {
    // First call: the row still had `finished_at is null`, so one row matched.
    // Second call: the same run is now terminal, so the predicate matches nothing.
    const { db, driver } = fakeDb([[{ id: 'run-1' }], []])
    const patch = { stop_reason: 'end_turn', decision_state_after: 'completed' }

    await expect(writeRunTerminalState({ tenantId: 'tenant-1', db, runId: 'run-1', patch })).resolves.toBeUndefined()

    await expect(writeRunTerminalState({ tenantId: 'tenant-1', db, runId: 'run-1', patch })).rejects.toMatchObject({
      name: 'RunAlreadyTerminalError',
      code: 'RUN_ALREADY_TERMINAL',
      runId: 'run-1',
    })
    await expect(writeRunTerminalState({ tenantId: 'tenant-1', db, runId: 'run-1', patch })).rejects.toBeInstanceOf(
      RunAlreadyTerminalError
    )

    expect(driver.executed).toHaveLength(3)
  })

  it('says "already terminal", not "lease lost": there is no lease on this path', async () => {
    const { db } = fakeDb([[]])

    await expect(
      writeRunTerminalState({ tenantId: 'tenant-1', db, runId: 'run-9', patch: { stop_reason: 'end_turn' } })
    ).rejects.toThrow(/already terminal/i)
  })

  it('expresses the fence as finished_at, in applied columns only', async () => {
    const { db, driver } = fakeDb([[{ id: 'run-1' }]])

    await writeRunTerminalState({ tenantId: 'tenant-1', db, runId: 'run-1', patch: { stop_reason: 'end_turn' } })

    const sql = driver.executed[0]!.sql
    expect(sql).toContain('update "agent_session_run"')
    expect(sql).toContain('"finished_at" is null')
    expect(sql).toContain('returning "id"')
    // The whole reason this guard was inert: it used to share a WHERE clause with columns that do
    // not exist, so the statement raised 42703 before the guard was ever evaluated.
    expect(sql).not.toMatch(/lease_(owner|generation|expires_at)/)
  })
})

describe('readRunCancellationState fails fast when the run row is not there', () => {
  it('raises rather than reading a missing row as "not cancelled"', async () => {
    const { db } = fakeDb([[]])

    await expect(readRunCancellationState({ tenantId: 'tenant-1', db, runId: 'run-missing' })).rejects.toMatchObject({
      name: 'RunRecordMissingError',
      code: 'RUN_RECORD_MISSING',
      runId: 'run-missing',
    })
    await expect(readRunCancellationState({ tenantId: 'tenant-1', db, runId: 'run-missing' })).rejects.toBeInstanceOf(
      RunRecordMissingError
    )
  })

  it('returns the applied cancellation columns when the row is there', async () => {
    const { db, driver } = fakeDb([[{ decision_state_after: 'cancelled', stop_reason: null }]])

    await expect(readRunCancellationState({ tenantId: 'tenant-1', db, runId: 'run-1' })).resolves.toEqual({
      decision_state_after: 'cancelled',
      stop_reason: null,
    })

    const sql = driver.executed[0]!.sql
    expect(sql).toContain('from "agent_session_run"')
    expect(sql).toContain('"decision_state_after"')
    expect(sql).toContain('"stop_reason"')
    expect(sql).not.toMatch(/lease_(owner|generation|expires_at)/)
  })

  it('reads the scoped session and run stop states in one statement with durability closed', async () => {
    const row = {
      decision_state_after: null,
      stop_reason: null,
      session_status: 'cancelled',
      session_decision_state: 'cancelled_by_user',
    }
    const { db, driver } = fakeDb([[row]])
    await expect(readRunCancellationState({
      tenantId: 'tenant-1', db, runId: 'run-1', sessionId: 'session-1',
    })).resolves.toEqual(row)

    expect(driver.executed).toHaveLength(1)
    const query = driver.executed[0]!
    expect(query.sql).toContain('left join "agent_session" as "stop_session"')
    expect(query.sql).toContain('"stop_session"."tenant_id" = "agent_session_run"."tenant_id"')
    expect(query.sql).toContain('where "agent_session_run"."tenant_id" =')
    expect(query.parameters).toEqual(expect.arrayContaining(['tenant-1', 'session-1', 'run-1']))
    expect(query.sql).not.toMatch(/lease_(owner|generation|expires_at)/)
  })

  it('reads the stop state in one statement without opening a transaction', async () => {
    const { db, driver } = fakeDb([[
      { decision_state_after: null, stop_reason: null, session_status: 'running', session_decision_state: null },
    ]])
    // A wrapping transaction would route this read through transaction(): a read-only stop check
    // must stay one statement on the caller's executor.
    ;(db as unknown as { transaction: () => never }).transaction = () => {
      throw new Error('the stop check must not open a transaction')
    }
    await expect(readRunCancellationState({
      tenantId: 'tenant-1', db, runId: 'run-1', sessionId: 'session-1',
    })).resolves.toMatchObject({ session_status: 'running' })
    expect(driver.executed).toHaveLength(1)
  })

  it('refuses a stale lease even when the joined stop state looks active', async () => {
    const { db, driver } = fakeDb([[
      {
        decision_state_after: null,
        stop_reason: null,
        session_status: 'running',
        lease_owner: 'worker',
        lease_generation: 2,
        lease_expires_at: new Date(5000),
      },
    ]])
    await expect(readRunCancellationState({
      tenantId: 'tenant-1', db, runId: 'run-1', sessionId: 'session-1',
      leaseFence: { owner: 'worker', generation: 1 }, now: () => 1000,
    })).rejects.toMatchObject({ name: 'RunLeaseLostError' })
    expect(driver.executed).toHaveLength(1)
  })
})

describe('whereRunLeaseHeld adds the lease generation only when a fence is passed', () => {
  function runRead() {
    return fakeDb([]).db.selectFrom('agent_session_run').select('id').where('id', '=', 'run-1')
  }

  it('leaves the query untouched with a closed durability gate', () => {
    const sql = whereRunLeaseHeld(runRead(), null).compile().sql

    expect(sql).not.toMatch(/lease_(owner|generation|expires_at)/)
  })

  it('requires the exact owner, generation and an unexpired lease at the given instant', () => {
    const at = new Date('2026-08-14T12:10:00.000Z')
    const compiled = whereRunLeaseHeld(runRead(), { owner: 'owner-1', generation: 3 }, at).compile()

    expect(compiled.sql).toContain('"lease_owner" = $2')
    expect(compiled.sql).toContain('"lease_generation" = $3')
    expect(compiled.sql).toContain('"lease_expires_at" > $4')
    expect(compiled.parameters).toEqual(['run-1', 'owner-1', 3, at])
  })

  it('judges expiry at statement time when no instant is given', () => {
    const sql = whereRunLeaseHeld(runRead(), { owner: 'owner-1', generation: 3 }).compile().sql

    expect(sql).toContain('"lease_expires_at" > statement_timestamp()')
  })
})

describe('the failure-handler reporter refuses loudly and narrowly', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('still refuses the write, and only the reporting changed', async () => {
    // The point of the A/B: with the reporter in place the guard must *still* refuse. Nothing is
    // written, `writeRunTerminalState` still rejects, and the reporter merely decides not to
    // re-raise it on top of the error already being handled.
    const { db, driver } = fakeDb([[]])
    const error = await writeRunTerminalState({ tenantId: 'tenant-1',
      db,
      runId: 'run-1',
      patch: { stop_reason: 'failed' },
    }).catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(RunAlreadyTerminalError)
    // The UPDATE ran and matched nothing; no second statement tried to force the write through.
    expect(driver.executed).toHaveLength(1)
    expect(driver.executed[0]!.sql).toContain('"finished_at" is null')

    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    expect(() =>
      reportRefusedDoubleTerminalization(error, { runId: 'run-1', site: 'canonical_loop_failed' })
    ).not.toThrow()

    expect(consoleError).toHaveBeenCalledTimes(1)
    const [line, detail] = consoleError.mock.calls[0] as [string, Record<string, unknown>]
    // A fixed token, so an operator greps for it without knowing this guard exists.
    expect(line).toContain(DOUBLE_TERMINALIZATION_REFUSED_TOKEN)
    expect(DOUBLE_TERMINALIZATION_REFUSED_TOKEN).toBe('AGENT_RUN_DOUBLE_TERMINALIZATION_REFUSED')
    expect(detail).toMatchObject({
      event: DOUBLE_TERMINALIZATION_REFUSED_TOKEN,
      code: 'RUN_ALREADY_TERMINAL',
      run_id: 'run-1',
      site: 'canonical_loop_failed',
    })
  })

  it('rethrows anything that is not a refused double terminalization', () => {
    const other = new RunRecordMissingError('run-2')

    expect(() => reportRefusedDoubleTerminalization(other, { runId: 'run-2', site: 'x' })).toThrow(
      other
    )
    expect(() =>
      reportRefusedDoubleTerminalization(new Error('connection reset'), {
        runId: 'run-2',
        site: 'x',
      })
    ).toThrow('connection reset')
  })
})

// Extracted from the nine completed TEST final-step receipts on 9370abd4b4.
// The run snapshots were NULL although eight step receipts already had a measured wait;
// the ninth was a Lean reply that never entered feedback_wait.
const storedFeedbackWaitCases = [
  ['1-A', '0ee3ad47-7f74-40bd-98e7-660cd5325f4c', 0.12020399997709319],
  ['1-B', 'bf2299c4-0596-4d91-afbb-a8ebee01c7c5', 0.14241600001696497],
  ['1-B-source', 'd8f4b15d-5d02-40da-a8ab-822ac4717bb0', 0.050014000036753714],
  ['2-A', '4331babb-e6a2-4c4d-8dce-75f4c9460007', 0.14728399994783103],
  ['2-B', 'cc07fe67-2d18-4d89-ae71-8d39632dd83c', 0.08147199999075383],
  ['2-B-source', '4d47bcfb-0343-49ce-899c-874afac561fe', 0.07572099997196347],
  ['3-A', '5c368597-9124-41bd-ada1-151d228f63d2', 0.04970299999695271],
  ['3-B', '96da008c-9b68-4e0f-9df3-5f8b9c76b0bd', 0.08610099996440113],
  ['3-B-source (Lean)', '213fea3b-4a79-4689-b4bb-bbb8b26e2123', null],
] as const

describe('5.20 stored successful final-step replay through the authoritative terminal writer', () => {
  it.each(storedFeedbackWaitCases)('persists the measured wait for %s', async (_name, runId, measured) => {
    const { db, driver } = fakeDb([[{ id: runId }]])
    await withStepTimings({}, () => timeStepAwait('turn.execution_ms', async () => {
      if (measured !== null) recordStepTiming('turn.utility.feedback_wait_ms', measured)
      await withStepTimings({}, () => writeRunTerminalState({ tenantId: 'tenant-1',
        db, runId,
        patch: { finished_at: new Date(), stop_reason: 'chat_message_create', error_json: null },
        leaseFence: { owner: 'replay-worker', generation: 4 },
        runtimeTimings: currentStepTimingsSnapshot(),
      }))
    }))
    const query = driver.executed[0]!
    expect(query.sql).toContain('jsonb_set(')
    expect(query.sql).toContain("coalesce(tool_scope_snapshot_json -> 'runtime_timings', '{}'::jsonb) ||")
    expect(query.parameters).toContain(JSON.stringify({ 'turn.utility.feedback_wait_ms': measured ?? 0 }))
    expect(query.sql).toContain('"finished_at" is null')
    expect(query.sql).toContain('"lease_generation" =')
    expect(query.parameters).toContain(null) // successful error_json remains NULL
  })

  it('does not borrow the parent timing for a separate receipt run without an explicit snapshot', async () => {
    const { db, driver } = fakeDb([[{ id: 'receipt-run' }]])
    await withStepTimings({}, async () => {
      recordStepTiming('turn.utility.feedback_wait_ms', 42)
      await writeRunTerminalState({ tenantId: 'tenant-1', db, runId: 'receipt-run', patch: { stop_reason: 'final' } })
    })
    expect(driver.executed[0]!.sql).not.toContain('tool_scope_snapshot_json')
  })

  it('keeps an uninstrumented wait unknown rather than manufacturing zero at persistence', async () => {
    const { db, driver } = fakeDb([[{ id: 'unknown-run' }]])
    await writeRunTerminalState({ tenantId: 'tenant-1', db, runId: 'unknown-run', patch: { stop_reason: 'failed' }, runtimeTimings: {} })
    expect(driver.executed[0]!.sql).not.toContain('tool_scope_snapshot_json')
  })

  it('persists an explicitly measured zero and leaves a failure receipt intact', async () => {
    const { db, driver } = fakeDb([[{ id: 'failed-run' }]])
    const error = { code: 'PROVIDER_HTTP_ERROR' }
    await writeRunTerminalState({ tenantId: 'tenant-1', db, runId: 'failed-run', patch: { stop_reason: 'failed', error_json: error },
      runtimeTimings: { 'turn.utility.feedback_wait_ms': 0 } })
    expect(driver.executed[0]!.parameters).toContain(error)
    expect(driver.executed[0]!.parameters).toContain(JSON.stringify({ 'turn.utility.feedback_wait_ms': 0 }))
  })
})
