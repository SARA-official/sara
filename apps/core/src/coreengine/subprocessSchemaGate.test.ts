/**
 * Behavioural coverage for the subprocess SCHEMA fence — the check that asks whether the relations
 * and columns the durable path writes actually exist, as opposed to the ACTIVATION guard
 * (`!creationReady || !transactionPort`) that only inspects a boolean and an object reference.
 *
 * What makes these cases load-bearing rather than self-satisfying:
 *
 *   - The **position** of the fence, not merely its existence, is the property under test. Moving
 *     the call from before `transactionPort.transaction(...)` to the first line inside the
 *     transaction callback leaves the condition byte-identical, still returns the same typed
 *     refusal and still logs the same token — so every assertion on the refusal object survives
 *     that mutation. The discriminator here is therefore the transaction-entry COUNT, exactly as
 *     `subprocessSpawnGuardOrdering.test.ts` does for the activation guard: a fenced call enters the
 *     port zero times.
 *   - A zero count means nothing on its own; it is also what an inert, unreachable double produces.
 *     Each zero-count case is therefore paired with a positive control on the same double, with the
 *     schema reported ready, that must reach the port exactly once.
 *   - Refusals are asserted on the dedicated `SUBPROCESS_SCHEMA_UNAVAILABLE` code, never on
 *     `SUBPROCESS_STATE_CONFLICT`, which several unrelated seams also produce (`TD-033`).
 *
 * These cases construct no database and apply no schema. They do not run `DRAFT_*.sql` or any other
 * DDL: creating the schema whose absence is under test would invert the very condition being
 * measured, which is the mechanism that produced three days of green over a dead product.
 */
import { describe, expect, it, vi, afterEach } from 'vitest'

import {
  SUBPROCESS_CANCEL_INTENT,
  SUBPROCESS_SPAWN_INTENT,
  type CancelSubprocessResult,
  type SpawnSubprocessRequest,
  type SpawnSubprocessResult,
  type SubprocessCommandRejected,
} from '../ai-employees/canonical/subprocess'
import { budget, ids, subprocessEnvelope } from '../ai-employees/canonical/subprocess/testFixtures'
import type { AgentRuntimeSchemaReadiness } from '../ai-employees/canonical/runtime/schemaReadiness'
import {
  COREENGINE_SUBPROCESS_SCHEMA_REFUSED_TOKEN,
  CoreEngineSubprocessAuthority,
  CoreEngineSubprocessSchemaUnavailableError,
  type CoreEngineSubprocessCancelCommand,
  type CoreEngineSubprocessCancellationTransaction,
  type CoreEngineSubprocessCancellationTransactionPort,
  type CoreEngineSubprocessSpawnCommand,
  type CoreEngineSubprocessSpawnTransaction,
  type CoreEngineSubprocessSpawnTransactionPort,
} from './subprocessAuthority'

/** The exact shape `resolveAgentRuntimeSchemaReadiness` returns for an unapplied durable schema. */
const SCHEMA_ABSENT: AgentRuntimeSchemaReadiness = {
  activationEnabled: true,
  schemaReady: false,
  ready: false,
  reason: 'schema_incomplete',
  missingRequirements: [
    // 42P01 class: the relation does not exist at all.
    'column:agent_subprocess_dispatch.id:uuid',
    'column:agent_subprocess_result.id:uuid',
    // 42703 class: the relation is live, the column is not.
    'column:agent_session_run.lease_owner:text',
    'column:agent_session_step.core_engine_idempotency_key:text',
  ],
}

const SCHEMA_PRESENT: AgentRuntimeSchemaReadiness = {
  activationEnabled: true,
  schemaReady: true,
  ready: true,
  reason: 'ready',
  missingRequirements: [],
}

/** The in-transaction spawn seam's own message, distinct from any refusal this file asserts. */
const SEAM_MESSAGE_FRAGMENT = 'authoritative parent session state is unavailable'

interface CountingSpawnPort extends CoreEngineSubprocessSpawnTransactionPort {
  transactionCalls(): number
  probeCalls(): number
}

