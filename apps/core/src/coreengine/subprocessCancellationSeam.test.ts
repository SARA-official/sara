/**
 * Proves the "productive Naht" that `plan-item:sara:unreachable-cancellation` tracks: the real
 * production singleton exported from `subprocessPersistencePorts.ts` (not a locally constructed
 * test authority — `subprocessComposeBinding.test.ts` already covers `composeSubprocessAuthority`
 * in isolation) carries `cancellationReady: true` and a real, DB-backed cancellation persistence
 * port. Spawn authority wiring is already enabled by merged E09 Gate 2; model visibility remains
 * separately controlled by Gate 3's `subprocessCreationReady` capability.
 *
 * The cancellation branch was authored before #1101 merged. Current `dev` intentionally composes
 * the production singleton with both authority readiness and real ports; Gate 1 and the schema
 * fence still fail closed inside the transaction, while Gate 3 controls whether the model sees
 * `helper_run_start`.
 *
 * The discriminator follows `subprocessComposeBinding.test.ts`: stub the port's schema census as
 * ready, replace its `transaction` method with one that raises a sentinel, and assert control
 * reaches it. This proves a real port is bound without depending on `getDatabase()`'s pool actually
 * connecting (blocked in the unit-test environment by `SARA_UNIT_TESTS`, see `database-runtime.ts`).
 */
import { afterEach, describe, expect, it, vi } from 'vitest'

import { getCanonicalAgentToolGatedReason } from '../ai-employees/canonical/tools/contracts/availability'
import {
  SUBPROCESS_CANCEL_INTENT,
  SUBPROCESS_SPAWN_INTENT,
} from '../ai-employees/canonical/subprocess'
import { ids } from '../ai-employees/canonical/subprocess/testFixtures'
import type { AgentRuntimeSchemaReadiness } from '../ai-employees/canonical/runtime/schemaReadiness'
import type {
  CoreEngineSubprocessCancelCommand,
  CoreEngineSubprocessSpawnCommand,
} from './subprocessAuthority'
import {
  CoreEngineSubprocessCancellationPersistencePort,
  CoreEngineSubprocessSpawnPersistencePort,
  coreEngineSubprocessAuthority,
} from './subprocessPersistencePorts'

const CANCEL_QUERY_SENTINEL =
  'subprocess cancellation seam probe: entered the real cancellation port'
const SPAWN_QUERY_SENTINEL = 'subprocess cancellation seam probe: entered the real spawn port'

const SCHEMA_READY: AgentRuntimeSchemaReadiness = {
  activationEnabled: true,
  schemaReady: true,
  ready: true,
  reason: 'ready',
  missingRequirements: [],
}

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
    request: {
      objective: 'Inspect the explicit source and return structured findings.',
      expected_output_schema_json: { type: 'object' },
      context_refs: [{ ref_type: 'object_ref', ref_id: 'object_ref:1' }],
      evidence_refs: [],
      allowed_tools: ['connected_system_read'],
      denied_tools: [],
      data_scopes: ['object:read'],
      write_scopes: [],
      budget_requested: { input_tokens: 10, output_tokens: 10, tool_calls: 1, cost_micros: 10 },
      deadline_at: '2099-08-15T12:00:00.000Z',
    },
  }
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('production coreEngineSubprocessAuthority singleton: cancellation seam', () => {
  it('cancellationReady is true and a real cancellation persistence port is bound: driving executeCancel reaches it', async () => {
    vi.spyOn(
      CoreEngineSubprocessCancellationPersistencePort.prototype,
      'resolveSchemaReadiness'
    ).mockResolvedValue(SCHEMA_READY)
    vi.spyOn(
      CoreEngineSubprocessCancellationPersistencePort.prototype,
      'transaction'
    ).mockRejectedValue(new Error(CANCEL_QUERY_SENTINEL))

    await expect(
      coreEngineSubprocessAuthority.executeCancel({
        type: SUBPROCESS_CANCEL_INTENT,
        command: wellFormedCancelCommand(),
      })
    ).rejects.toThrow(CANCEL_QUERY_SENTINEL)
  })

  it('control: authority wiring does not bypass Gate 3 model visibility', async () => {
    vi.spyOn(
      CoreEngineSubprocessSpawnPersistencePort.prototype,
      'resolveSchemaReadiness'
    ).mockResolvedValue(SCHEMA_READY)
    const transactionSpy = vi
      .spyOn(CoreEngineSubprocessSpawnPersistencePort.prototype, 'transaction')
      .mockRejectedValue(new Error(SPAWN_QUERY_SENTINEL))

    // #1101's authority readiness is real: with a ready schema pole, execution reaches the
    // canonical port. The model surface is a separate Gate 3 decision and must remain withheld
    // until its context capability is explicitly true.
    await expect(
      coreEngineSubprocessAuthority.execute({
        type: SUBPROCESS_SPAWN_INTENT,
        command: wellFormedSpawnCommand(),
      })
    ).rejects.toThrow(SPAWN_QUERY_SENTINEL)
    expect(transactionSpy).toHaveBeenCalledTimes(1)
    expect(
      getCanonicalAgentToolGatedReason('helper_run_start', { subprocessCreationReady: false })
    ).toMatchObject({ reason: 'subprocess_creation_unavailable' })
    expect(
      getCanonicalAgentToolGatedReason('helper_run_start', { subprocessCreationReady: true })
    ).toBeNull()
  })
})
