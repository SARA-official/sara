import { describe, expect, it } from 'vitest'

import type {
  DelegationAuthority,
  DelegationTeamEligibilitySnapshot,
  EmployeeDelegationEnvelope,
  PrepareEmployeeDelegationInput,
} from './contracts'
import { EmployeeDelegationError } from './contracts'
import {
  delegationIdempotencyFingerprint,
  planDelegationCancellation,
  prepareEmployeeDelegation,
} from './foundation'
import { assertDelegationAuthorityNarrowing, narrowDelegationBudget } from './policy'

const TENANT_ID = 'tenant-1'
const REQUESTER_ID = 'sherlock'
const RESPONSIBLE_ID = 'florence'
const REVIEWER_ID = 'reviewer'
const RESPONSE_OWNER_ID = REQUESTER_ID

function authority(overrides: Partial<DelegationAuthority> = {}): DelegationAuthority {
  return {
    mandateScopes: ['research'],
    allowedTools: ['search', 'task_result_create'],
    deniedTools: [],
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
    tenantId: TENANT_ID,
    employeeId,
    agentStatus: 'active',
    membershipEnabled: true,
    canDelegateWork: true,
    canReceiveDelegatedWork: true,
    capacityAvailable: true,
    conflictFreeForReview: true,
    teamConfigId: 'team-config-7',
    teamConfigVersion: 7,
    teamConfigHash: 'hash-7',
    effectiveAuthority: authority(),
    ...overrides,
  }
}

function envelope(overrides: Partial<EmployeeDelegationEnvelope> = {}): EmployeeDelegationEnvelope {
  return {
    schemaVersion: 'agent_work_delegation.v1',
    delegationId: 'delegation-1',
    tenantId: TENANT_ID,
    workKind: 'accountable_task',
    identities: {
      requesterEmployeeId: REQUESTER_ID,
      responsibleEmployeeId: RESPONSIBLE_ID,
      reviewerEmployeeId: REVIEWER_ID,
      responseOwnerEmployeeId: RESPONSE_OWNER_ID,
    },
    lineage: {
      rootWorkRef: { type: 'task', id: 'root-task' },
      parentWorkRef: { type: 'task', id: 'parent-task' },
      delegatedWorkRef: { type: 'task', id: 'child-task' },
      rootDelegationId: 'delegation-1',
      parentDelegationId: null,
      depth: 1,
      ancestorResponsibleEmployeeIds: [REQUESTER_ID],
    },
    objective: 'Research the governing sources.',
    definitionOfDone: ['Persist a cited result.'],
    expectedOutputSchema: { type: 'object' },
    contextRefs: [{ refType: 'task', refId: 'root-task', versionRef: '3' }],
    evidenceRefs: [],
    authority: authority(),
    requesterEligibility: eligibility(REQUESTER_ID),
    responsibleEligibility: eligibility(RESPONSIBLE_ID),
    reviewerEligibility: eligibility(REVIEWER_ID),
    responseOwnerEligibility: eligibility(RESPONSE_OWNER_ID),
    deadlineAt: '2026-08-15T10:00:00.000Z',
    idempotencyKey: 'delegate-root-1',
    correlationId: 'correlation-root-1',
    createdAt: '2026-08-14T10:00:00.000Z',
    ...overrides,
  }
}

function input(value = envelope()): PrepareEmployeeDelegationInput {
  return {
    context: {
      tenantId: TENANT_ID,
      actorEmployeeId: REQUESTER_ID,
      principalType: 'agent',
      subprocessId: null,
    },
    envelope: value,
    requesterAuthority: authority(),
    existingEnvelope: null,
  }
}