/**
 * Spawn double whose in-transaction snapshot seam yields null, so any execution that DOES open a
 * transaction stops there instead of running on into persistence. `readiness` is what the fence
 * will observe; passing `'absent-probe'` models a legacy double that predates the probe entirely.
 */
function countingSpawnPort(
  readiness: AgentRuntimeSchemaReadiness | 'absent-probe' | 'throws'
): CountingSpawnPort {
  let transactionCalls = 0
  let probeCalls = 0
  const trx: CoreEngineSubprocessSpawnTransaction = {
    findPersistedSpawn: async () => null,
    loadParentSnapshot: async () => null,
    persistSpawn: async () => {
      throw new Error('persistSpawn must not be reached by the schema gate test')
    },
  }
  const port: CountingSpawnPort = {
    transactionCalls: () => transactionCalls,
    probeCalls: () => probeCalls,
    async transaction<T>(
      operation: (transaction: CoreEngineSubprocessSpawnTransaction) => Promise<T>
    ): Promise<T> {
      transactionCalls += 1
      return operation(trx)
    },
  }
  if (readiness !== 'absent-probe') {
    port.resolveSchemaReadiness = async () => {
      probeCalls += 1
      if (readiness === 'throws') throw new Error('pg_catalog census failed')
      return readiness
    }
  }
  return port
}

interface CountingCancelPort extends CoreEngineSubprocessCancellationTransactionPort {
  transactionCalls(): number
  probeCalls(): number
}

/** Cancellation double; its snapshot seam likewise yields null so an opened transaction stops there. */
function countingCancelPort(
  readiness: AgentRuntimeSchemaReadiness | 'absent-probe'
): CountingCancelPort {
  let transactionCalls = 0
  let probeCalls = 0
  const trx: CoreEngineSubprocessCancellationTransaction = {
    findPersistedCancellation: async () => null,
    loadCancellationSnapshot: async () => null,
    persistCancellationIfStillAuthorized: async () => {
      throw new Error('persistCancellation must not be reached by the schema gate test')
    },
  }
  const port: CountingCancelPort = {
    transactionCalls: () => transactionCalls,
    probeCalls: () => probeCalls,
    async transaction<T>(
      operation: (transaction: CoreEngineSubprocessCancellationTransaction) => Promise<T>
    ): Promise<T> {
      transactionCalls += 1
      return operation(trx)
    },
  }
  if (readiness !== 'absent-probe') {
    port.resolveSchemaReadiness = async () => {
      probeCalls += 1
      return readiness
    }
  }
  return port
}

function spawnRequest(): SpawnSubprocessRequest {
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

function spawnCommand(): CoreEngineSubprocessSpawnCommand {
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
    request: spawnRequest(),
  }
}

function cancelCommand(): CoreEngineSubprocessCancelCommand {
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
    reasonCode: 'owner_cancelled',
    expectedCancellationVersion: 3,
  }
}

/** Narrows the result unions so code/message assertions stay type-safe under tsconfig.tests.json. */
function rejection(
  result: SpawnSubprocessResult | CancelSubprocessResult
): SubprocessCommandRejected {
  expect(result.status).toBe('rejected')
  if (result.status !== 'rejected') throw new Error('expected a rejected subprocess result')
  return result
}

