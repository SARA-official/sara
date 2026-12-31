/**
 * Structural coverage for the subprocess spawn readiness guard.
 *
 * `CoreEngineSubprocessAuthority.execute` rejects for two very different reasons that share the
 * single error code `SUBPROCESS_STATE_CONFLICT`:
 *
 *   1. the readiness guard `!creationReady || !transactionPort`, evaluated BEFORE any transaction
 *      is opened, and
 *   2. the parent-snapshot seam, evaluated INSIDE an already-open transaction when
 *      `loadParentSnapshot` yields no authoritative parent state.
 *
 * Because the code is identical for both, no assertion on `code` can tell them apart, and a test
 * that only asserts the code is satisfied by either path. The cases below therefore use two
 * different structural discriminators, and they are NOT interchangeable:
 *
 *   - Cases 1 and 3 bind an observing transaction port and count how many times it was entered.
 *     A guard rejection enters it zero times, the seam rejection exactly once. Case 3 is the
 *     positive control that makes case 1's zero count meaningful — it proves the double is
 *     reachable at all, so a zero count reports the guard rather than an inert port.
 *   - Case 2 exercises the *port* half of the guard, so by construction there is no port bound and
 *     nothing to count; a counter on an uninjected double would be zero under every implementation,
 *     correct or broken. Its discriminator is instead that `execute` RESOLVES with the guard's
 *     rejection rather than throwing. Drop the `!this.options.transactionPort` term and control
 *     falls through to `this.options.transactionPort!.transaction(...)`, which dereferences
 *     `undefined` and throws an unguarded `TypeError` out of `execute`.
 */
import { describe, expect, it } from 'vitest'

import {
  SUBPROCESS_SPAWN_INTENT,
  type SpawnSubprocessRequest,
  type SpawnSubprocessResult,
  type SubprocessCommandRejected,
} from '../ai-employees/canonical/subprocess'
import { budget, ids, subprocessEnvelope } from '../ai-employees/canonical/subprocess/testFixtures'
import {
  CoreEngineSubprocessAuthority,
  type CoreEngineSubprocessSpawnCommand,
  type CoreEngineSubprocessSpawnTransaction,
  type CoreEngineSubprocessSpawnTransactionPort,
} from './subprocessAuthority'

const GUARD_MESSAGE_FRAGMENT = 'subprocess creation is disabled'
const SEAM_MESSAGE_FRAGMENT = 'authoritative parent session state is unavailable'

interface ObservingTransactionPort extends CoreEngineSubprocessSpawnTransactionPort {
  /** How many times `transaction()` was entered. The discriminator used by cases 1 and 3. */
  transactionCalls(): number
  /** How many times the in-transaction snapshot seam was reached. */
  loadParentSnapshotCalls(): number
}

/**
 * Transaction-observing double. `loadParentSnapshot` deliberately yields null so that any
 * execution that does open a transaction stops at the seam rejection instead of running on into
 * envelope construction or persistence.
 */
function observingTransactionPort(): ObservingTransactionPort {
  let transactionCalls = 0
  let loadParentSnapshotCalls = 0

  const trx: CoreEngineSubprocessSpawnTransaction = {
    findPersistedSpawn: async () => null,
    loadParentSnapshot: async () => {
      loadParentSnapshotCalls += 1
      return null
    },
    persistSpawn: async () => {
      throw new Error('persistSpawn must not be reached by the spawn guard ordering test')
    },
  }

  return {
    transactionCalls: () => transactionCalls,
    loadParentSnapshotCalls: () => loadParentSnapshotCalls,
    async transaction<T>(
      operation: (transaction: CoreEngineSubprocessSpawnTransaction) => Promise<T>
    ): Promise<T> {
      transactionCalls += 1
      return operation(trx)
    },
  }
}

/** A spawn request that passes `spawnSubprocessRequestSchema`, so validation never short-circuits. */
function wellFormedRequest(): SpawnSubprocessRequest {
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

function wellFormedCommand(): CoreEngineSubprocessSpawnCommand {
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
    request: wellFormedRequest(),
  }
}