describe('P17 employee delegation foundation', () => {
  it('keeps explicit accountability identities and routes child results through response owner', () => {
    const result = prepareEmployeeDelegation(input())

    expect(result).toMatchObject({
      outcome: 'create',
      resultRoute: {
        responsibleEmployeeId: RESPONSIBLE_ID,
        requesterEmployeeId: REQUESTER_ID,
        reviewerEmployeeId: REVIEWER_ID,
        responseOwnerEmployeeId: RESPONSE_OWNER_ID,
        finalOutputEmployeeId: RESPONSE_OWNER_ID,
      },
    })
  })

  it('maps task versus chore explicitly without creating a second work-object vocabulary', () => {
    const chore = envelope({
      workKind: 'background_chore',
      lineage: { ...envelope().lineage, delegatedWorkRef: { type: 'ai_chore', id: 'chore-1' } },
    })
    expect(prepareEmployeeDelegation(input(chore)).outcome).toBe('create')

    expect(() =>
      prepareEmployeeDelegation(input(envelope({ workKind: 'background_chore' })))
    ).toThrowError(expect.objectContaining({ code: 'DELEGATION_CONTRACT_INVALID' }))
  })

  it('requires active authoritative same-tenant Team Registry snapshots', () => {
    const value = envelope({
      responsibleEligibility: eligibility(RESPONSIBLE_ID, {
        source: 'authoritative_team_registry',
        tenantId: 'other',
      }),
    })
    expect(() => prepareEmployeeDelegation(input(value))).toThrowError(
      expect.objectContaining({ code: 'DELEGATION_EMPLOYEE_INELIGIBLE' })
    )
  })

  it('applies mandate and capacity requirements by accountability role', () => {
    expect(() =>
      prepareEmployeeDelegation(
        input(
          envelope({
            responsibleEligibility: eligibility(RESPONSIBLE_ID, {
              canReceiveDelegatedWork: false,
            }),
          })
        )
      )
    ).toThrowError(expect.objectContaining({ code: 'DELEGATION_EMPLOYEE_INELIGIBLE' }))

    const value = envelope({
      reviewerEligibility: eligibility(REVIEWER_ID, { capacityAvailable: false }),
      responseOwnerEligibility: eligibility(RESPONSE_OWNER_ID, {
        canReceiveDelegatedWork: false,
        capacityAvailable: false,
      }),
    })
    expect(prepareEmployeeDelegation(input(value)).outcome).toBe('create')
  })

  it('rejects mandate, tool, data, write, and budget widening', () => {
    for (const widened of [
      authority({ mandateScopes: ['research', 'admin'] }),
      authority({ allowedTools: ['search', 'task_result_create', 'admin'] }),
      authority({ dataScopes: ['case:1', 'case:2'] }),
      authority({ writeScopes: ['artifact:create', 'task:delete'] }),
      authority({
        budget: { inputTokens: 1_001, outputTokens: 500, toolCalls: 10, costMicros: 5_000 },
      }),
    ]) {
      expect(() => prepareEmployeeDelegation(input(envelope({ authority: widened })))).toThrowError(
        EmployeeDelegationError
      )
    }
  })

  it('narrows requested budget to both requester and responsible ceilings', () => {
    expect(
      narrowDelegationBudget({
        requested: { inputTokens: 10, outputTokens: 10, toolCalls: 10, costMicros: 10 },
        requesterCeiling: { inputTokens: 8, outputTokens: 9, toolCalls: 10, costMicros: 7 },
        responsibleCeiling: { inputTokens: 9, outputTokens: 7, toolCalls: 6, costMicros: 10 },
      })
    ).toEqual({ inputTokens: 8, outputTokens: 7, toolCalls: 6, costMicros: 7 })
  })

  it('rejects cycles and defaults organizational delegation depth to three', () => {
    expect(() =>
      prepareEmployeeDelegation(
        input(
          envelope({
            lineage: {
              ...envelope().lineage,
              ancestorResponsibleEmployeeIds: [REQUESTER_ID, RESPONSIBLE_ID],
            },
          })
        )
      )
    ).toThrowError(expect.objectContaining({ code: 'DELEGATION_CYCLE_DETECTED' }))

    expect(() =>
      prepareEmployeeDelegation(input(envelope({ lineage: { ...envelope().lineage, depth: 4 } })))
    ).toThrowError(expect.objectContaining({ code: 'DELEGATION_DEPTH_EXCEEDED' }))
  })

  it('deduplicates only an exact idempotency and correlation retry', () => {
    const original = envelope()
    const exactRetry = envelope({ createdAt: '2026-08-14T10:00:01.000Z' })
    expect(
      prepareEmployeeDelegation({ ...input(exactRetry), existingEnvelope: original }).outcome
    ).toBe('deduplicated')
    expect(delegationIdempotencyFingerprint(exactRetry)).toBe(
      delegationIdempotencyFingerprint(original)
    )

    expect(() =>
      prepareEmployeeDelegation({
        ...input(envelope({ correlationId: 'different-correlation' })),
        existingEnvelope: original,
      })
    ).toThrowError(expect.objectContaining({ code: 'DELEGATION_CORRELATION_MISMATCH' }))

    expect(() =>
      prepareEmployeeDelegation({
        ...input(envelope({ objective: 'Different work.' })),
        existingEnvelope: original,
      })
    ).toThrowError(expect.objectContaining({ code: 'DELEGATION_IDEMPOTENCY_CONFLICT' }))
  })

  it('fingerprints nested object keys with locale-independent canonical order', () => {
    const first = envelope({
      expectedOutputSchema: {
        z: 1,
        ä: 2,
        a: { β: 3, b: 4 },
      },
    })
    const reordered = envelope({
      expectedOutputSchema: {
        a: { b: 4, β: 3 },
        ä: 2,
        z: 1,
      },
    })
    expect(delegationIdempotencyFingerprint(first)).toBe(
      delegationIdempotencyFingerprint(reordered)
    )
  })

  it('prohibits subprocess delegation and cancellation cascades into the requester run', () => {
    expect(() =>
      prepareEmployeeDelegation({
        ...input(),
        context: { ...input().context, subprocessId: 'subprocess-1' },
      })
    ).toThrowError(expect.objectContaining({ code: 'DELEGATION_SUBPROCESS_PROHIBITED' }))

    expect(planDelegationCancellation(envelope())).toMatchObject({
      cancelDelegatedWorkOnly: true,
      requesterRunTransition: 'none',
      cascadeToAncestorOrSiblingWork: false,
      returnPartialResultTo: [REQUESTER_ID, REVIEWER_ID],
    })
  })
})

