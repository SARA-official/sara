import { describe, expect, it, vi } from 'vitest'

import type {
  DelegateWorkRequest,
  DelegationAuthority,
  DelegationTeamEligibilitySnapshot,
} from '../coordination/delegation'
import {
  COREENGINE_DELEGATION_CAPACITY_LIMIT_REACHED,
  COREENGINE_DELEGATION_INVALID_CONTRACT_IDEMPOTENCY_KEY,
  CoreEngineDelegationAuthority,
  composeCoreEngineDelegationAuthority,
  coreEngineDelegationIdempotencyKey,
  coreEngineDelegationRecord,
  type CoreEngineDelegateWorkAction,
  type CoreEngineDelegateWorkCommand,
  type CoreEngineDelegationAuthoritySnapshot,
  type CoreEngineDelegationTransaction,
  type CoreEngineDelegationTransactionPort,
  type PersistedCoreEngineDelegation,
} from './delegationAuthority'

const IDS = {
  tenant: '10000000-0000-4000-8000-000000000001',
  requester: '10000000-0000-4000-8000-000000000002',
  responsible: '10000000-0000-4000-8000-000000000003',
  reviewer: '10000000-0000-4000-8000-000000000004',
  hat: '10000000-0000-4000-8000-000000000005',
  session: '10000000-0000-4000-8000-000000000006',
  run: '10000000-0000-4000-8000-000000000007',
  step: '10000000-0000-4000-8000-000000000008',
  rootTask: '10000000-0000-4000-8000-000000000009',
  parentTask: '10000000-0000-4000-8000-000000000010',
  delegation: '10000000-0000-4000-8000-000000000011',
  childWork: '10000000-0000-4000-8000-000000000012',
  actionLog: '10000000-0000-4000-8000-000000000013',
} as const

function delegationAuthority(overrides: Partial<DelegationAuthority> = {}): DelegationAuthority {
  return {
    mandateScopes: ['research'],
    allowedTools: ['search', 'task_result_create'],
    deniedTools: ['admin_delete'],
    dataScopes: ['case:1'],
    writeScopes: ['artifact:create'],
    budget: { inputTokens: 1_000, outputTokens: 500, toolCalls: 10, costMicros: 5_000 },
    ...overrides,
  }
}

function eligibility(
  employeeId: string,
  overrides: Partial<DelegationTeamEligibilitySnapshot> = {}
): DelegationTeamEligibilitySnapshot {
  return {
    source: 'authoritative_team_registry',
    tenantId: IDS.tenant,
    employeeId,
    agentStatus: 'active',
    membershipEnabled: true,
    canDelegateWork: true,
    canReceiveDelegatedWork: true,
    capacityAvailable: true,
    conflictFreeForReview: true,
    teamConfigId: 'team-config-7',
    teamConfigVersion: 7,
    teamConfigHash: 'sha256:team-config-7',
    effectiveAuthority: delegationAuthority(),
    ...overrides,
  }
}

function request(overrides: Partial<DelegateWorkRequest> = {}): DelegateWorkRequest {
  return {
    target_employee_id: IDS.responsible,
    work_kind: 'accountable_task',
    title: 'Research governing sources',
    objective: 'Produce a ref-backed analysis of the governing sources.',
    definition_of_done: ['Persist a cited result.', 'Return the result to the requester.'],
    expected_output_schema_json: { type: 'object', required: ['answer_ref'] },
    context_refs: [{ ref_type: 'task', ref_id: IDS.rootTask, version_ref: '7' }],
    evidence_refs: [],
    mandate_scopes: ['research'],
    allowed_tools: ['search'],
    denied_tools: [],
    data_scopes: ['case:1'],
    write_scopes: ['artifact:create'],
    budget_requested: {
      input_tokens: 900,
      output_tokens: 400,
      tool_calls: 8,
      cost_micros: 4_000,
    },
    deadline_at: '2099-08-15T12:00:00.000Z',
    ...overrides,
  }
}

