import { describe, expect, it } from 'vitest'

import type {
  ActiveTeamMembershipInput,
  SharedWorkActorContext,
  SharedWorkClaimSelection,
  SharedWorkEligibilityInput,
  SharedWorkTaskSnapshot,
} from './contracts'
import { discoverSharedWorkCandidate, explainSharedWorkEligibility } from './eligibility'
import {
  evaluateSharedWorkClaim,
  evaluateSharedWorkRelease,
  planSharedWorkRecovery,
} from './intents'
import { runTwoClaimerRace } from './raceHarness'

const UPDATED_AT = '2026-08-14T10:00:00.000Z'

function context(employeeId = 'sherlock'): SharedWorkActorContext {
  return { tenantId: 'tenant-1', employeeId, principalType: 'agent', subprocessId: null }
}

function membership(employeeId = 'sherlock'): ActiveTeamMembershipInput {
  return {
    source: 'authoritative_team_registry',
    tenantId: 'tenant-1',
    employeeId,
    agentStatus: 'active',
    membershipEnabled: true,
    teamConfigId: 'team-7',
    teamConfigVersion: 7,
    teamConfigHash: 'hash-7',
    capacity: { available: true, activeWorkCount: 1, maximumActiveWork: 3 },
    mandate: {
      routingKeys: ['research'],
      canDiscoverTeamWork: true,
      canClaimTeamWork: true,
      canReleaseTeamWork: true,
    },
  }
}

function task(overrides: Partial<SharedWorkTaskSnapshot> = {}): SharedWorkTaskSnapshot {
  return {
    tenantId: 'tenant-1',
    taskRef: 'task:shared-1',
    assignmentMode: 'team_queue',
    assignedEmployeeId: null,
    assignmentSource: 'explicit',
    state: 'active',
    blocked: false,
    routingKeys: ['research'],
    priority: 80,
    dueAt: null,
    updatedAt: UPDATED_AT,
    version: 4,
    reviewerEmployeeId: null,
    ...overrides,
  }
}

function eligibility(employeeId = 'sherlock'): SharedWorkEligibilityInput {
  return {
    context: context(employeeId),
    membership: membership(employeeId),
    task: task(),
    operation: 'discover',
    expectedTeamConfigVersion: 7,
    expectedTaskUpdatedAt: UPDATED_AT,
    expectedTaskVersion: 4,
  }
}

function selection(): SharedWorkClaimSelection {
  return {
    intent: 'agent_coordination.work.claim',
    action: 'work.claim',
    taskRef: 'task:shared-1',
    expectedUpdatedAt: UPDATED_AT,
    expectedVersion: 4,
    expectedTeamConfigVersion: 7,
  }
}

