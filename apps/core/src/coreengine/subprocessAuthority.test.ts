import { describe, expect, it, vi } from 'vitest'

import {
  SUBPROCESS_CANCEL_INTENT,
  SUBPROCESS_HARD_DENIED_TOOLS,
  SUBPROCESS_SPAWN_INTENT,
  type SpawnSubprocessRequest,
} from '../ai-employees/canonical/subprocess'
import { budget, ids, subprocessEnvelope } from '../ai-employees/canonical/subprocess/testFixtures'
import {
  COREENGINE_SUBPROCESS_HUMAN_CANCEL_INTENT,
  CoreEngineSubprocessAuthority,
  type CoreEngineSubprocessHumanCancelCommand,
  type CoreEngineSubprocessHumanCancellationCommitOutcome,
  type CoreEngineSubprocessHumanCancellationSnapshot,
  type CoreEngineSubprocessHumanCancellationTransaction,
  type PersistedCoreEngineSubprocessHumanCancellation,
  coreEngineSubprocessCancelCorrelationId,
  coreEngineSubprocessCancelIdempotencyKey,
  coreEngineSubprocessDispatchRecord,
  coreEngineSubprocessSpawnCorrelationId,
  coreEngineSubprocessSpawnIdempotencyKey,
  type CoreEngineSubprocessCancelCommand,
  type CoreEngineSubprocessCancellationCommitOutcome,
  type CoreEngineSubprocessCancellationSnapshot,
  type CoreEngineSubprocessCancellationTransaction,
  type CoreEngineSubprocessParentSnapshot,
  type CoreEngineSubprocessSpawnTransaction,
  type PersistedCoreEngineSubprocessCancellation,
} from './subprocessAuthority'

function request(overrides: Partial<SpawnSubprocessRequest> = {}): SpawnSubprocessRequest {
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
    ...overrides,
  }
}

function snapshot(
  overrides: Partial<CoreEngineSubprocessParentSnapshot> = {}
): CoreEngineSubprocessParentSnapshot {
  const envelope = subprocessEnvelope()
  return {
    tenantId: ids.tenant,
    ownerEmployeeId: ids.owner,
    rootSessionId: ids.rootSession,
    parentSessionId: ids.parentSession,
    parentSessionVersion: 7,
    parentRunId: ids.parentRun,
    parentRunLeaseOwner: 'worker-1',
    parentRunLeaseGeneration: 3,
    parentRunLeaseExpiresAt: '2099-08-15T12:00:00.000Z',
    parentRunFinishedAt: null,
    parentStepId: ids.parentStep,
    parentToolCallId: 'tool-call-1',
    parentSubprocessId: null,
    ownerHatId: '10000000-0000-4000-8000-000000000009',
    parentAgentLoopVersion: 'canonical',
    parentPolicyId: null,
    parentModelId: null,
    parentAuthority: {
      allowed_tools: ['connected_system_read', 'document_lookup_one'],
      denied_tools: [],
      data_scopes: ['object:read'],
      write_scopes: [],
    },
    parentContextRefs: envelope.context_refs,
    parentEvidenceRefs: envelope.evidence_refs,
    parentPreReservationRemainingBudget: budget(10),
    activeSiblingReservedBudget: budget(2),
    activeSiblingCount: 2,
    maxActiveSiblings: 4,
    policyBudgetCeiling: budget(9),
    policySnapshotRef: 'policy:subprocess:v1',
    ...overrides,
  }
}

function command(spawnRequest = request()) {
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
    request: spawnRequest,
  }
}

function transactionHarness(parent = snapshot()) {
  type PersistSpawnInput = Parameters<CoreEngineSubprocessSpawnTransaction['persistSpawn']>[0]
  const persistSpawn = vi.fn(async (_input: PersistSpawnInput) => undefined)
  const trx: CoreEngineSubprocessSpawnTransaction = {
    findPersistedSpawn: vi.fn(async () => null),
    loadParentSnapshot: vi.fn(async () => parent),
    persistSpawn,
  }
  const transaction = vi.fn(async (operation) => operation(trx))
  return { persistSpawn, transaction, port: { transaction } }
}

function cancelCommand(
  overrides: Partial<CoreEngineSubprocessCancelCommand> = {}
): CoreEngineSubprocessCancelCommand {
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
    ...overrides,
  }
}