function refusalLogPayload(spy: { mock: { calls: unknown[][] } }): Record<string, unknown> {
  const call = spy.mock.calls.find(
    (entry) =>
      typeof entry[0] === 'string' && entry[0].includes(COREENGINE_SUBPROCESS_SCHEMA_REFUSED_TOKEN)
  )
  expect(call, 'a schema refusal must emit the fixed greppable token').toBeDefined()
  return call![1] as Record<string, unknown>
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('CoreEngine subprocess schema fence (spawn)', () => {
  it('refuses with zero transactions opened when the flags are flipped but the schema is absent', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const port = countingSpawnPort(SCHEMA_ABSENT)
    // Both activation flags deliberately flipped: this case exists precisely to describe what
    // happens IF someone flips them. The shipped singleton keeps `creationReady: false`.
    const authority = new CoreEngineSubprocessAuthority({
      creationReady: true,
      transactionPort: port,
    })

    const result = await authority.execute({
      type: SUBPROCESS_SPAWN_INTENT,
      command: spawnCommand(),
    })

    // Load-bearing, and the only assertion here that a relocation of the fence into the transaction
    // callback would falsify: not one statement may be issued against the unready database.
    expect(
      port.transactionCalls(),
      'the schema fence must refuse BEFORE the transaction is opened'
    ).toBe(0)
    expect(port.probeCalls()).toBe(1)

    const rejected = rejection(result)
    expect(rejected.code).toBe('SUBPROCESS_SCHEMA_UNAVAILABLE')
    expect(rejected.message).toContain('schema_incomplete')
    expect(rejected.message).toContain('coreengine.subprocess.spawn')
  })

  it('positive control: with the schema reported ready the port is entered exactly once', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const port = countingSpawnPort(SCHEMA_PRESENT)
    const authority = new CoreEngineSubprocessAuthority({
      creationReady: true,
      transactionPort: port,
    })

    const result = await authority.execute({
      type: SUBPROCESS_SPAWN_INTENT,
      command: spawnCommand(),
    })

    // Proves the double is reachable at all, which is what gives the zero count above its meaning.
    expect(port.transactionCalls()).toBe(1)
    expect(port.probeCalls()).toBe(1)
    // The rejection now comes from the in-transaction parent-snapshot seam, under its own code.
    const rejected = rejection(result)
    expect(rejected.code).toBe('SUBPROCESS_STATE_CONFLICT')
    expect(rejected.message).toContain(SEAM_MESSAGE_FRAGMENT)
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('emits the fixed greppable token with the tenant, session and correlation identifiers', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const port = countingSpawnPort(SCHEMA_ABSENT)
    const authority = new CoreEngineSubprocessAuthority({
      creationReady: true,
      transactionPort: port,
    })

    const result = await authority.execute({
      type: SUBPROCESS_SPAWN_INTENT,
      command: spawnCommand(),
    })
    const rejected = rejection(result)
    const payload = refusalLogPayload(consoleError)

    expect(payload).toMatchObject({
      event: COREENGINE_SUBPROCESS_SCHEMA_REFUSED_TOKEN,
      code: 'SUBPROCESS_SCHEMA_UNAVAILABLE',
      durable_path: 'coreengine.subprocess.spawn',
      reason: 'schema_incomplete',
      tenant_id: ids.tenant,
      owner_employee_id: ids.owner,
      session_id: ids.parentSession,
      run_id: ids.parentRun,
      step_id: ids.parentStep,
      idempotency_key: rejected.idempotencyKey,
      correlation_id: rejected.correlationId,
    })
    // Both failure classes must be legible from the log alone, without a second investigation:
    // the absent relation (42P01) and the absent column on a live relation (42703).
    expect(payload.missing_requirements).toContain('column:agent_subprocess_dispatch.id:uuid')
    expect(payload.missing_requirements).toContain('column:agent_session_run.lease_owner:text')
    expect(payload.missing_requirements).toContain(
      'column:agent_session_step.core_engine_idempotency_key:text'
    )
  })

  it('fails closed, still before the transaction, when the census itself throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const port = countingSpawnPort('throws')
    const authority = new CoreEngineSubprocessAuthority({
      creationReady: true,
      transactionPort: port,
    })

    let thrownByExecute: unknown
    const settled = await authority
      .execute({ type: SUBPROCESS_SPAWN_INTENT, command: spawnCommand() })
      .catch((error: unknown) => {
        thrownByExecute = error
        return null
      })

    // An unanswerable census is not evidence of a healthy schema, and it must not escape either:
    // `execute` fails closed by RESOLVING, the contract the activation guard already holds to.
    expect(thrownByExecute).toBeUndefined()
    expect(port.transactionCalls()).toBe(0)
    const rejected = rejection(settled!)
    expect(rejected.code).toBe('SUBPROCESS_SCHEMA_UNAVAILABLE')
    expect(rejected.message).toContain('schema_inspection_failed')
  })

  it('leaves the activation guard first: a disabled flag refuses without consulting the schema', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const port = countingSpawnPort(SCHEMA_ABSENT)
    const authority = new CoreEngineSubprocessAuthority({
      creationReady: false,
      transactionPort: port,
    })

    const result = await authority.execute({
      type: SUBPROCESS_SPAWN_INTENT,
      command: spawnCommand(),
    })

    // Ordering between the two guards is itself a property: the deactivated path must not pay for a
    // schema census, and must keep reporting the activation reason rather than a schema one.
    expect(port.probeCalls()).toBe(0)
    expect(port.transactionCalls()).toBe(0)
    expect(rejection(result).code).toBe('SUBPROCESS_STATE_CONFLICT')
    expect(consoleError).not.toHaveBeenCalled()
  })

  it('leaves a port that predates the probe unchanged, so existing in-memory doubles keep working', async () => {
    const port = countingSpawnPort('absent-probe')
    const authority = new CoreEngineSubprocessAuthority({
      creationReady: true,
      transactionPort: port,
    })

    await authority.execute({ type: SUBPROCESS_SPAWN_INTENT, command: spawnCommand() })

    // The probe is optional on the interface and only the DB-backed ports implement it; a port that
    // cannot reach a database has no schema to be unready.
    expect(port.transactionCalls()).toBe(1)
  })
})