describe('P19 shared-work discovery foundation', () => {
  it('returns a deterministic read-only candidate with exact active membership, capacity, mandate, and OCC inputs', () => {
    expect(discoverSharedWorkCandidate(eligibility())).toEqual({
      taskRef: 'task:shared-1',
      eligible: true,
      eligibilityReasons: [
        'CAPACITY_AVAILABLE',
        'MANDATE_MATCH',
        'REVIEW_SEPARATION_CLEAR',
        'TEAM_MEMBER',
      ],
      blockingReasons: [],
      evaluatedTeamConfigVersion: 7,
      evaluatedTaskVersion: 4,
      routingKeys: ['research'],
      priority: 80,
      dueAt: null,
      expectedUpdatedAt: UPDATED_AT,
      expectedVersion: 4,
    })
  })

  it('keeps eligible candidates visible at the reported discovery capacity ceiling', () => {
    const candidate = discoverSharedWorkCandidate({
      ...eligibility(),
      membership: {
        ...membership(),
        capacity: { available: false, activeWorkCount: 4, maximumActiveWork: 4 },
      },
    })

    expect(candidate).toMatchObject({
      taskRef: 'task:shared-1',
      eligible: true,
      blockingReasons: [],
      evaluatedTaskVersion: 4,
    })
    expect(candidate?.eligibilityReasons).not.toContain('CAPACITY_AVAILABLE')
  })

  it('discovers only an explicitly assigned Task bound to the exact responsible delegation', () => {
    const delegated = task({
      assignmentMode: 'explicit',
      assignedEmployeeId: 'sherlock',
      assignedUserProfileId: null,
      delegationId: 'delegation-1',
      delegationResponsibleEmployeeId: 'sherlock',
    })
    expect(
      discoverSharedWorkCandidate({
        ...eligibility(),
        task: delegated,
      })
    ).toMatchObject({
      taskRef: 'task:shared-1',
      delegationId: 'delegation-1',
      eligible: true,
    })
    expect(
      discoverSharedWorkCandidate({
        ...eligibility(),
        task: { ...delegated, delegationResponsibleEmployeeId: 'someone-else' },
      })
    ).toBeNull()
  })

  it('treats an unset shared-work ceiling as unbounded while retaining the observed count', () => {
    const candidate = discoverSharedWorkCandidate({
      ...eligibility(),
      membership: {
        ...membership(),
        capacity: { available: true, activeWorkCount: 5, maximumActiveWork: null },
      },
    })

    expect(candidate).toMatchObject({ eligible: true, blockingReasons: [] })
    expect(candidate?.eligibilityReasons).toContain('CAPACITY_AVAILABLE')
  })

  it('explains ineligible work without semantically selecting an owner', () => {
    const result = explainSharedWorkEligibility({
      ...eligibility(),
      membership: {
        ...membership(),
        capacity: { available: false, activeWorkCount: 3, maximumActiveWork: 3 },
        mandate: { ...membership().mandate, routingKeys: ['finance'] },
      },
      task: task({ blocked: true }),
    })
    expect(result).toMatchObject({
      eligible: false,
      blockingReasons: ['MANDATE_MISMATCH', 'TASK_BLOCKED'],
    })
  })

  it('denies subprocess discovery and claim before mutation', () => {
    const input = eligibility()
    const subprocessInput = {
      ...input,
      context: { ...input.context, subprocessId: 'subprocess-1' },
    }
    expect(discoverSharedWorkCandidate(subprocessInput)).toBeNull()
    expect(
      evaluateSharedWorkClaim({ selection: selection(), eligibility: subprocessInput })
    ).toMatchObject({ code: 'CLAIM_FORBIDDEN', blockingReasons: ['SUBPROCESS_PROHIBITED'] })
  })
})

