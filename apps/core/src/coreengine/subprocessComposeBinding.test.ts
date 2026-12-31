/**
 * Behavioural coverage for the port binding performed by `composeSubprocessAuthority`
 * (`subprocessPersistencePorts.ts`).
 *
 * The pre-existing assertion in `subprocessPersistencePorts.integration.test.ts` ("composeSubprocess-
 * Authority binds a real CoreEngineSubprocessCancellationPersistencePort instance") constructs a
 * port itself and asserts `toBeInstanceOf` on it. `instanceof` cannot observe the authority's
 * private `options`, so that assertion holds no matter what the composer binds — it was measured
 * passing in an arm where the composer bound no ports at all. Type identity is therefore useless as
 * evidence here.
 *
 * The discriminator used instead is structural and behavioural, following the shape merged in
 * `subprocessSpawnGuardOrdering.test.ts`: how many times the *injected database handle* is entered
 * when the composed authority is driven. `CoreEngineSubprocessSpawnPersistencePort` and
 * `CoreEngineSubprocessCancellationPersistencePort` both implement `transaction()` as
 * `this.db.transaction().execute(...)`, so the only way a call can reach the double below is if the
 * composer really constructed a port over the handle it was given and really bound it into the
 * authority. A composer that binds nothing trips the readiness guard first and enters the double
 * zero times; a composer that ignores `input.db` and falls back to `getDatabase()` also enters it
 * zero times. Both regressions fail these tests.
 *
 * The double raises a sentinel at the first query so the suite never depends on the shape of the
 * downstream snapshot loaders — the assertion is where control arrived, not what it read. The
 * readiness-disabled cases are the controls that make the non-zero counts meaningful: they prove a
 * count of zero reports the guard rather than an inert double.
 *
 * No database: this is a plain unit test on purpose. `apps/core/vitest.config.ts` excludes
 * `*.integration.test.ts` from every lane (TD-029), so an integration test here would run in no CI
 * job — which is how the tautology it replaces survived.
 */
import type { Kysely } from 'kysely'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  SUBPROCESS_CANCEL_INTENT,
  SUBPROCESS_SPAWN_INTENT,
  type SpawnSubprocessRequest,
} from '../ai-employees/canonical/subprocess'
import { budget, ids, subprocessEnvelope } from '../ai-employees/canonical/subprocess/testFixtures'
import type { Database } from '../config/database'
import type {
  CoreEngineSubprocessCancelCommand,
  CoreEngineSubprocessSpawnCommand,
} from './subprocessAuthority'
import type { AgentRuntimeSchemaReadiness } from '../ai-employees/canonical/runtime/schemaReadiness'
import {
  CoreEngineSubprocessCancellationPersistencePort,
  CoreEngineSubprocessSpawnPersistencePort,
  composeSubprocessAuthority,
} from './subprocessPersistencePorts'

/** Raised by the double at the first query, so arrival at the port's real body is unambiguous. */
const QUERY_SURFACE_SENTINEL = 'compose-binding probe: the composed port entered the query surface'

const SPAWN_GUARD_MESSAGE_FRAGMENT = 'subprocess creation is disabled'
const CANCEL_GUARD_MESSAGE_FRAGMENT = 'subprocess cancellation is disabled'

/** The single journal table both ports read first, before any snapshot loader runs. */
const REPLAY_LOOKUP_TABLE = 'action_log'

interface ObservingDb {
  /** Cast double handed to `composeSubprocessAuthority` as its `db` input. */
  handle: Kysely<Database>
  /** How many times `db.transaction()` was opened. The primary discriminator of this suite. */
  transactionCalls(): number
  /** Every table reached inside a transaction, in order. Empty when no port body ever ran. */
  queriedTables(): readonly string[]
}

/**
 * Minimal Kysely-shaped double. It implements exactly the two surfaces the persistence ports use:
 * `db.transaction().execute(callback)` and, inside the callback, `trx.selectFrom(table)`. The
 * `selectFrom` throw is what keeps this test free of the snapshot loaders' query shapes; the
 * persistence ports run inside `async` functions, so it surfaces as a rejected promise.
 */