describe('CoreEngine subprocess schema fence (cancel)', () => {
  it('refuses with zero transactions opened when the schema is absent', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const port = countingCancelPort(SCHEMA_ABSENT)
    const authority = new CoreEngineSubprocessAuthority({
      creationReady: false,
      cancellationReady: true,
      cancellationTransactionPort: port,
    })

    const result = await authority.executeCancel({
      type: SUBPROCESS_CANCEL_INTENT,
      command: cancelCommand(),
    })

    expect(
      port.transactionCalls(),
      'the schema fence must refuse BEFORE the cancellation transaction is opened'
    ).toBe(0)
    expect(port.probeCalls()).toBe(1)

    const rejected = rejection(result)
    expect(rejected.code).toBe('SUBPROCESS_SCHEMA_UNAVAILABLE')
    expect(rejected.message).toContain('coreengine.subprocess.cancel')

    const payload = refusalLogPayload(consoleError)
    expect(payload).toMatchObject({
      durable_path: 'coreengine.subprocess.cancel',
      tenant_id: ids.tenant,
      session_id: ids.parentSession,
      subprocess_id: ids.subprocess,
    })
  })

  it('positive control: with the schema reported ready the cancellation port is entered once', async () => {
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {})
    const port = countingCancelPort(SCHEMA_PRESENT)
    const authority = new CoreEngineSubprocessAuthority({
      creationReady: false,
      cancellationReady: true,
      cancellationTransactionPort: port,
    })

    const result = await authority.executeCancel({
      type: SUBPROCESS_CANCEL_INTENT,
      command: cancelCommand(),
    })

    expect(port.transactionCalls()).toBe(1)
    expect(rejection(result).code).toBe('SUBPROCESS_STATE_CONFLICT')
    expect(consoleError).not.toHaveBeenCalled()
  })
})

describe('CoreEngineSubprocessSchemaUnavailableError', () => {
  it('mirrors the AgentRuntimeSchemaUnavailableError shape so callers can branch on the type', async () => {
    const error = new CoreEngineSubprocessSchemaUnavailableError(
      SCHEMA_ABSENT,
      'coreengine.subprocess.spawn'
    )

    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('CoreEngineSubprocessSchemaUnavailableError')
    expect(error.code).toBe('SUBPROCESS_SCHEMA_UNAVAILABLE')
    expect(error.path).toBe('coreengine.subprocess.spawn')
    expect(error.readiness).toBe(SCHEMA_ABSENT)
  })
})

describe('the DB-backed persistence ports carry the fence unconditionally', () => {
  it('implements resolveSchemaReadiness on both real ports, so no DB-backed authority is unfenced', async () => {
    // Imported lazily and by prototype only: constructing either port would resolve a live database
    // handle, and this file must not touch one.
    const ports = await import('./subprocessPersistencePorts')

    expect(
      typeof ports.CoreEngineSubprocessSpawnPersistencePort.prototype.resolveSchemaReadiness
    ).toBe('function')
    expect(
      typeof ports.CoreEngineSubprocessCancellationPersistencePort.prototype.resolveSchemaReadiness
    ).toBe('function')
  })
})