function command(
  overrides: Partial<CoreEngineDelegateWorkCommand> = {}
): CoreEngineDelegateWorkCommand {
  return {
    tenantId: IDS.tenant,
    actorEmployeeId: IDS.requester,
    activeHatId: IDS.hat,
    sessionId: IDS.session,
    expectedSessionVersion: 4,
    runId: IDS.run,
    runLeaseOwner: 'worker-1',
    runLeaseGeneration: 3,
    stepId: IDS.step,
    toolCallId: 'delegate-call-1',
    subprocessId: null,
    request: request(),
    ...overrides,
  }
}

function snapshot(
  overrides: Partial<CoreEngineDelegationAuthoritySnapshot> = {}
): CoreEngineDelegationAuthoritySnapshot {
  return {
    tenantId: IDS.tenant,
    requesterEmployeeId: IDS.requester,
    activeHatId: IDS.hat,
    sessionId: IDS.session,
    sessionVersion: 4,
    runId: IDS.run,
    runLeaseOwner: 'worker-1',
    runLeaseGeneration: 3,
    runLeaseExpiresAt: '2099-08-15T13:00:00.000Z',
    runFinishedAt: null,
    stepId: IDS.step,
    toolCallId: 'delegate-call-1',
    subprocessId: null,
    agentLoopVersion: 'canonical',
    rootWorkRef: { type: 'task', id: IDS.rootTask },
    parentWorkRef: { type: 'task', id: IDS.parentTask },
    rootDelegationId: null,
    parentDelegationId: null,
    nextDelegationDepth: 1,
    ancestorResponsibleEmployeeIds: [IDS.requester],
    requesterEligibility: eligibility(IDS.requester),
    responsibleEligibility: eligibility(IDS.responsible, {
      effectiveAuthority: delegationAuthority({
        deniedTools: ['admin_delete', 'raw_provider_send'],
        budget: { inputTokens: 800, outputTokens: 450, toolCalls: 7, costMicros: 3_500 },
      }),
    }),
    reviewerEmployeeId: IDS.reviewer,
    reviewerEligibility: eligibility(IDS.reviewer),
    responseOwnerEmployeeId: IDS.requester,
    responseOwnerEligibility: eligibility(IDS.requester),
    backgroundChoreAllowed: false,
    maxDelegationDepth: 3,
    latestDeadlineAt: '2099-08-16T12:00:00.000Z',
    ...overrides,
  }
}

function idFactory() {
  const values = [IDS.delegation, IDS.childWork, IDS.actionLog]
  return () => values.shift() ?? '10000000-0000-4000-8000-000000000099'
}

function harness(
  options: {
    authoritativeSnapshot?: CoreEngineDelegationAuthoritySnapshot | null
    persisted?: PersistedCoreEngineDelegation | null
    serialize?: boolean
  } = {}
) {
  let persisted = options.persisted ?? null
  const persistDelegation = vi.fn(async ({ action }: { action: CoreEngineDelegateWorkAction }) => {
    persisted = { actionLogId: action.actionLogId, action }
  })
  const trx: CoreEngineDelegationTransaction = {
    findPersistedDelegation: vi.fn(async () => persisted),
    loadAuthoritativeSnapshot: vi.fn(async () =>
      options.authoritativeSnapshot === undefined ? snapshot() : options.authoritativeSnapshot
    ),
    persistDelegation,
  }
  let tail: Promise<unknown> = Promise.resolve()
  const transaction = vi.fn(
    async (operation: (value: CoreEngineDelegationTransaction) => Promise<unknown>) => {
      if (!options.serialize) return operation(trx)
      const result = tail.then(() => operation(trx))
      tail = result.then(
        () => undefined,
        () => undefined
      )
      return result
    }
  )
  const port: CoreEngineDelegationTransactionPort = {
    transaction: <T>(operation: (value: CoreEngineDelegationTransaction) => Promise<T>) =>
      transaction(operation) as Promise<T>,
  }
  return { persistDelegation, transaction, trx, port }
}