function observingDb(): ObservingDb {
  let transactionCalls = 0
  const queriedTables: string[] = []

  const trx = {
    selectFrom: (table: unknown): never => {
      queriedTables.push(String(table))
      throw new Error(QUERY_SURFACE_SENTINEL)
    },
  }

  const handle = {
    transaction: () => {
      transactionCalls += 1
      return {
        execute: async <T>(callback: (transaction: typeof trx) => Promise<T> | T): Promise<T> =>
          callback(trx),
      }
    },
  }

  return {
    handle: handle as unknown as Kysely<Database>,
    transactionCalls: () => transactionCalls,
    queriedTables: () => queriedTables,
  }
}

/** A spawn request that passes `spawnSubprocessRequestSchema`, so validation never short-circuits. */
function wellFormedSpawnRequest(): SpawnSubprocessRequest {
  const envelope = subprocessEnvelope()
  return {
    objective: envelope.objective,
    expected_output_schema_json: envelope.expected_output_schema_json,
    context_refs: envelope.context_refs,
    evidence_refs: envelope.evidence_refs,
    allowed_tools: envelope.authority.allowed_tools,
    denied_tools: [],
    data_scopes: envelope.authority.data_scopes,
    write_scopes: envelope.authority.write_scopes,
    budget_requested: budget(10),
    deadline_at: '2099-08-15T12:00:00.000Z',
  }
}

function wellFormedSpawnCommand(): CoreEngineSubprocessSpawnCommand {
  return {
    tenantId: ids.tenant,
    ownerEmployeeId: ids.owner,
    sessionId: ids.parentSession,
    expectedSessionVersion: 7,
    runId: ids.parentRun,
    runLeaseOwner: 'worker-1',
    runLeaseGeneration: 3,
    stepId: ids.parentStep,
    toolCallId: 'tool-call-1',
    request: wellFormedSpawnRequest(),
  }
}

/** Passes `coreEngineSubprocessCancelCommandSchema`, so parsing never short-circuits either. */
function wellFormedCancelCommand(): CoreEngineSubprocessCancelCommand {
  return {
    tenantId: ids.tenant,
    ownerEmployeeId: ids.owner,
    sessionId: ids.parentSession,
    expectedSessionVersion: 7,
    runId: ids.parentRun,
    runLeaseOwner: 'worker-1',
    runLeaseGeneration: 3,
    stepId: ids.parentStep,
    toolCallId: 'tool-call-1',
    subprocessId: ids.subprocess,
    reasonCode: 'owner_requested',
    expectedCancellationVersion: 0,
  }
}

/**
 * The composed authority now consults the DB-backed port's schema census before entering it
 * (`subprocessAuthority.ts`, `refuseWhenSubprocessSchemaUnavailable`). Against this file's query
 * double that census can never pass, so the two positive arms below stub it to "ready" as a
 * PRECONDITION — otherwise every arm would refuse on the schema and the binding could not be
 * observed at all.
 *
 * This does not weaken what those arms measure. Their discriminator is unchanged: how many times the
 * injected handle is entered, and which table is reached. The census itself is not under test here;
 * it is covered behaviourally in `subprocessSchemaGate.test.ts`, including that it refuses before any
 * transaction is opened. The stub is applied to the port prototypes rather than through a new
 * composer input on purpose — the composer's production surface gains no readiness bypass.
 */
const SCHEMA_READY: AgentRuntimeSchemaReadiness = {
  activationEnabled: true,
  schemaReady: true,
  ready: true,
  reason: 'ready',
  missingRequirements: [],
}