/** Narrows the result union so message/code assertions stay type-safe under tsconfig.tests.json. */
function rejection(result: SpawnSubprocessResult): SubprocessCommandRejected {
  expect(result.status).toBe('rejected')
  if (result.status !== 'rejected') throw new Error('expected a rejected spawn result')
  return result
}

describe('CoreEngine subprocess spawn readiness guard (transaction-entry ordering)', () => {
  // Redundant but deliberately kept: `subprocessAuthority.test.ts:207` already covers this same
  // `creationReady` half of the guard. It stays as the paired negative control for case 3, which is
  // what gives case 3's `toBe(1)` something to contrast against inside this file.
  it('rejects with zero transactions opened when creationReady is false but a port is bound', async () => {
    const port = observingTransactionPort()
    const authority = new CoreEngineSubprocessAuthority({
      creationReady: false,
      transactionPort: port,
    })

    const result = await authority.execute({
      type: SUBPROCESS_SPAWN_INTENT,
      command: wellFormedCommand(),
    })

    // Primary, structural assertion: the guard fires before the transaction boundary.
    expect(port.transactionCalls()).toBe(0)
    expect(port.loadParentSnapshotCalls()).toBe(0)

    const rejected = rejection(result)
    expect(rejected.code).toBe('SUBPROCESS_STATE_CONFLICT')
    // Secondary: the two same-code rejections carry different messages, so this confirms which
    // one was produced. It is corroboration, never the load-bearing assertion.
    expect(rejected.message).toContain(GUARD_MESSAGE_FRAGMENT)
    expect(rejected.message).not.toContain(SEAM_MESSAGE_FRAGMENT)
  })

  it('fails closed by resolving, not throwing, when creationReady is true but no port is bound', async () => {
    // No transaction double is constructed here on purpose. With `transactionPort: undefined` there
    // is nothing to inject, so a call counter would read zero under every implementation — correct
    // or broken — and would assert nothing at all.
    const authority = new CoreEngineSubprocessAuthority({
      creationReady: true,
      transactionPort: undefined,
    })

    let thrownByExecute: unknown
    const settled = await authority
      .execute({ type: SUBPROCESS_SPAWN_INTENT, command: wellFormedCommand() })
      .catch((error: unknown) => {
        thrownByExecute = error
        return null
      })

    // Load-bearing assertion of this case, stated rather than implied: `execute` must SETTLE.
    // Without the `!this.options.transactionPort` term in the guard the code reaches
    // `this.options.transactionPort!.transaction(...)` and throws an unguarded `TypeError`, so this
    // is what names the missing guard term instead of an incidental crash further down.
    expect(
      thrownByExecute,
      'execute must fail closed by resolving the guard rejection, never by throwing'
    ).toBeUndefined()
    expect(settled).not.toBeNull()

    // ...and what it settles to must be the guard's rejection, not some other refusal.
    const rejected = rejection(settled!)
    expect(rejected.code).toBe('SUBPROCESS_STATE_CONFLICT')
    expect(rejected.message).toContain(GUARD_MESSAGE_FRAGMENT)
    expect(rejected.message).not.toContain(SEAM_MESSAGE_FRAGMENT)
  })

  it('positive control: with both guard halves satisfied the port is entered exactly once and rejection moves to the in-transaction seam', async () => {
    const port = observingTransactionPort()
    const authority = new CoreEngineSubprocessAuthority({
      creationReady: true,
      transactionPort: port,
    })

    const result = await authority.execute({
      type: SUBPROCESS_SPAWN_INTENT,
      command: wellFormedCommand(),
    })

    // Proves the double is reachable, so the zero counts above measure the guard and not a port
    // that could never have been called.
    expect(port.transactionCalls()).toBe(1)
    expect(port.loadParentSnapshotCalls()).toBe(1)

    const rejected = rejection(result)
    // Same error code as the guard, different origin — which is exactly why the call count, not
    // the code, is the discriminator this suite relies on.
    expect(rejected.code).toBe('SUBPROCESS_STATE_CONFLICT')
    expect(rejected.message).toContain(SEAM_MESSAGE_FRAGMENT)
    expect(rejected.message).not.toContain(GUARD_MESSAGE_FRAGMENT)
  })
})
