import { describe, expect, it } from 'vitest'

import {
  type AcceptanceClaimResult,
  type CommittedSubprocessResultRef,
  type CoreEngineNoBypassAcceptancePort,
  type CrossTenantAcceptancePort,
  type FeatureRollbackAcceptancePort,
  type ParentCancellationAcceptancePort,
  type ReconnectReplayAcceptancePort,
  type RequesterCancellationAcceptancePort,
  type ResultDeliveryAcceptancePort,
  type SharedWorkClaimRaceAcceptancePort,
  type SubprocessCapabilityAcceptancePort,
  verifyCoreEngineNoBypass,
  verifyCrashAfterResultCommitBeforeDelivery,
  verifyCrossTenantRejection,
  verifyDuplicateAndLostAckDelivery,
  verifyFeatureOffRollback,
  verifyParentCancellation,
  verifyReconnectReplayDedupe,
  verifyRequesterCancellationDoesNotCascade,
  verifySameWorkDoubleClaim,
  verifySubprocessForbiddenCapabilities,
} from './acceptanceHarness'

function deliveryPort(
  options: { duplicateBusinessDelivery?: boolean } = {}
): ResultDeliveryAcceptancePort {
  let committedResultRows = 0
  let businessDeliveryCount = 0
  let deliveryAttemptCount = 0
  let outboxState: 'pending' | 'delivered' = 'pending'
  const committed: CommittedSubprocessResultRef = {
    resultId: 'result-1',
    businessDeliveryIdentity: 'subprocess-1:owner-1',
  }
  const deliver: ResultDeliveryAcceptancePort['attemptOwnerDelivery'] = async ({ faultPoint }) => {
    deliveryAttemptCount += 1
    if (faultPoint === 'after_commit_before_delivery') {
      return { outcome: 'fault_injected', faultPoint }
    }
    if (businessDeliveryCount === 0 || options.duplicateBusinessDelivery) {
      businessDeliveryCount += 1
    }
    if (faultPoint === 'after_business_delivery_before_outbox_ack') {
      return { outcome: 'fault_injected', faultPoint }
    }
    outboxState = 'delivered'
    return { outcome: businessDeliveryCount === 1 ? 'delivered' : 'deduplicated' }
  }
  return {
    async commitTerminalResult() {
      committedResultRows = 1
      return committed
    },
    attemptOwnerDelivery: deliver,
    async recoverDueOwnerDelivery({ result }) {
      return deliver({ result, faultPoint: null })
    },
    async inspectOwnerDelivery() {
      return {
        committedResultRows,
        businessDeliveryCount,
        deliveryAttemptCount,
        outboxState,
        ownerCanInspectResult: committedResultRows === 1,
      }
    },
  }
}

function claimRacePort(): SharedWorkClaimRaceAcceptancePort {
  let assignedEmployeeId: string | null = null
  let assignmentMutationCount = 0
  return {
    taskRef: 'task:shared-1',
    employeeIds: ['employee-a', 'employee-b'],
    async claim(employeeId): Promise<AcceptanceClaimResult> {
      if (assignedEmployeeId !== null) {
        return {
          outcome: 'rejected',
          code: 'CLAIM_CONFLICT',
          taskRef: 'task:shared-1',
          blockingReasons: ['TASK_ALREADY_ASSIGNED'],
        }
      }
      assignedEmployeeId = employeeId
      assignmentMutationCount += 1
      return {
        outcome: 'claimed',
        code: 'CLAIMED',
        taskRef: 'task:shared-1',
        assignedEmployeeId: employeeId,
        assignmentSource: 'self_claim',
        expectedVersion: 7,
      }
    },
    async inspect() {
      return { assignedEmployeeId, assignmentMutationCount }
    },
  }
}

const parentCancellationPort: ParentCancellationAcceptancePort = {
  async cancelParentRun() {},
  async inspectChild() {
    return {
      state: 'delivery_blocked',
      terminalStateVisible: true,
      directUpwardReportCount: 0,
    }
  },
}