/*
 * PPW-101-T02 — stored envelopes keep working across the rename: comparisons resolve
 * historical exposed names through the compatibility boundary (tools/legacy-tool-names.ts)
 * BEFORE the subset/deny intersection, so a legacy grant is neither widened nor silently
 * dropped, and a deny on either variant wins. (audit rows stay under their old names)
 */
// PPW-101-SED-EXEMPT begin (legacy vocabulary on purpose)
describe('PPW-101-T02 delegation narrowing across the task-result rename', () => {
  const base = {
    mandateScopes: ['research'],
    deniedTools: [] as string[],
    dataScopes: ['case:1'],
    writeScopes: ['artifact:create'],
    budget: { inputTokens: 10, outputTokens: 10, toolCalls: 10, costMicros: 10 },
  }
  const auth = (allowedTools: readonly string[], deniedTools: readonly string[] = []) => ({
    ...base,
    allowedTools: [...allowedTools],
    deniedTools: [...deniedTools],
  })

  it('accepts a stored legacy allowance under a renamed parent authority', () => {
    expect(() =>
      assertDelegationAuthorityNarrowing({
        delegated: auth(['workspace_artifact_create']),
        requester: auth(['task_result_create']),
        responsible: auth(['task_result_create']),
      })
    ).not.toThrow()
  })

  it('lets a renamed deny defeat a legacy allow', () => {
    expect(() =>
      assertDelegationAuthorityNarrowing({
        delegated: auth(['workspace_artifact_create'], ['task_result_create']),
        requester: auth(['task_result_create'], ['task_result_create']),
        responsible: auth(['task_result_create'], ['task_result_create']),
      })
    ).toThrowError(expect.objectContaining({ code: 'DELEGATION_SCOPE_WIDENING' }))
  })
})
// PPW-101-SED-EXEMPT end