function cancellationSnapshot(
  overrides: Partial<CoreEngineSubprocessCancellationSnapshot> = {}
): CoreEngineSubprocessCancellationSnapshot {
  return {
    dispatch: subprocessEnvelope(),
    tenantId: ids.tenant,
    ownerEmployeeId: ids.owner,
    parentSessionId: ids.parentSession,
    parentSessionVersion: 7,
    parentRunId: ids.parentRun,
    parentRunLeaseOwner: 'worker-1',
    parentRunLeaseGeneration: 3,
    parentRunLeaseExpiresAt: '2099-08-15T12:00:00.000Z',
    parentRunFinishedAt: null,
    parentStepId: ids.parentStep,
    parentToolCallId: 'tool-call-1',
    parentAgentLoopVersion: 'canonical',
    terminal: { terminalCommit: 'none', cancellationVersion: 3 },
    ...overrides,
  }
}

function cancellationHarness(
  input: {
    snapshot?: CoreEngineSubprocessCancellationSnapshot | null
    persisted?: PersistedCoreEngineSubprocessCancellation | null
    commit?: CoreEngineSubprocessCancellationCommitOutcome
  } = {}
) {
  let persisted = input.persisted ?? null
  const loadCancellationSnapshot = vi.fn(async () =>
    input.snapshot === undefined ? cancellationSnapshot() : input.snapshot
  )
  const persistCancellationIfStillAuthorized = vi.fn(async (commitInput) => {
    const outcome = input.commit ?? ({ outcome: 'committed' } as const)
    if (outcome.outcome === 'committed') {
      persisted = {
        actionLogId: commitInput.action.actionLogId,
        action: commitInput.action,
      }
    }
    return outcome
  })
  const trx: CoreEngineSubprocessCancellationTransaction = {
    findPersistedCancellation: vi.fn(async () => persisted),
    loadCancellationSnapshot,
    persistCancellationIfStillAuthorized,
  }
  const transaction = vi.fn(async (operation) => operation(trx))
  return {
    trx,
    transaction,
    loadCancellationSnapshot,
    persistCancellationIfStillAuthorized,
    port: { transaction },
  }
}

function cancellationAuthority(
  harness = cancellationHarness(),
  overrides: Partial<ConstructorParameters<typeof CoreEngineSubprocessAuthority>[0]> = {}
) {
  const generatedIds = [
    '10000000-0000-4000-8000-000000000091',
    '10000000-0000-4000-8000-000000000092',
  ]
  return new CoreEngineSubprocessAuthority({
    creationReady: false,
    cancellationReady: true,
    cancellationTransactionPort: harness.port,
    now: () => new Date('2026-08-14T12:00:00.000Z'),
    idFactory: () => generatedIds.shift()!,
    ...overrides,
  })
}

const humanActorUserId = '20000000-0000-4000-8000-000000000001'

function humanCancelCommand(
  overrides: Partial<CoreEngineSubprocessHumanCancelCommand> = {}
): CoreEngineSubprocessHumanCancelCommand {
  return {
    tenantId: ids.tenant,
    actorUserId: humanActorUserId,
    subprocessId: ids.subprocess,
    reason: 'human_requested',
    ...overrides,
  }
}

function humanCancellationHarness(
  input: {
    snapshot?: CoreEngineSubprocessHumanCancellationSnapshot | null
    persisted?: PersistedCoreEngineSubprocessHumanCancellation | null
    commit?: CoreEngineSubprocessHumanCancellationCommitOutcome
  } = {}
) {
  let persisted = input.persisted ?? null
  const loadHumanCancellationSnapshot = vi.fn(async () =>
    input.snapshot === undefined
      ? {
          tenantId: ids.tenant,
          subprocessId: ids.subprocess,
          parentSessionId: ids.parentSession,
          childSessionId: ids.childSession,
          taskId: '40000000-0000-4000-8000-000000000001',
          ownerEmployeeId: ids.owner,
          actorAuthorizedAs: 'task_owner' as const,
          terminal: { terminalCommit: 'none' as const, cancellationVersion: 0 },
        }
      : input.snapshot
  )
  const persistHumanCancellation = vi.fn(async (persistInput) => {
    const outcome = input.commit ?? ({ outcome: 'committed' } as const)
    if (outcome.outcome === 'committed') {
      persisted = { actionLogId: persistInput.action.actionLogId, action: persistInput.action }
    }
    return outcome
  })
  const trx: CoreEngineSubprocessHumanCancellationTransaction = {
    findPersistedHumanCancellation: vi.fn(async () => persisted),
    loadHumanCancellationSnapshot,
    persistHumanCancellation,
  }
  const transaction = vi.fn(async (operation) => operation(trx))
  return {
    trx,
    transaction,
    loadHumanCancellationSnapshot,
    persistHumanCancellation,
    port: { transaction },
  }
}