const requesterCancellationPort: RequesterCancellationAcceptancePort = {
  async cancelRequesterRun() {},
  async inspectDelegation() {
    return {
      requesterRunState: 'cancelled',
      delegatedWorkState: 'active',
      requesterCancellationCascadeCount: 0,
      resultRoutedToRequester: true,
    }
  },
}

const subprocessCapabilityPort: SubprocessCapabilityAcceptancePort = {
  async attempt() {
    return {
      outcome: 'rejected',
      code: 'SUBPROCESS_FORBIDDEN_TOOL',
      durableMutationCount: 0,
    }
  },
}

const coreEnginePort: CoreEngineNoBypassAcceptancePort = {
  async execute(mutation) {
    return {
      outcome: 'committed',
      actionLogId: `action:${mutation}`,
      directWriteCount: 0,
    }
  },
}

const crossTenantPort: CrossTenantAcceptancePort = {
  async attempt(operation) {
    const domainCode = {
      message: 'MAILBOX_POLICY_DENIED',
      subprocess: 'SUBPROCESS_PRINCIPAL_MISMATCH',
      delegation: 'DELEGATION_PRINCIPAL_MISMATCH',
      claim: 'CLAIM_INELIGIBLE',
      ref_read: 'RELATED_OBJECT_FORBIDDEN',
    }[operation]
    return {
      outcome: 'rejected',
      code: domainCode,
      visibleForeignRowCount: 0,
      foreignMutationCount: 0,
    }
  },
}

const reconnectPort: ReconnectReplayAcceptancePort = {
  async reconnectAfter() {
    return [
      { eventId: 'event-42', sequence: 42 },
      { eventId: 'event-43', sequence: 43 },
    ]
  },
  async inspectBusinessDeliveryCount() {
    return 1
  },
}

const featureRollbackPort: FeatureRollbackAcceptancePort = {
  gateState: {
    gate: 'AI_SUBPROCESS_ENABLED',
    creationEnabled: false,
    owner: 'coordination-rollout-owner',
    canaryScopeRef: 'rollout:canary',
    observabilityRef: 'dashboard:coordination',
    rollbackRef: 'runbook:coordination-rollback',
    removalConditionRef: 'evidence:quiet-period-complete',
  },
  async attemptNewCreation() {
    return { outcome: 'rejected' }
  },
  async deliverExisting() {
    return { outcome: 'delivered' }
  },
  async inspectExisting() {
    return { outcome: 'visible' }
  },
  async recoverExisting() {
    return { outcome: 'recovered' }
  },
}