describe('P19 atomic claim and release foundation', () => {
  it('produces exact model-selected CoreEngine intent/action contracts', () => {
    expect(evaluateSharedWorkClaim({ selection: selection(), eligibility: eligibility() })).toEqual(
      {
        outcome: 'claimed',
        code: 'CLAIMED',
        taskRef: 'task:shared-1',
        assignedEmployeeId: 'sherlock',
        assignmentSource: 'self_claim',
        expectedVersion: 4,
      }
    )
  })

  it('accepts only the exact current delegation assigned to its responsible employee', () => {
    const delegated = task({
      assignmentMode: 'explicit',
      assignedEmployeeId: 'sherlock',
      assignedUserProfileId: null,
      delegationId: 'delegation-1',
      delegationResponsibleEmployeeId: 'sherlock',
    })
    const selectionWithDelegation = {
      ...selection(),
      candidateDelegationId: 'delegation-1',
    }
    expect(
      evaluateSharedWorkClaim({
        selection: selectionWithDelegation,
        eligibility: { ...eligibility(), task: delegated },
      })
    ).toEqual({
      outcome: 'delegation_accepted',
      code: 'CLAIMED',
      taskRef: 'task:shared-1',
      assignedEmployeeId: 'sherlock',
      delegationId: 'delegation-1',
      expectedVersion: 4,
    })
    expect(
      evaluateSharedWorkClaim({
        selection: selectionWithDelegation,
        eligibility: {
          ...eligibility(),
          task: { ...delegated, delegationResponsibleEmployeeId: 'someone-else' },
        },
      })
    ).toMatchObject({
      outcome: 'rejected',
      code: 'CLAIM_INELIGIBLE',
      blockingReasons: ['DELEGATION_NOT_OWNED'],
    })
    expect(
      evaluateSharedWorkClaim({
        selection: { ...selectionWithDelegation, candidateDelegationId: 'delegation-foreign' },
        eligibility: { ...eligibility(), task: delegated },
      })
    ).toMatchObject({ outcome: 'rejected', blockingReasons: ['DELEGATION_NOT_OWNED'] })
  })

  it('protects explicit and delegated assignments from default release', () => {
    for (const assignmentSource of ['explicit', 'delegated'] as const) {
      expect(
        evaluateSharedWorkRelease({
          context: context(),
          task: task({ assignedEmployeeId: 'sherlock', assignmentSource }),
          membershipCanRelease: true,
          selection: {
            intent: 'agent_coordination.work.release',
            action: 'work.release',
            taskRef: 'task:shared-1',
            expectedUpdatedAt: UPDATED_AT,
            expectedVersion: 4,
            expectedTeamConfigVersion: 7,
            reasonRef: 'reason:scope-change',
            preservedPartialRefs: ['artifact:partial'],
          },
        })
      ).toMatchObject({ code: 'RELEASE_FORBIDDEN', blockingReasons: ['ASSIGNMENT_PROTECTED'] })
    }
  })

  it('fails release closed across tenants before assignment mutation', () => {
    expect(
      evaluateSharedWorkRelease({
        context: context(),
        task: task({ tenantId: 'tenant-foreign', assignedEmployeeId: 'sherlock' }),
        membershipCanRelease: true,
        selection: {
          intent: 'agent_coordination.work.release',
          action: 'work.release',
          taskRef: 'task:shared-1',
          expectedUpdatedAt: UPDATED_AT,
          expectedVersion: 4,
          expectedTeamConfigVersion: 7,
          reasonRef: 'reason:scope-change',
          preservedPartialRefs: [],
        },
      })
    ).toMatchObject({ code: 'RELEASE_FORBIDDEN', blockingReasons: ['TENANT_MISMATCH'] })
  })

  it('distinguishes subprocess denial from a non-agent release authority denial', () => {
    expect(
      evaluateSharedWorkRelease({
        context: { ...context(), principalType: 'system' },
        task: task({ assignedEmployeeId: 'sherlock', assignmentSource: 'self_claim' }),
        membershipCanRelease: true,
        selection: {
          intent: 'agent_coordination.work.release',
          action: 'work.release',
          taskRef: 'task:shared-1',
          expectedUpdatedAt: UPDATED_AT,
          expectedVersion: 4,
          expectedTeamConfigVersion: 7,
          reasonRef: 'reason:system-not-model-release',
          preservedPartialRefs: [],
        },
      })
    ).toMatchObject({
      code: 'RELEASE_FORBIDDEN',
      blockingReasons: ['RELEASE_NOT_AUTHORIZED'],
    })
  })

  it('runs a two-claimer race with exactly one winner and one typed conflict', async () => {
    let assignedEmployeeId: string | null = null
    const claim = async (employeeId: string) => {
      if (assignedEmployeeId !== null) {
        return {
          outcome: 'rejected' as const,
          code: 'CLAIM_CONFLICT' as const,
          taskRef: 'task:shared-1' as const,
          blockingReasons: ['TASK_ALREADY_ASSIGNED' as const],
        }
      }
      assignedEmployeeId = employeeId
      return {
        outcome: 'claimed' as const,
        code: 'CLAIMED' as const,
        taskRef: 'task:shared-1' as const,
        assignedEmployeeId: employeeId,
        assignmentSource: 'self_claim' as const,
        expectedVersion: 4,
      }
    }

    const results = await runTwoClaimerRace(claim, ['sherlock', 'florence'])
    expect(results.map(({ code }) => code).sort()).toEqual(['CLAIMED', 'CLAIM_CONFLICT'])
    expect(results.filter(({ outcome }) => outcome === 'claimed')).toHaveLength(1)
  })

  it('limits recovery to release or escalation and preserves partial refs', () => {
    expect(
      planSharedWorkRecovery({
        taskRef: 'task:shared-1',
        safeToRelease: false,
        reasonRef: 'recovery:disabled-owner',
        preservedPartialRefs: ['artifact:partial'],
      })
    ).toEqual({
      disposition: 'escalate',
      taskRef: 'task:shared-1',
      reasonRef: 'recovery:disabled-owner',
      preservedPartialRefs: ['artifact:partial'],
    })
  })

  it('binds the selection to the exact locked task ref', () => {
    expect(
      evaluateSharedWorkClaim({
        selection: { ...selection(), taskRef: 'task:different' },
        eligibility: eligibility(),
      })
    ).toMatchObject({ code: 'CLAIM_CONFLICT', blockingReasons: ['TASK_REF_MISMATCH'] })
  })
})