function humanCancellationAuthority(
  harness = humanCancellationHarness(),
  overrides: Partial<ConstructorParameters<typeof CoreEngineSubprocessAuthority>[0]> = {}
) {
  const generatedIds = [
    '20000000-0000-4000-8000-000000000091',
    '20000000-0000-4000-8000-000000000092',
  ]
  return new CoreEngineSubprocessAuthority({
    creationReady: false,
    humanCancellationTransactionPort: harness.port,
    idFactory: () => generatedIds.shift()!,
    ...overrides,
  })
}

describe('CoreEngine same-employee subprocess authority', () => {
  it('fails closed before opening a transaction while the P11/P12 creation gate is disabled', async () => {
    const harness = transactionHarness()
    const authority = new CoreEngineSubprocessAuthority({
      creationReady: false,
      transactionPort: harness.port,
    })

    await expect(
      authority.execute({ type: SUBPROCESS_SPAWN_INTENT, command: command() })
    ).resolves.toMatchObject({ status: 'rejected', code: 'SUBPROCESS_STATE_CONFLICT' })
    expect(harness.transaction).not.toHaveBeenCalled()
    expect(harness.persistSpawn).not.toHaveBeenCalled()
  })

  it('fails closed before a transaction when cancellation authority is feature-off', async () => {
    const harness = cancellationHarness()
    const authority = cancellationAuthority(harness, { cancellationReady: false })

    await expect(
      authority.executeCancel({ type: SUBPROCESS_CANCEL_INTENT, command: cancelCommand() })
    ).resolves.toMatchObject({
      status: 'rejected',
      code: 'SUBPROCESS_STATE_CONFLICT',
      message: expect.stringContaining('disabled'),
    })
    expect(harness.transaction).not.toHaveBeenCalled()
  })

  it.each([
    ['padded lease owner', () => cancelCommand({ runLeaseOwner: ' worker-1' })],
    ['padded tool call', () => cancelCommand({ toolCallId: 'tool-call-1 ' })],
    ['padded reason code', () => cancelCommand({ reasonCode: ' owner_cancelled' })],
    [
      'unknown cyclic field',
      () => {
        const cyclic: Record<string, unknown> = {}
        cyclic.self = cyclic
        return { ...cancelCommand(), unknown: cyclic }
      },
    ],
  ])(
    'rejects malformed cancel input (%s) with a bounded constant identity',
    async (_label, make) => {
      const harness = cancellationHarness()
      const authority = cancellationAuthority(harness)

      await expect(
        authority.executeCancel({
          type: SUBPROCESS_CANCEL_INTENT,
          command: make() as CoreEngineSubprocessCancelCommand,
        })
      ).resolves.toEqual({
        status: 'rejected',
        code: 'SUBPROCESS_CONTRACT_INVALID',
        message: 'invalid subprocess cancellation command',
        idempotencyKey: expect.stringMatching(/^[a-f0-9]{64}$/),
        correlationId: 'invalid-subprocess-cancel-command',
      })
      expect(harness.transaction).not.toHaveBeenCalled()
    }
  )

  it('keeps existing subprocesses cancellable while new creation is feature-off', async () => {
    const harness = cancellationHarness()
    const authority = cancellationAuthority(harness, { creationReady: false })

    await expect(
      authority.executeCancel({ type: SUBPROCESS_CANCEL_INTENT, command: cancelCommand() })
    ).resolves.toMatchObject({
      status: 'cancelled',
      cancellationVersion: 4,
      runtimeAbort: 'deferred',
    })
    expect(harness.persistCancellationIfStillAuthorized).toHaveBeenCalledTimes(1)
  })

  it('commits durable intent, cancelled state, and action-log evidence in one atomic call', async () => {
    const harness = cancellationHarness()
    const command = cancelCommand()
    const authority = cancellationAuthority(harness)

    const result = await authority.executeCancel({ type: SUBPROCESS_CANCEL_INTENT, command })

    expect(result).toMatchObject({
      status: 'cancelled',
      actionLogId: '10000000-0000-4000-8000-000000000091',
      cancellationResultId: '10000000-0000-4000-8000-000000000092',
      subprocessId: ids.subprocess,
      cancellationVersion: 4,
      runtimeAbort: 'deferred',
    })
    expect(harness.persistCancellationIfStillAuthorized).toHaveBeenCalledTimes(1)
    const persisted = harness.persistCancellationIfStillAuthorized.mock.calls[0]![0]
    expect(persisted.intent).toEqual({ type: SUBPROCESS_CANCEL_INTENT, command })
    expect(persisted.action).toMatchObject({
      type: 'subprocess.cancel',
      actionLogId: '10000000-0000-4000-8000-000000000091',
      cancellationState: {
        resultId: '10000000-0000-4000-8000-000000000092',
        terminalStatus: 'cancelled',
        outboxState: 'pending',
        reasonCode: 'owner_cancelled',
        actionLogRef: 'action_log:10000000-0000-4000-8000-000000000091',
      },
      policyEvidence: {
        authority: 'coreengine',
        target_scope: 'same_employee_subprocess_only',
        requester_run_employee_delegation_cascade: 'forbidden',
      },
      runtimeAbort: 'post_commit_deferred',
    })
    expect(persisted.finalFence).toEqual({
      tenantId: ids.tenant,
      ownerEmployeeId: ids.owner,
      sessionId: ids.parentSession,
      sessionVersion: 7,
      runId: ids.parentRun,
      runLeaseOwner: 'worker-1',
      runLeaseGeneration: 3,
      stepId: ids.parentStep,
      toolCallId: 'tool-call-1',
      subprocessId: ids.subprocess,
      expectedTerminalCommit: 'none',
      expectedCancellationVersion: 3,
      runMustBeUnfinishedAtCommit: true,
      leaseMustBeUnexpiredAtCommit: true,
    })
  })

  it('derives deterministic cancel idempotency and exact correlation from the parsed fence', () => {
    const command = cancelCommand()
    expect(coreEngineSubprocessCancelIdempotencyKey({ ...command })).toBe(
      coreEngineSubprocessCancelIdempotencyKey(command)
    )
    expect(
      coreEngineSubprocessCancelIdempotencyKey({ ...command, runLeaseGeneration: 4 })
    ).not.toBe(coreEngineSubprocessCancelIdempotencyKey(command))
    expect(coreEngineSubprocessCancelCorrelationId(command)).toBe(
      `${ids.parentRun}:${ids.parentStep}:tool-call-1:subprocess.cancel:${ids.subprocess}`
    )
  })

  it('replays exact cancellation deterministically without reloading or persisting', async () => {
    const harness = cancellationHarness()
    const authority = cancellationAuthority(harness)
    const intent = { type: SUBPROCESS_CANCEL_INTENT, command: cancelCommand() } as const

    const first = await authority.executeCancel(intent)
    const second = await authority.executeCancel(intent)

    expect(first).toMatchObject({ status: 'cancelled' })
    expect(second).toMatchObject({
      status: 'duplicate',
      actionLogId: first.status === 'cancelled' ? first.actionLogId : '',
      cancellationResultId: first.status === 'cancelled' ? first.cancellationResultId : '',
      cancellationVersion: 4,
    })
    expect(harness.loadCancellationSnapshot).toHaveBeenCalledTimes(1)
    expect(harness.persistCancellationIfStillAuthorized).toHaveBeenCalledTimes(1)
  })

  it('strict-parses the full persisted replay and rejects altered or extra action data', async () => {
    const seedHarness = cancellationHarness()
    await cancellationAuthority(seedHarness).executeCancel({
      type: SUBPROCESS_CANCEL_INTENT,
      command: cancelCommand(),
    })
    const persistedAction =
      seedHarness.persistCancellationIfStillAuthorized.mock.calls[0]![0].action
    const harness = cancellationHarness({
      persisted: {
        actionLogId: persistedAction.actionLogId,
        action: { ...persistedAction, unreviewed: true },
      },
    })

    await expect(
      cancellationAuthority(harness).executeCancel({
        type: SUBPROCESS_CANCEL_INTENT,
        command: cancelCommand(),
      })
    ).resolves.toMatchObject({
      status: 'rejected',
      code: 'SUBPROCESS_IDEMPOTENCY_MISMATCH',
    })
    expect(harness.loadCancellationSnapshot).not.toHaveBeenCalled()
    expect(harness.persistCancellationIfStillAuthorized).not.toHaveBeenCalled()
  })

  it('returns the existing completion when completion wins before cancellation', async () => {
    const harness = cancellationHarness({
      snapshot: cancellationSnapshot({
        terminal: {
          terminalCommit: 'result',
          cancellationVersion: 3,
          resultId: '10000000-0000-4000-8000-000000000093',
        },
      }),
    })

    await expect(
      cancellationAuthority(harness).executeCancel({
        type: SUBPROCESS_CANCEL_INTENT,
        command: cancelCommand(),
      })
    ).resolves.toMatchObject({
      status: 'already_terminal',
      resultId: '10000000-0000-4000-8000-000000000093',
      runtimeAbort: 'not_requested',
    })
    expect(harness.persistCancellationIfStillAuthorized).not.toHaveBeenCalled()
  })

  it('lets completion remain the one terminal winner when cancel loses the final atomic race', async () => {
    const harness = cancellationHarness({
      commit: {
        outcome: 'terminal_race_lost',
        terminal: {
          terminalCommit: 'result',
          cancellationVersion: 3,
          resultId: '10000000-0000-4000-8000-000000000093',
        },
      },
    })

    await expect(
      cancellationAuthority(harness).executeCancel({
        type: SUBPROCESS_CANCEL_INTENT,
        command: cancelCommand(),
      })
    ).resolves.toMatchObject({
      status: 'already_terminal',
      resultId: '10000000-0000-4000-8000-000000000093',
    })
    expect(harness.persistCancellationIfStillAuthorized).toHaveBeenCalledTimes(1)
  })

  it('fails when the exact lease expires after snapshot but before final atomic persistence', async () => {
    const harness = cancellationHarness({ commit: { outcome: 'runtime_fence_lost' } })

    await expect(
      cancellationAuthority(harness).executeCancel({
        type: SUBPROCESS_CANCEL_INTENT,
        command: cancelCommand(),
      })
    ).resolves.toMatchObject({
      status: 'rejected',
      code: 'SUBPROCESS_STATE_CONFLICT',
      message: expect.stringContaining('before atomic cancellation commit'),
    })
    expect(harness.persistCancellationIfStillAuthorized).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['tenant', { tenantId: '20000000-0000-4000-8000-000000000001' }],
    ['owner', { ownerEmployeeId: '20000000-0000-4000-8000-000000000002' }],
    ['session', { parentSessionId: '20000000-0000-4000-8000-000000000003' }],
    ['run', { parentRunId: '20000000-0000-4000-8000-000000000004' }],
    ['lease owner', { parentRunLeaseOwner: 'worker-2' }],
    ['lease generation', { parentRunLeaseGeneration: 4 }],
    ['step', { parentStepId: '20000000-0000-4000-8000-000000000005' }],
    ['tool call', { parentToolCallId: 'tool-call-2' }],
    ['finished run', { parentRunFinishedAt: '2026-08-14T11:00:00.000Z' }],
    ['expired lease', { parentRunLeaseExpiresAt: '2026-08-14T11:00:00.000Z' }],
  ])('rejects exact cancellation fence mismatch: %s', async (_label, overrides) => {
    const harness = cancellationHarness({ snapshot: cancellationSnapshot(overrides) })

    await expect(
      cancellationAuthority(harness).executeCancel({
        type: SUBPROCESS_CANCEL_INTENT,
        command: cancelCommand(),
      })
    ).resolves.toMatchObject({ status: 'rejected' })
    expect(harness.persistCancellationIfStillAuthorized).not.toHaveBeenCalled()
  })

  it.each([
    [
      'dispatch parent step',
      {
        lineage: {
          ...subprocessEnvelope().lineage,
          parent_step_id: '20000000-0000-4000-8000-000000000006',
        },
      },
    ],
    [
      'dispatch parent tool call',
      { lineage: { ...subprocessEnvelope().lineage, parent_tool_call_id: 'tool-call-foreign' } },
    ],
  ])('rejects a foreign %s even inside the same owner run', async (_label, dispatchOverride) => {
    const harness = cancellationHarness({
      snapshot: cancellationSnapshot({
        dispatch: subprocessEnvelope(dispatchOverride),
      }),
    })

    await expect(
      cancellationAuthority(harness).executeCancel({
        type: SUBPROCESS_CANCEL_INTENT,
        command: cancelCommand(),
      })
    ).resolves.toMatchObject({ status: 'rejected', code: 'SUBPROCESS_STATE_CONFLICT' })
    expect(harness.persistCancellationIfStillAuthorized).not.toHaveBeenCalled()
  })

  it('preserves the same employee, narrows budget, injects the hard denylist, and persists once', async () => {
    const harness = transactionHarness()
    const authority = new CoreEngineSubprocessAuthority({
      creationReady: true,
      transactionPort: harness.port,
    })

    const result = await authority.execute({ type: SUBPROCESS_SPAWN_INTENT, command: command() })

    expect(result).toMatchObject({ status: 'accepted' })
    expect(harness.persistSpawn).toHaveBeenCalledTimes(1)
    const persisted = harness.persistSpawn.mock.calls[0]![0]
    expect(persisted.action.type).toBe('subprocess.spawn')
    expect(persisted.action.envelope).toMatchObject({
      owner_employee_id: ids.owner,
      principal: { principal_type: 'agent', principal_id: ids.owner },
      reporting_target: { session_id: ids.parentSession },
      budget_reserved: budget(8),
    })
    expect(persisted.action.envelope.lineage.child_session_id).not.toBe(ids.parentSession)
    expect(persisted.action.envelope.authority.denied_tools).toEqual(
      expect.arrayContaining([...SUBPROCESS_HARD_DENIED_TOOLS])
    )
    expect(persisted.policyEvidence).toMatchObject({
      authority: 'coreengine',
      decision: 'allow',
      effective_budget: budget(8),
    })
    expect(coreEngineSubprocessDispatchRecord(persisted.action).write_scope_json).toEqual({
      data_scopes: ['object:read'],
      write_scopes: [],
    })
  })

  it('canonicalizes nested object key order for exact idempotency and replay', async () => {
    const schemaA = {
      type: 'object',
      properties: { b: { type: 'string', title: 'B' }, a: { title: 'A', type: 'number' } },
    }
    const schemaB = {
      properties: { a: { type: 'number', title: 'A' }, b: { title: 'B', type: 'string' } },
      type: 'object',
    }
    const commandA = command(request({ expected_output_schema_json: schemaA }))
    const commandB = command(request({ expected_output_schema_json: schemaB }))
    const idempotencyKey = coreEngineSubprocessSpawnIdempotencyKey(commandA)
    expect(coreEngineSubprocessSpawnIdempotencyKey(commandB)).toBe(idempotencyKey)

    const persistedEnvelope = subprocessEnvelope({
      expected_output_schema_json: schemaA,
      deadline_at: commandA.request.deadline_at,
      idempotency_key: idempotencyKey,
      correlation_id: coreEngineSubprocessSpawnCorrelationId(commandA),
      authority: {
        allowed_tools: commandA.request.allowed_tools,
        denied_tools: [...SUBPROCESS_HARD_DENIED_TOOLS],
        data_scopes: commandA.request.data_scopes,
        write_scopes: commandA.request.write_scopes,
      },
    })
    const trx: CoreEngineSubprocessSpawnTransaction = {
      findPersistedSpawn: vi.fn(async () => ({
        actionLogId: '10000000-0000-4000-8000-000000000099',
        idempotencyKey,
        envelope: persistedEnvelope,
      })),
      loadParentSnapshot: vi.fn(async () => snapshot()),
      persistSpawn: vi.fn(async () => undefined),
    }
    const authority = new CoreEngineSubprocessAuthority({
      creationReady: true,
      transactionPort: { transaction: async (operation) => operation(trx) },
    })

    await expect(
      authority.execute({ type: SUBPROCESS_SPAWN_INTENT, command: commandB })
    ).resolves.toMatchObject({ status: 'duplicate', actionLogId: expect.any(String) })
    expect(trx.loadParentSnapshot).not.toHaveBeenCalled()
    expect(trx.persistSpawn).not.toHaveBeenCalled()
  })

  it('rejects the fifth sibling and never calls the atomic persistence port', async () => {
    const harness = transactionHarness(snapshot({ activeSiblingCount: 4 }))
    const authority = new CoreEngineSubprocessAuthority({
      creationReady: true,
      transactionPort: harness.port,
    })

    await expect(
      authority.execute({ type: SUBPROCESS_SPAWN_INTENT, command: command() })
    ).resolves.toMatchObject({ status: 'rejected', code: 'SUBPROCESS_SIBLING_LIMIT_REACHED' })
    expect(harness.persistSpawn).not.toHaveBeenCalled()
  })

  it('returns a server-derived parent intersection for authority widening without persisting', async () => {
    const parentAuthority = {
      allowed_tools: ['connected_system_read', 'parent_denied_tool', 'person_question_ask'],
      denied_tools: ['parent_denied_tool'],
      data_scopes: ['object:read'],
      write_scopes: ['task:comment'],
    }
    const harness = transactionHarness(snapshot({ parentAuthority }))
    const authority = new CoreEngineSubprocessAuthority({
      creationReady: true,
      transactionPort: harness.port,
    })

    await expect(
      authority.execute({
        type: SUBPROCESS_SPAWN_INTENT,
        command: command(
          request({
            allowed_tools: [
              'connected_system_read',
              'parent_denied_tool',
              'person_question_ask',
              'not_parent_allowed',
            ],
            data_scopes: ['object:read', 'secret:read'],
            write_scopes: ['task:comment', 'task:delete'],
          })
        ),
      })
    ).resolves.toMatchObject({
      status: 'rejected',
      code: 'SUBPROCESS_SCOPE_WIDENING',
      permittedAuthority: {
        allowed_tools: ['connected_system_read'],
        data_scopes: ['object:read'],
        write_scopes: ['task:comment'],
      },
    })
    expect(harness.persistSpawn).not.toHaveBeenCalled()
  })

  it('does not attach a scope correction to a context-ref widening', async () => {
    const harness = transactionHarness()
    const authority = new CoreEngineSubprocessAuthority({
      creationReady: true,
      transactionPort: harness.port,
    })

    const result = await authority.execute({
      type: SUBPROCESS_SPAWN_INTENT,
      command: command(
        request({ context_refs: [{ ref_type: 'task', ref_id: 'not-parent-visible' }] })
      ),
    })

    expect(result).toMatchObject({ status: 'rejected', code: 'SUBPROCESS_SCOPE_WIDENING' })
    expect(result).not.toHaveProperty('permittedAuthority')
    expect(harness.persistSpawn).not.toHaveBeenCalled()
  })

  it.each([
    ['finished', { parentRunFinishedAt: '2026-08-14T12:00:00.000Z' }],
    ['expired', { parentRunLeaseExpiresAt: '2020-08-14T12:00:00.000Z' }],
  ])('rejects an %s parent run before persistence', async (_label, overrides) => {
    const harness = transactionHarness(snapshot(overrides))
    const authority = new CoreEngineSubprocessAuthority({
      creationReady: true,
      transactionPort: harness.port,
    })

    await expect(
      authority.execute({ type: SUBPROCESS_SPAWN_INTENT, command: command() })
    ).resolves.toMatchObject({
      status: 'rejected',
      code: 'SUBPROCESS_STATE_CONFLICT',
      message: expect.stringContaining('unfinished'),
    })
    expect(harness.persistSpawn).not.toHaveBeenCalled()
  })

  it('rejects a noncanonical parent loop before persistence', async () => {
    const harness = transactionHarness(snapshot({ parentAgentLoopVersion: 'legacy' }))
    const authority = new CoreEngineSubprocessAuthority({
      creationReady: true,
      transactionPort: harness.port,
    })

    await expect(
      authority.execute({ type: SUBPROCESS_SPAWN_INTENT, command: command() })
    ).resolves.toMatchObject({
      status: 'rejected',
      code: 'SUBPROCESS_STATE_CONFLICT',
      message: expect.stringContaining('canonical'),
    })
    expect(harness.persistSpawn).not.toHaveBeenCalled()
  })

  it('rejects a nonfuture subprocess deadline before persistence', async () => {
    const harness = transactionHarness()
    const authority = new CoreEngineSubprocessAuthority({
      creationReady: true,
      transactionPort: harness.port,
    })

    await expect(
      authority.execute({
        type: SUBPROCESS_SPAWN_INTENT,
        command: command(request({ deadline_at: '2020-08-14T12:00:00.000Z' })),
      })
    ).resolves.toMatchObject({
      status: 'rejected',
      code: 'SUBPROCESS_STATE_CONFLICT',
      message: expect.stringContaining('future'),
    })
    expect(harness.persistSpawn).not.toHaveBeenCalled()
  })

  it.each(['team_message_send', 'person_question_ask', 'knowledge_entry_propose'])(
    'server-denies forbidden child tool %s even when the model requests it',
    async (forbiddenTool) => {
      const harness = transactionHarness(
        snapshot({
          parentAuthority: {
            ...snapshot().parentAuthority,
            allowed_tools: ['connected_system_read', forbiddenTool],
          },
        })
      )
      const authority = new CoreEngineSubprocessAuthority({
        creationReady: true,
        transactionPort: harness.port,
      })

      await expect(
        authority.execute({
          type: SUBPROCESS_SPAWN_INTENT,
          command: command(request({ allowed_tools: [forbiddenTool] })),
        })
      ).resolves.toMatchObject({ status: 'rejected', code: 'SUBPROCESS_FORBIDDEN_TOOL' })
      expect(harness.persistSpawn).not.toHaveBeenCalled()
    }
  )

  it.each(['task_owner', 'tenant_admin'] as const)(
    'commits and exactly replays an authorized human cancellation (%s)',
    async (actorAuthorizedAs) => {
      const harness = humanCancellationHarness({
        snapshot: {
          tenantId: ids.tenant,
          subprocessId: ids.subprocess,
          parentSessionId: ids.parentSession,
          childSessionId: ids.childSession,
          taskId: '40000000-0000-4000-8000-000000000001',
          ownerEmployeeId: ids.owner,
          actorAuthorizedAs,
          terminal: { terminalCommit: 'none', cancellationVersion: 2 },
        },
      })
      const authority = humanCancellationAuthority(harness)
      const intent = {
        type: COREENGINE_SUBPROCESS_HUMAN_CANCEL_INTENT,
        command: humanCancelCommand({ reason: 'please stop this work' }),
      } as const

      const first = await authority.executeHumanCancel(intent)
      const second = await authority.executeHumanCancel(intent)

      expect(first).toMatchObject({
        status: 'cancelled',
        taskId: '40000000-0000-4000-8000-000000000001',
        ownerEmployeeId: ids.owner,
        reason: 'please stop this work',
        cancellationVersion: 3,
      })
      expect(second).toMatchObject({
        status: 'duplicate',
        actionLogId: first.status === 'cancelled' ? first.actionLogId : '',
        cancellationVersion: 3,
      })
      const persistedAction = harness.persistHumanCancellation.mock.calls[0]![0].action
      expect(persistedAction).toMatchObject({
        type: COREENGINE_SUBPROCESS_HUMAN_CANCEL_INTENT,
        actor: { userId: humanActorUserId },
        target: {
          tenantId: ids.tenant,
          subprocessId: ids.subprocess,
          parentSessionId: ids.parentSession,
          childSessionId: ids.childSession,
          taskId: '40000000-0000-4000-8000-000000000001',
          ownerEmployeeId: ids.owner,
          expectedCancellationVersion: 2,
          nextCancellationVersion: 3,
        },
        cancellationState: {
          terminalStatus: 'cancelled',
          outboxState: 'pending',
          reason: 'please stop this work',
        },
        policyEvidence: { authorization: actorAuthorizedAs },
      })
      expect(persistedAction).not.toHaveProperty('executionFence')
      expect(harness.persistHumanCancellation).toHaveBeenCalledTimes(1)
    }
  )

  it('denies a non-owner/non-admin before the terminal persistence port', async () => {
    const harness = humanCancellationHarness({
      snapshot: {
        tenantId: ids.tenant,
        subprocessId: ids.subprocess,
        parentSessionId: ids.parentSession,
        childSessionId: ids.childSession,
        taskId: '40000000-0000-4000-8000-000000000001',
        ownerEmployeeId: ids.owner,
        actorAuthorizedAs: null,
        terminal: { terminalCommit: 'none', cancellationVersion: 0 },
      },
    })

    await expect(
      humanCancellationAuthority(harness).executeHumanCancel({
        type: COREENGINE_SUBPROCESS_HUMAN_CANCEL_INTENT,
        command: humanCancelCommand(),
      })
    ).resolves.toMatchObject({ status: 'rejected', code: 'SUBPROCESS_FORBIDDEN' })
    expect(harness.persistHumanCancellation).not.toHaveBeenCalled()
  })

  it('preserves a completed terminal winner and never overwrites it', async () => {
    const harness = humanCancellationHarness({
      snapshot: {
        tenantId: ids.tenant,
        subprocessId: ids.subprocess,
        parentSessionId: ids.parentSession,
        taskId: '40000000-0000-4000-8000-000000000001',
        ownerEmployeeId: ids.owner,
        actorAuthorizedAs: 'task_owner',
        terminal: {
          terminalCommit: 'result',
          cancellationVersion: 0,
          resultId: '40000000-0000-4000-8000-000000000002',
        },
      },
    })

    await expect(
      humanCancellationAuthority(harness).executeHumanCancel({
        type: COREENGINE_SUBPROCESS_HUMAN_CANCEL_INTENT,
        command: humanCancelCommand(),
      })
    ).resolves.toMatchObject({
      status: 'already_terminal',
      resultId: '40000000-0000-4000-8000-000000000002',
    })
    expect(harness.persistHumanCancellation).not.toHaveBeenCalled()
  })

  it('reports a concurrent winner without replacing it', async () => {
    const harness = humanCancellationHarness({
      commit: {
        outcome: 'terminal_race_lost',
        terminal: {
          terminalCommit: 'result',
          cancellationVersion: 0,
          resultId: '40000000-0000-4000-8000-000000000003',
        },
      },
    })
    await expect(
      humanCancellationAuthority(harness).executeHumanCancel({
        type: COREENGINE_SUBPROCESS_HUMAN_CANCEL_INTENT,
        command: humanCancelCommand(),
      })
    ).resolves.toMatchObject({
      status: 'already_terminal',
      resultId: '40000000-0000-4000-8000-000000000003',
    })
  })
})