function stubSchemaCensusAsReady(): void {
  vi.spyOn(
    CoreEngineSubprocessSpawnPersistencePort.prototype,
    'resolveSchemaReadiness'
  ).mockResolvedValue(SCHEMA_READY)
  vi.spyOn(
    CoreEngineSubprocessCancellationPersistencePort.prototype,
    'resolveSchemaReadiness'
  ).mockResolvedValue(SCHEMA_READY)
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('composeSubprocessAuthority port binding (transaction-entry evidence)', () => {
  it('binds a spawn port over the injected handle: driving the composed authority enters that handle exactly once', async () => {
    stubSchemaCensusAsReady()
    const db = observingDb()
    const authority = composeSubprocessAuthority({ creationReady: true, db: db.handle })

    await expect(
      authority.execute({ type: SUBPROCESS_SPAWN_INTENT, command: wellFormedSpawnCommand() })
    ).rejects.toThrow(QUERY_SURFACE_SENTINEL)

    // Primary, behavioural assertions: a port really was bound, and it was built over the handle
    // that was passed in rather than the process-wide `getDatabase()` fallback.
    expect(db.transactionCalls()).toBe(1)
    expect(db.queriedTables()).toEqual([REPLAY_LOOKUP_TABLE])
  })

  it('binds a cancellation port over the injected handle: driving the composed authority enters that handle exactly once', async () => {
    stubSchemaCensusAsReady()
    const db = observingDb()
    // creationReady stays false to prove the cancellation binding is independent of the spawn flag.
    const authority = composeSubprocessAuthority({
      creationReady: false,
      cancellationReady: true,
      db: db.handle,
    })

    await expect(
      authority.executeCancel({
        type: SUBPROCESS_CANCEL_INTENT,
        command: wellFormedCancelCommand(),
      })
    ).rejects.toThrow(QUERY_SURFACE_SENTINEL)

    expect(db.transactionCalls()).toBe(1)
    expect(db.queriedTables()).toEqual([REPLAY_LOOKUP_TABLE])
  })

  it('control: with creationReady false the spawn guard rejects before the bound port is ever entered', async () => {
    const db = observingDb()
    const authority = composeSubprocessAuthority({ creationReady: false, db: db.handle })

    const result = await authority.execute({
      type: SUBPROCESS_SPAWN_INTENT,
      command: wellFormedSpawnCommand(),
    })

    // This is what makes the counts above evidence: the same double, reachable in the first test,
    // is not entered here. A zero count therefore reports the guard, not an inert double.
    expect(db.transactionCalls()).toBe(0)
    expect(db.queriedTables()).toEqual([])

    expect(result.status).toBe('rejected')
    if (result.status !== 'rejected') throw new Error('expected a rejected spawn result')
    expect(result.code).toBe('SUBPROCESS_STATE_CONFLICT')
    expect(result.message).toContain(SPAWN_GUARD_MESSAGE_FRAGMENT)
  })

  it('control: cancellationReady defaults to false, so the cancel guard rejects before the bound port is entered', async () => {
    const db = observingDb()
    // cancellationReady deliberately omitted — the composer must default it to false.
    const authority = composeSubprocessAuthority({ creationReady: true, db: db.handle })

    const result = await authority.executeCancel({
      type: SUBPROCESS_CANCEL_INTENT,
      command: wellFormedCancelCommand(),
    })

    expect(db.transactionCalls()).toBe(0)
    expect(db.queriedTables()).toEqual([])

    expect(result.status).toBe('rejected')
    if (result.status !== 'rejected') throw new Error('expected a rejected cancellation result')
    expect(result.code).toBe('SUBPROCESS_STATE_CONFLICT')
    expect(result.message).toContain(CANCEL_GUARD_MESSAGE_FRAGMENT)
  })

  it('a composed, creation-enabled authority is schema-fenced automatically: it refuses before entering the bound port', async () => {
    // Deliberately NO census stub. This is the arm that states the property the fence exists for:
    // the DB-backed ports carry the census themselves, so activating creation on a composed
    // authority cannot reach the database while the durable schema is unproven. Without the fence
    // this same construction enters the handle and raises the query sentinel — the raw-Postgres
    // failure mode in production terms.
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const db = observingDb()
    const authority = composeSubprocessAuthority({ creationReady: true, db: db.handle })

    const result = await authority.execute({
      type: SUBPROCESS_SPAWN_INTENT,
      command: wellFormedSpawnCommand(),
    })

    expect(db.transactionCalls()).toBe(0)
    expect(db.queriedTables()).toEqual([])

    expect(result.status).toBe('rejected')
    if (result.status !== 'rejected') throw new Error('expected a rejected spawn result')
    expect(result.code).toBe('SUBPROCESS_SCHEMA_UNAVAILABLE')
  })
})