function authority(testHarness = harness()) {
  return new CoreEngineDelegationAuthority({
    creationReady: true,
    transactionPort: testHarness.port,
    now: () => new Date('2026-08-14T12:00:00.000Z'),
    idFactory: idFactory(),
  })
}

describe('CoreEngine accountable employee delegation authority', () => {
  it('keeps the composed authority disabled until every integration attestation is present', async () => {
    const testHarness = harness()
    const delegation = composeCoreEngineDelegationAuthority({
      resultDeliveryReady: true,
      reportingReady: true,
      delegationPersistenceReady: false,
      transactionPort: testHarness.port,
    })

    await expect(
      delegation.execute({ type: 'agent_coordination.work.delegate', command: command() })
    ).resolves.toMatchObject({ status: 'rejected', code: 'DELEGATION_FEATURE_DISABLED' })
    expect(testHarness.transaction).not.toHaveBeenCalled()
  })

  it('enables the authority only after result delivery, reporting, schema, and transaction readiness', async () => {
    const testHarness = harness()
    const delegation = composeCoreEngineDelegationAuthority({
      resultDeliveryReady: true,
      reportingReady: true,
      delegationPersistenceReady: true,
      transactionPort: testHarness.port,
      now: () => new Date('2026-08-14T12:00:00.000Z'),
      idFactory: idFactory(),
    })

    await expect(
      delegation.execute({ type: 'agent_coordination.work.delegate', command: command() })
    ).resolves.toMatchObject({ status: 'accepted', delegationId: IDS.delegation })
    expect(testHarness.transaction).toHaveBeenCalledTimes(1)
  })

  it('fails closed before a transaction while the productive integration gate is disabled', async () => {
    const testHarness = harness()
    const delegation = new CoreEngineDelegationAuthority({
      creationReady: false,
      transactionPort: testHarness.port,
    })

    await expect(
      delegation.execute({ type: 'agent_coordination.work.delegate', command: command() })
    ).resolves.toMatchObject({ status: 'rejected', code: 'DELEGATION_FEATURE_DISABLED' })
    expect(testHarness.transaction).not.toHaveBeenCalled()
    expect(testHarness.persistDelegation).not.toHaveBeenCalled()
  })

  it('rejects a subprocess principal before opening the feature gate or transaction', async () => {
    const testHarness = harness()
    const delegation = new CoreEngineDelegationAuthority({
      creationReady: false,
      transactionPort: testHarness.port,
    })

    await expect(
      delegation.execute({
        type: 'agent_coordination.work.delegate',
        command: command({ subprocessId: '10000000-0000-4000-8000-000000000099' }),
      })
    ).resolves.toMatchObject({ status: 'rejected', code: 'DELEGATION_PRINCIPAL_FORBIDDEN' })
    expect(testHarness.transaction).not.toHaveBeenCalled()
  })

  it('builds one server-routed canonical child task, action log, and immutable delegation action', async () => {
    const testHarness = harness()
    const result = await authority(testHarness).execute({
      type: 'agent_coordination.work.delegate',
      command: command(),
    })

    expect(result).toMatchObject({
      status: 'accepted',
      actionLogId: IDS.actionLog,
      delegationId: IDS.delegation,
      delegatedWorkRef: { type: 'task', id: IDS.childWork },
    })
    expect(testHarness.persistDelegation).toHaveBeenCalledTimes(1)
    const persisted = testHarness.persistDelegation.mock.calls[0]![0]
    expect(persisted.action).toMatchObject({
      type: 'work.delegate',
      workMutation: {
        canonicalOwner: 'task',
        operation: 'create_child_task',
        parentTaskId: IDS.parentTask,
        assignedEmployeeId: IDS.responsible,
        hatId: IDS.hat,
      },
      delegation: {
        identities: {
          requesterEmployeeId: IDS.requester,
          responsibleEmployeeId: IDS.responsible,
          reviewerEmployeeId: IDS.reviewer,
          responseOwnerEmployeeId: IDS.requester,
        },
        authority: {
          deniedTools: ['admin_delete', 'raw_provider_send'],
          budget: { inputTokens: 800, outputTokens: 400, toolCalls: 7, costMicros: 3_500 },
        },
      },
      policyEvidence: {
        authority: 'coreengine',
        decision: 'allow',
        team_registry_snapshots: expect.arrayContaining([
          expect.objectContaining({ role: 'responsible', employee_id: IDS.responsible }),
        ]),
      },
    })
    expect(coreEngineDelegationRecord(persisted.action)).toMatchObject({
      id: IDS.delegation,
      delegated_work_type: 'task',
      delegated_work_id: IDS.childWork,
      origin_session_id: IDS.session,
      origin_run_id: IDS.run,
      origin_step_id: IDS.step,
      origin_tool_call_id: 'delegate-call-1',
      action_log_id: IDS.actionLog,
      context_refs_json: [{ ref_type: 'task', ref_id: IDS.rootTask, version_ref: '7' }],
      evidence_refs_json: [],
    })
  })

  it('deduplicates concurrent exact calls to one work object and one action log', async () => {
    const testHarness = harness({ serialize: true })
    const delegation = authority(testHarness)
    const intent = { type: 'agent_coordination.work.delegate', command: command() } as const

    const results = await Promise.all([delegation.execute(intent), delegation.execute(intent)])

    expect(results.map((result) => result.status).sort()).toEqual(['accepted', 'duplicate'])
    expect(testHarness.persistDelegation).toHaveBeenCalledTimes(1)
    expect(
      new Set(results.map((result) => (result.status === 'rejected' ? null : result.actionLogId)))
        .size
    ).toBe(1)
    expect(
      new Set(results.map((result) => (result.status === 'rejected' ? null : result.delegationId)))
        .size
    ).toBe(1)
  })

  it('canonicalizes nested object keys and fails closed on an occupied mismatched replay', async () => {
    const commandA = command({
      request: request({
        expected_output_schema_json: {
          type: 'object',
          properties: { b: { type: 'string' }, a: { title: 'A', type: 'number' } },
        },
      }),
    })
    const commandB = command({
      request: request({
        expected_output_schema_json: {
          properties: { a: { type: 'number', title: 'A' }, b: { type: 'string' } },
          type: 'object',
        },
      }),
    })
    expect(coreEngineDelegationIdempotencyKey(commandA)).toBe(
      coreEngineDelegationIdempotencyKey(commandB)
    )

    const firstHarness = harness()
    const accepted = await authority(firstHarness).execute({
      type: 'agent_coordination.work.delegate',
      command: commandA,
    })
    expect(accepted.status).toBe('accepted')
    const original = firstHarness.persistDelegation.mock.calls[0]![0].action
    const occupied = { ...original, requestFingerprint: 'different' }
    const occupiedHarness = harness({
      persisted: { actionLogId: occupied.actionLogId, action: occupied },
    })
    await expect(
      authority(occupiedHarness).execute({
        type: 'agent_coordination.work.delegate',
        command: commandB,
      })
    ).resolves.toMatchObject({ status: 'rejected', code: 'DELEGATION_IDEMPOTENCY_MISMATCH' })
    expect(occupiedHarness.trx.loadAuthoritativeSnapshot).not.toHaveBeenCalled()
  })

  it.each([
    ['tenant', { tenantId: '10000000-0000-4000-8000-000000000099' }],
    ['employee', { requesterEmployeeId: IDS.responsible }],
    ['hat', { activeHatId: '10000000-0000-4000-8000-000000000099' }],
    ['session', { sessionId: '10000000-0000-4000-8000-000000000099' }],
    ['run', { runId: '10000000-0000-4000-8000-000000000099' }],
    ['lease owner', { runLeaseOwner: 'worker-2' }],
    ['lease generation', { runLeaseGeneration: 4 }],
    ['step', { stepId: '10000000-0000-4000-8000-000000000099' }],
    ['tool call', { toolCallId: 'other-call' }],
    ['finished run', { runFinishedAt: '2026-08-14T11:00:00.000Z' }],
    ['expired lease', { runLeaseExpiresAt: '2026-08-14T11:00:00.000Z' }],
  ])('rejects a mismatched %s fence before persistence', async (_label, overrides) => {
    const testHarness = harness({ authoritativeSnapshot: snapshot(overrides) })
    await expect(
      authority(testHarness).execute({
        type: 'agent_coordination.work.delegate',
        command: command(),
      })
    ).resolves.toMatchObject({ status: 'rejected', code: 'DELEGATION_RUNTIME_FENCE_MISMATCH' })
    expect(testHarness.persistDelegation).not.toHaveBeenCalled()
  })

  it('rejects cross-tenant or inactive target eligibility before persistence', async () => {
    for (const responsibleEligibility of [
      eligibility(IDS.responsible, { tenantId: '10000000-0000-4000-8000-000000000099' }),
      eligibility(IDS.responsible, { agentStatus: 'disabled' }),
      eligibility(IDS.responsible, { capacityAvailable: false }),
    ]) {
      const testHarness = harness({
        authoritativeSnapshot: snapshot({ responsibleEligibility }),
      })
      await expect(
        authority(testHarness).execute({
          type: 'agent_coordination.work.delegate',
          command: command(),
        })
      ).resolves.toMatchObject({ status: 'rejected', code: 'DELEGATION_POLICY_DENIED' })
      expect(testHarness.persistDelegation).not.toHaveBeenCalled()
    }
  })

  it('returns policy denial at capacity while keeping below-capacity admission', async () => {
    const admittedHarness = harness()
    await expect(
      authority(admittedHarness).execute({
        type: 'agent_coordination.work.delegate',
        command: command(),
      })
    ).resolves.toMatchObject({ status: 'accepted' })

    const atCapacityHarness = harness()
    atCapacityHarness.persistDelegation.mockRejectedValueOnce(
      new Error(COREENGINE_DELEGATION_CAPACITY_LIMIT_REACHED)
    )
    await expect(
      authority(atCapacityHarness).execute({
        type: 'agent_coordination.work.delegate',
        command: command(),
      })
    ).resolves.toMatchObject({
      status: 'rejected',
      code: 'DELEGATION_POLICY_DENIED',
      message: 'delegated-work capacity limit reached',
    })
  })

  it('accepts explicitly narrower authority and keeps the requested scopes', async () => {
    const testHarness = harness()
    const result = await authority(testHarness).execute({
      type: 'agent_coordination.work.delegate',
      command: command({
        request: request({
          mandate_scopes: [],
          allowed_tools: ['task_result_create'],
          data_scopes: [],
          write_scopes: [],
        }),
      }),
    })

    expect(result.status).toBe('accepted')
    expect(
      testHarness.persistDelegation.mock.calls[0]?.[0].action.delegation.authority
    ).toMatchObject({
      mandateScopes: [],
      allowedTools: ['task_result_create'],
      dataScopes: [],
      writeScopes: [],
    })
  })

  it('defaults omitted allowed_tools to the multi-tool policy intersection minus explicit denials', async () => {
    const testHarness = harness({
      authoritativeSnapshot: snapshot({
        requesterEligibility: eligibility(IDS.requester, {
          effectiveAuthority: delegationAuthority({
            allowedTools: ['search', 'task_lookup_one', 'task_result_create'],
          }),
        }),
        responsibleEligibility: eligibility(IDS.responsible, {
          effectiveAuthority: delegationAuthority({
            allowedTools: ['search', 'task_lookup_one', 'task_result_create'],
          }),
        }),
      }),
    })
    const { allowed_tools: _explicitTools, ...withoutAllowedTools } = request({
      denied_tools: ['search'],
    })
    const result = await authority(testHarness).execute({
      type: 'agent_coordination.work.delegate',
      command: command({ request: withoutAllowedTools }),
    })

    expect(result).toMatchObject({ status: 'accepted' })
    expect(
      testHarness.persistDelegation.mock.calls[0]?.[0].action.delegation.authority.allowedTools
    ).toEqual(['task_lookup_one', 'task_result_create'])
  })

  it('returns the exact server-derived permitted intersection only after eligibility gates', async () => {
    const serverSnapshot = snapshot({
      requesterEligibility: eligibility(IDS.requester, {
        effectiveAuthority: delegationAuthority({
          mandateScopes: ['finance', 'research'],
          allowedTools: ['web_search', 'task_result_create', 'search'],
          deniedTools: ['admin_delete'],
          dataScopes: ['case:1', 'case:2'],
          writeScopes: ['artifact:create', 'artifact:update'],
        }),
      }),
      responsibleEligibility: eligibility(IDS.responsible, {
        effectiveAuthority: delegationAuthority({
          mandateScopes: ['research'],
          allowedTools: ['task_result_create', 'admin_delete', 'search'],
          deniedTools: ['admin_delete', 'raw_provider_send'],
          dataScopes: ['case:1'],
          writeScopes: ['artifact:create'],
        }),
      }),
    })
    const testHarness = harness({ authoritativeSnapshot: serverSnapshot })
    const result = await authority(testHarness).execute({
      type: 'agent_coordination.work.delegate',
      command: command({
        request: request({
          mandate_scopes: ['finance', 'research'],
          allowed_tools: ['admin_delete'],
          data_scopes: ['case:1', 'case:2'],
          write_scopes: ['artifact:create', 'artifact:update'],
        }),
      }),
    })

    expect(result).toMatchObject({
      status: 'rejected',
      code: 'DELEGATION_POLICY_DENIED',
      permittedAuthorityIntersection: {
        mandate_scopes: ['research'],
        allowed_tools: ['search', 'task_result_create'],
        data_scopes: ['case:1'],
        write_scopes: ['artifact:create'],
      },
    })
    expect(testHarness.persistDelegation).not.toHaveBeenCalled()
  })

  it('does not reveal permitted authority before principal or team-eligibility checks pass', async () => {
    const principalFailure = await authority().execute({
      type: 'agent_coordination.work.delegate',
      command: command({ actorEmployeeId: IDS.responsible }),
    })
    expect(principalFailure.status).toBe('rejected')
    if (principalFailure.status === 'rejected') {
      expect(principalFailure).not.toHaveProperty('permittedAuthorityIntersection')
    }

    for (const failedEligibility of [
      eligibility(IDS.requester, { agentStatus: 'disabled' }),
      eligibility(IDS.responsible, { membershipEnabled: false }),
    ]) {
      const testHarness = harness({
        authoritativeSnapshot: snapshot({
          ...(failedEligibility.employeeId === IDS.requester
            ? { requesterEligibility: failedEligibility }
            : { responsibleEligibility: failedEligibility }),
        }),
      })
      const result = await authority(testHarness).execute({
        type: 'agent_coordination.work.delegate',
        command: command({
          request: request({
            mandate_scopes: ['not-authorized'],
            allowed_tools: ['not_authorized_tool'],
          }),
        }),
      })
      expect(result.status).toBe('rejected')
      if (result.status === 'rejected') {
        expect(result).not.toHaveProperty('permittedAuthorityIntersection')
      }
      expect(testHarness.persistDelegation).not.toHaveBeenCalled()
    }
  })

  it('rejects scope widening, delegation cycles, depth overflow, and parent deadline overflow', async () => {
    const cases: Array<{
      command?: CoreEngineDelegateWorkCommand
      snapshot: CoreEngineDelegationAuthoritySnapshot
      code: string
    }> = [
      {
        command: command({ request: request({ allowed_tools: ['admin_delete'] }) }),
        snapshot: snapshot(),
        code: 'DELEGATION_POLICY_DENIED',
      },
      {
        snapshot: snapshot({ ancestorResponsibleEmployeeIds: [IDS.requester, IDS.responsible] }),
        code: 'DELEGATION_LINEAGE_INVALID',
      },
      {
        snapshot: snapshot({ nextDelegationDepth: 4, maxDelegationDepth: 3 }),
        code: 'DELEGATION_LINEAGE_INVALID',
      },
      {
        command: command({
          request: request({ deadline_at: '2099-08-17T12:00:00.000Z' }),
        }),
        snapshot: snapshot(),
        code: 'DELEGATION_RUNTIME_FENCE_MISMATCH',
      },
    ]
    for (const item of cases) {
      const testHarness = harness({ authoritativeSnapshot: item.snapshot })
      await expect(
        authority(testHarness).execute({
          type: 'agent_coordination.work.delegate',
          command: item.command ?? command(),
        })
      ).resolves.toMatchObject({ status: 'rejected', code: item.code })
      expect(testHarness.persistDelegation).not.toHaveBeenCalled()
    }
  })

  it('keeps background chore creation policy-explicit and within the canonical ai_chore owner', async () => {
    const deniedHarness = harness()
    await expect(
      authority(deniedHarness).execute({
        type: 'agent_coordination.work.delegate',
        command: command({ request: request({ work_kind: 'background_chore' }) }),
      })
    ).resolves.toMatchObject({ status: 'rejected', code: 'DELEGATION_POLICY_DENIED' })

    const allowedHarness = harness({
      authoritativeSnapshot: snapshot({ backgroundChoreAllowed: true }),
    })
    await expect(
      authority(allowedHarness).execute({
        type: 'agent_coordination.work.delegate',
        command: command({ request: request({ work_kind: 'background_chore' }) }),
      })
    ).resolves.toMatchObject({
      status: 'accepted',
      delegatedWorkRef: { type: 'ai_chore', id: IDS.childWork },
    })
    expect(allowedHarness.persistDelegation.mock.calls[0]![0].action.workMutation).toMatchObject({
      canonicalOwner: 'ai_chore',
      operation: 'create_background_chore',
      originSessionId: IDS.session,
      originRunId: IDS.run,
    })
  })

  it('rejects duplicate set values and oversized/deep output schemas at the command boundary', async () => {
    const testHarness = harness()
    const duplicate = command({ request: request({ allowed_tools: ['search', 'search'] }) })
    await expect(
      authority(testHarness).execute({
        type: 'agent_coordination.work.delegate',
        command: duplicate,
      })
    ).resolves.toMatchObject({ status: 'rejected', code: 'DELEGATION_CONTRACT_INVALID' })

    const oversized = command({
      request: request({ expected_output_schema_json: { value: 'x'.repeat(70_000) } }),
    })
    await expect(
      authority(testHarness).execute({
        type: 'agent_coordination.work.delegate',
        command: oversized,
      })
    ).resolves.toMatchObject({ status: 'rejected', code: 'DELEGATION_CONTRACT_INVALID' })
    expect(testHarness.transaction).not.toHaveBeenCalled()
  })

  it('returns a typed contract rejection for cyclic, BigInt, and unknown-field requests', async () => {
    const cyclicSchema: Record<string, unknown> = {}
    cyclicSchema.self = cyclicSchema
    const malformedRequests: unknown[] = [
      request({ expected_output_schema_json: cyclicSchema }),
      request({ expected_output_schema_json: { count: 1n } }),
      { ...request(), model_selected_tenant_id: IDS.tenant },
    ]
    const testHarness = harness()

    for (const malformedRequest of malformedRequests) {
      await expect(
        authority(testHarness).execute({
          type: 'agent_coordination.work.delegate',
          command: command({ request: malformedRequest as DelegateWorkRequest }),
        })
      ).resolves.toMatchObject({
        status: 'rejected',
        code: 'DELEGATION_CONTRACT_INVALID',
        idempotencyKey: COREENGINE_DELEGATION_INVALID_CONTRACT_IDEMPOTENCY_KEY,
        correlationId: `${IDS.run}:${IDS.step}:delegate-call-1`,
      })
    }
    expect(testHarness.transaction).not.toHaveBeenCalled()
  })
})