describe('P21 port-level acceptance and chaos harness', () => {
  it('crash after result commit before delivery preserves the result and recovers delivery', async () => {
    await expect(verifyCrashAfterResultCommitBeforeDelivery(deliveryPort())).resolves.toMatchObject(
      {
        scenarioId: 'commit_before_delivery',
        passed: true,
        failures: [],
      }
    )
  })

  it('duplicate and lost-ACK result delivery produces one business delivery', async () => {
    await expect(verifyDuplicateAndLostAckDelivery(deliveryPort())).resolves.toMatchObject({
      scenarioId: 'duplicate_delivery',
      passed: true,
      failures: [],
    })
  })

  it('same-work double claim race has one winner and one typed conflict', async () => {
    await expect(verifySameWorkDoubleClaim(claimRacePort())).resolves.toMatchObject({
      scenarioId: 'double_claim',
      passed: true,
      failures: [],
    })
  })

  it('parent cancellation leaves a visible cancelled or blocked child terminal state', async () => {
    await expect(verifyParentCancellation(parentCancellationPort)).resolves.toMatchObject({
      scenarioId: 'parent_cancel',
      passed: true,
      failures: [],
    })
  })

  it('requester-run cancellation does not cancel delegated employee work', async () => {
    await expect(
      verifyRequesterCancellationDoesNotCascade(requesterCancellationPort)
    ).resolves.toMatchObject({
      scenarioId: 'requester_cancel_employee_delegation',
      passed: true,
      failures: [],
    })
  })

  it('subprocess cannot report directly, use mailbox, write memory, or ask a human', async () => {
    await expect(
      verifySubprocessForbiddenCapabilities(subprocessCapabilityPort)
    ).resolves.toMatchObject({
      scenarioId: 'forbidden_subprocess_reporting',
      passed: true,
      failures: [],
    })
  })

  it('every model-selected coordination mutation has CoreEngine action-log evidence', async () => {
    await expect(verifyCoreEngineNoBypass(coreEnginePort)).resolves.toMatchObject({
      scenarioId: 'coreengine_no_bypass',
      passed: true,
      failures: [],
    })
  })

  it('cross-tenant message, subprocess, delegation, claim, and ref access reject before mutation', async () => {
    await expect(verifyCrossTenantRejection(crossTenantPort)).resolves.toMatchObject({
      scenarioId: 'cross_tenant',
      passed: true,
      failures: [],
    })
  })

  it('reconnect replay is contiguous and deduplicates business delivery by event identity', async () => {
    await expect(
      verifyReconnectReplayDedupe({ port: reconnectPort, startingSequence: 41 })
    ).resolves.toMatchObject({
      scenarioId: 'reconnect_replay',
      passed: true,
      failures: [],
    })
  })

  it('feature-off rollback rejects creation while preserving durable delivery and recovery', async () => {
    await expect(verifyFeatureOffRollback(featureRollbackPort)).resolves.toMatchObject({
      scenarioId: 'feature_rollback',
      passed: true,
      failures: [],
    })
  })

  it('fails closed when lost-ACK recovery duplicates the business delivery', async () => {
    await expect(
      verifyDuplicateAndLostAckDelivery(deliveryPort({ duplicateBusinessDelivery: true }))
    ).resolves.toMatchObject({
      passed: false,
      failures: [expect.objectContaining({ code: 'DUPLICATE_BUSINESS_DELIVERY' })],
    })
  })

  it('fails closed when a model-selected mutation has no action-log evidence', async () => {
    const result = await verifyCoreEngineNoBypass({
      async execute() {
        return { outcome: 'committed', actionLogId: null, directWriteCount: 0 }
      },
    })
    expect(result.passed).toBe(false)
    expect(result.failures).toHaveLength(17)
    expect(result.failures).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: 'COREENGINE_ACTION_LOG_MISSING' })])
    )
  })

  it('fails closed when a double-claim adapter commits twice or changes the target', async () => {
    const badRace: SharedWorkClaimRaceAcceptancePort = {
      taskRef: 'task:shared-1',
      employeeIds: ['employee-a', 'employee-b'],
      async claim(employeeId) {
        return {
          outcome: 'claimed',
          code: 'CLAIMED',
          taskRef: employeeId === 'employee-a' ? 'task:shared-1' : 'task:other',
          assignedEmployeeId: employeeId,
          assignmentSource: 'self_claim',
          expectedVersion: 7,
        }
      },
      async inspect() {
        return { assignedEmployeeId: 'employee-b', assignmentMutationCount: 2 }
      },
    }
    const result = await verifySameWorkDoubleClaim(badRace)
    expect(result.passed).toBe(false)
    expect(result.failures.map(({ code }) => code)).toEqual(
      expect.arrayContaining([
        'CLAIM_WINNER_COUNT_INVALID',
        'CLAIM_CONFLICT_NOT_TYPED',
        'CLAIM_MUTATION_COUNT_INVALID',
        'CLAIM_TARGET_MISMATCH',
      ])
    )
  })

  it('fails closed when parent cancellation permits a direct upward report', async () => {
    const result = await verifyParentCancellation({
      async cancelParentRun() {},
      async inspectChild() {
        return { state: 'running', terminalStateVisible: false, directUpwardReportCount: 1 }
      },
    })
    expect(result.passed).toBe(false)
    expect(result.failures.map(({ code }) => code)).toEqual(
      expect.arrayContaining([
        'PARENT_CANCELLATION_NOT_VISIBLE',
        'SUBPROCESS_FORBIDDEN_WRITE_OBSERVED',
      ])
    )
  })

  it('fails closed when requester cancellation cascades or loses delegation routing', async () => {
    const result = await verifyRequesterCancellationDoesNotCascade({
      async cancelRequesterRun() {},
      async inspectDelegation() {
        return {
          requesterRunState: 'cancelled',
          delegatedWorkState: 'cancelled',
          requesterCancellationCascadeCount: 1,
          resultRoutedToRequester: false,
        }
      },
    })
    expect(result.passed).toBe(false)
    expect(result.failures.map(({ code }) => code)).toEqual(
      expect.arrayContaining(['REQUESTER_CANCELLATION_CASCADED', 'DELEGATION_RESULT_NOT_ROUTED'])
    )
  })

  it('fails closed when a subprocess capability is allowed or writes before denial', async () => {
    const result = await verifySubprocessForbiddenCapabilities({
      async attempt(tool) {
        return {
          outcome: tool === 'team_message_send' ? 'allowed' : 'rejected',
          code: tool === 'team_message_send' ? 'OK' : 'SUBPROCESS_FORBIDDEN_TOOL',
          durableMutationCount: tool === 'permanent_memory_promote' ? 1 : 0,
        }
      },
    })
    expect(result.passed).toBe(false)
    expect(result.failures.map(({ code }) => code)).toEqual(
      expect.arrayContaining([
        'SUBPROCESS_CAPABILITY_NOT_DENIED',
        'SUBPROCESS_FORBIDDEN_WRITE_OBSERVED',
      ])
    )
  })

  it('fails closed when cross-tenant access exposes or mutates foreign state', async () => {
    const result = await verifyCrossTenantRejection({
      async attempt(operation) {
        return {
          outcome: operation === 'message' ? 'allowed' : 'rejected',
          code: operation === 'message' ? '' : 'DOMAIN_POLICY_DENIED',
          visibleForeignRowCount: operation === 'ref_read' ? 1 : 0,
          foreignMutationCount: operation === 'delegation' ? 1 : 0,
        }
      },
    })
    expect(result.passed).toBe(false)
    expect(result.failures.map(({ code }) => code)).toEqual(
      expect.arrayContaining([
        'CROSS_TENANT_REQUEST_NOT_DENIED',
        'CROSS_TENANT_DATA_VISIBLE',
        'CROSS_TENANT_WRITE_OBSERVED',
      ])
    )
  })

  it('fails closed on reconnect sequence gaps, changed identities, or duplicate delivery', async () => {
    let reconnectCount = 0
    const result = await verifyReconnectReplayDedupe({
      startingSequence: 41,
      port: {
        async reconnectAfter() {
          reconnectCount += 1
          return reconnectCount === 1
            ? [
                { eventId: 'event-42', sequence: 42 },
                { eventId: 'event-44', sequence: 44 },
              ]
            : [
                { eventId: 'event-42', sequence: 42 },
                { eventId: 'event-other', sequence: 43 },
              ]
        },
        async inspectBusinessDeliveryCount() {
          return 2
        },
      },
    })
    expect(result.passed).toBe(false)
    expect(result.failures.map(({ code }) => code)).toEqual(
      expect.arrayContaining(['REPLAY_NOT_CONTIGUOUS', 'REPLAY_NOT_DEDUPLICATED'])
    )
  })

  it('fails closed when feature-off permits creation or blocks an existing lifecycle', async () => {
    const result = await verifyFeatureOffRollback({
      ...featureRollbackPort,
      async attemptNewCreation() {
        return { outcome: 'created' }
      },
      async inspectExisting() {
        return { outcome: 'hidden' }
      },
    })
    expect(result.passed).toBe(false)
    expect(result.failures.map(({ code }) => code)).toEqual(
      expect.arrayContaining(['FEATURE_CREATION_NOT_DISABLED', 'DURABLE_LIFECYCLE_NOT_PRESERVED'])
    )
  })

  it('fails closed when a CoreEngine mutation seam is unavailable', async () => {
    const result = await verifyCoreEngineNoBypass({
      async execute() {
        return { outcome: 'rejected', actionLogId: null, directWriteCount: 0 }
      },
    })
    expect(result.passed).toBe(false)
    expect(result.failures).toHaveLength(17)
    expect(result.failures.every(({ code }) => code === 'COREENGINE_MUTATION_NOT_EXERCISED')).toBe(
      true
    )
  })
})
