import { describe, expect, it } from 'vitest'

import { evaluateGateCircuitBreaker } from './circuitBreaker'
import {
  blockerFingerprint,
  evaluateCompletionPreconditions,
  evaluateResponseOwnerGate,
  sortWorkGateBlockers,
} from './completion'
import type {
  CompletionPreconditionInput,
  IdleGateInput,
  RequiredOutputSlotInput,
  ReviewSnapshot,
} from './contracts'
import { evaluateIdle } from './idle'
import { planReviewAccept, planReviewReject, planReviewRequest, planReviewRevision } from './review'

function completion(
  overrides: Partial<CompletionPreconditionInput> = {}
): CompletionPreconditionInput {
  return {
    workRef: 'task:root',
    requestedTransition: 'done',
    modelDeclaredDone: false,
    endTurnRequested: false,
    children: [],
    businessDependencies: [],
    humanInputs: [],
    finalResultRef: 'result:root',
    definitionOfDone: [
      { ref: 'requirement:cited', required: true, persistedEvidenceRefs: ['evidence:1'] },
    ],
    requiredOutputSlots: [],
    closeReadinessPassed: true,
    reviewerSeparationRequired: false,
    requesterEmployeeId: 'sherlock',
    responsibleEmployeeId: 'sherlock',
    reviewerEmployeeId: null,
    unresolvedFailureRefs: [],
    occAnchorsCurrent: true,
    ...overrides,
  }
}

function review(overrides: Partial<ReviewSnapshot> = {}): ReviewSnapshot {
  return {
    reviewRef: 'review:1',
    workRef: 'task:child',
    responsibleEmployeeId: 'florence',
    reviewerEmployeeId: 'sherlock',
    responseOwnerEmployeeId: 'sherlock',
    state: 'requested',
    version: 2,
    resultRefs: ['result:child'],
    evidenceRefs: ['evidence:child'],
    dodAssessments: [
      {
        criterionRef: 'delegation_dod:child:0',
        outcome: 'satisfied',
        evidenceRefs: ['result:child'],
      },
    ],
    childResultBindings: [],
    deficiencyRefs: [],
    ...overrides,
  }
}

function idle(overrides: Partial<IdleGateInput> = {}): IdleGateInput {
  return {
    employeeId: 'sherlock',
    assignedWork: [],
    waits: [],
    inboxItems: [],
    requiredResults: [],
    delegatedReviews: [],
    completionBlockers: [],
    claimedWork: [],
    failures: [],
    circuitBreakerForcedVisibleYield: false,
    ...overrides,
  }
}

describe('P18 completion gate foundation', () => {
  it('does not treat model done prose or end_turn as completion evidence', () => {
    const result = evaluateCompletionPreconditions(
      completion({
        modelDeclaredDone: true,
        endTurnRequested: true,
        finalResultRef: null,
        definitionOfDone: [{ ref: 'requirement:cited', required: true, persistedEvidenceRefs: [] }],
      })
    )
    expect(result).toMatchObject({
      outcome: 'blocked',
      code: 'COMPLETION_BLOCKED',
      blockers: [
        { code: 'DEFINITION_OF_DONE_UNPROVEN', ref: 'requirement:cited' },
        { code: 'FINAL_RESULT_MISSING', ref: 'task:root' },
      ],
    })
  })

  it('requires terminal, delivered, and durably incorporated child inputs', () => {
    const result = evaluateCompletionPreconditions(
      completion({
        children: [
          {
            kind: 'subprocess',
            ref: 'subprocess:open',
            required: true,
            terminal: false,
            resultRequired: true,
            resultRef: null,
            resultDelivered: false,
            incorporationEvidenceRefs: [],
          },
          {
            kind: 'delegation',
            ref: 'delegation:done',
            required: true,
            terminal: true,
            resultRequired: true,
            resultRef: 'result:child',
            resultDelivered: true,
            incorporationEvidenceRefs: [],
          },
        ],
      })
    )
    expect(result.outcome).toBe('blocked')
    expect(result.blockers).toEqual([
      { code: 'DELEGATION_RESULT_NOT_INCORPORATED', ref: 'result:child' },
      { code: 'REQUIRED_SUBPROCESS_OPEN', ref: 'subprocess:open' },
    ])
  })

  it('returns exact deterministic blocker codes and fingerprints independent of input order', () => {
    const blockers = [
      { code: 'FINAL_RESULT_MISSING', ref: 'task:1' },
      { code: 'OCC_ANCHOR_STALE', ref: 'task:1' },
    ] as const
    expect(blockerFingerprint(blockers)).toBe(blockerFingerprint([...blockers].reverse()))

    const result = evaluateCompletionPreconditions(
      completion({
        finalResultRef: null,
        occAnchorsCurrent: false,
        unresolvedFailureRefs: [
          { ref: 'step:1', kind: 'side_effect_unknown' },
          { ref: 'step:2', kind: 'permanent_failure' },
        ],
      })
    )
    expect(result.blockers.map(({ code }) => code)).toEqual([
      'FINAL_RESULT_MISSING',
      'OCC_ANCHOR_STALE',
      'PERMANENT_FAILURE_UNRESOLVED',
      'SIDE_EFFECT_UNKNOWN',
    ])
  })

  it('uses locale-independent code-unit ordering for durable blocker lists and fingerprints', () => {
    const blockers = [
      { code: 'FINAL_RESULT_MISSING', ref: 'task:\u00e4' },
      { code: 'FINAL_RESULT_MISSING', ref: 'task:z' },
    ] as const
    expect(sortWorkGateBlockers(blockers)).toEqual([
      { code: 'FINAL_RESULT_MISSING', ref: 'task:z' },
      { code: 'FINAL_RESULT_MISSING', ref: 'task:\u00e4' },
    ])
    expect(blockerFingerprint(blockers)).toBe(blockerFingerprint([blockers[1], blockers[0]]))
  })

  it('allows completion only after all persisted preconditions pass', () => {
    expect(evaluateCompletionPreconditions(completion())).toEqual({
      outcome: 'allowed',
      requestedTransition: 'done',
      blockerFingerprint: null,
      blockers: [],
      recommendedTools: [],
    })
  })

  it('permits requester review of another responsible employee but blocks responsible self-review', () => {
    expect(
      evaluateCompletionPreconditions(
        completion({
          reviewerSeparationRequired: true,
          requesterEmployeeId: 'sherlock',
          responsibleEmployeeId: 'florence',
          reviewerEmployeeId: 'sherlock',
        })
      ).outcome
    ).toBe('allowed')
    expect(
      evaluateCompletionPreconditions(
        completion({
          reviewerSeparationRequired: true,
          requesterEmployeeId: 'sherlock',
          responsibleEmployeeId: 'florence',
          reviewerEmployeeId: 'florence',
        })
      )
    ).toMatchObject({
      outcome: 'blocked',
      blockers: [{ code: 'REVIEWER_SEPARATION_REQUIRED', ref: 'task:root' }],
    })
  })

  it('allows final output only from the persisted response owner, never a peer or subprocess', () => {
    expect(
      evaluateResponseOwnerGate({
        workRef: 'task:root',
        actorEmployeeId: 'florence',
        responseOwnerEmployeeId: 'sherlock',
        subprocessId: null,
      })
    ).toMatchObject({ outcome: 'blocked', code: 'FINAL_OUTPUT_RESPONSE_OWNER_REQUIRED' })
    expect(
      evaluateResponseOwnerGate({
        workRef: 'task:root',
        actorEmployeeId: 'sherlock',
        responseOwnerEmployeeId: 'sherlock',
        subprocessId: 'subprocess:1',
      })
    ).toMatchObject({ outcome: 'blocked', code: 'FINAL_OUTPUT_SUBPROCESS_PROHIBITED' })
    expect(
      evaluateResponseOwnerGate({
        workRef: 'task:root',
        actorEmployeeId: 'sherlock',
        responseOwnerEmployeeId: 'sherlock',
        subprocessId: null,
      })
    ).toEqual({ outcome: 'allowed' })
  })

  it('blocks completion on required artifact outputs that are pending or failed', () => {
    // PPW-301 finalization barrier matrix: the gate reads the DB output state (K1 vocabulary).
    const blocked = evaluateCompletionPreconditions(
      completion({
        requiredOutputSlots: [
          { slot_ref: 'artifact_output:slot-ready', state: 'ready' },
          { slot_ref: 'artifact_output:slot-pending', state: 'pending' },
        ],
      })
    )
    expect(blocked).toMatchObject({
      outcome: 'blocked',
      code: 'COMPLETION_BLOCKED',
      blockers: [{ code: 'REQUIRED_OUTPUT_NOT_READY', ref: 'artifact_output:slot-pending' }],
      recommendedTools: ['artifact_create'],
    })

    const failed = evaluateCompletionPreconditions(
      completion({
        requiredOutputSlots: [{ slot_ref: 'artifact_output:slot-failed', state: 'failed' }],
      })
    )
    expect(failed.outcome).toBe('blocked')
    expect(failed.blockers).toEqual([
      { code: 'REQUIRED_OUTPUT_NOT_READY', ref: 'artifact_output:slot-failed' },
    ])
  })

  it('passes completion when every required output is ready or retired', () => {
    // `retired` is a sealed-then-rebound slot leaving the revision: it never counts as open.
    const passingSlotLists: readonly (readonly RequiredOutputSlotInput[])[] = [
      [{ slot_ref: 'artifact_output:slot-pdf', state: 'ready' }],
      [{ slot_ref: 'artifact_output:slot-pdf', state: 'retired' }],
      [
        { slot_ref: 'artifact_output:slot-pdf', state: 'ready' },
        { slot_ref: 'artifact_output:slot-png', state: 'retired' },
      ],
      [],
    ]
    for (const slots of passingSlotLists) {
      expect(
        evaluateCompletionPreconditions(completion({ requiredOutputSlots: slots }))
      ).toMatchObject({ outcome: 'allowed', blockers: [] })
    }
  })

  it('blocks both failing required outputs deterministically and recommends repair once', () => {
    const result = evaluateCompletionPreconditions(
      completion({
        requiredOutputSlots: [
          { slot_ref: 'artifact_output:slot-b', state: 'failed' },
          { slot_ref: 'artifact_output:slot-a', state: 'pending' },
          { slot_ref: 'artifact_output:slot-c', state: 'ready' },
        ],
      })
    )
    expect(result.blockers).toEqual([
      { code: 'REQUIRED_OUTPUT_NOT_READY', ref: 'artifact_output:slot-a' },
      { code: 'REQUIRED_OUTPUT_NOT_READY', ref: 'artifact_output:slot-b' },
    ])
    expect(result.recommendedTools).toEqual(['artifact_create'])
  })
})

describe('P18 review foundation', () => {
  it('preserves result/evidence refs and routes review to the assigned reviewer', () => {
    const plan = planReviewRequest({
      reviewRef: 'review:1',
      workRef: 'task:child',
      actorEmployeeId: 'florence',
      responsibleEmployeeId: 'florence',
      reviewerEmployeeId: 'sherlock',
      responseOwnerEmployeeId: 'sherlock',
      resultRefs: ['result:child'],
      evidenceRefs: ['evidence:child'],
      dodAssessments: [
        {
          criterionRef: 'delegation_dod:child:0',
          outcome: 'satisfied',
          evidenceRefs: ['result:child'],
        },
      ],
      childResultBindings: [],
      expectedWorkVersion: 4,
      selfApprovalPolicy: 'forbid',
      workRisk: 'standard',
    })
    expect(plan).toMatchObject({
      action: 'review.request',
      wakeEmployeeId: 'sherlock',
      expectedWorkVersion: 4,
      snapshot: {
        resultRefs: ['result:child'],
        evidenceRefs: ['evidence:child'],
        dodAssessments: [
          {
            criterionRef: 'delegation_dod:child:0',
            outcome: 'satisfied',
            evidenceRefs: ['result:child'],
          },
        ],
        childResultBindings: [],
      },
    })
  })

  it('accepts only the assigned reviewer with current versions and a green completion gate', () => {
    expect(
      planReviewAccept({
        actorEmployeeId: 'sherlock',
        expectedReviewVersion: 2,
        review: review(),
        completion: evaluateCompletionPreconditions(completion()),
        selfApprovalPolicy: 'forbid',
        workRisk: 'standard',
      })
    ).toMatchObject({
      action: 'review.accept',
      routeFinalOutputToEmployeeId: 'sherlock',
    })

    expect(() =>
      planReviewAccept({
        actorEmployeeId: 'sherlock',
        expectedReviewVersion: 1,
        review: review(),
        completion: evaluateCompletionPreconditions(completion()),
        selfApprovalPolicy: 'forbid',
        workRisk: 'standard',
      })
    ).toThrowError(expect.objectContaining({ code: 'REVIEW_VERSION_STALE' }))
  })

  it('records exact revision deficiencies and wakes the responsible employee', () => {
    expect(
      planReviewRevision({
        actorEmployeeId: 'sherlock',
        expectedReviewVersion: 2,
        review: review(),
        deficiencyRefs: ['deficiency:missing-source'],
      })
    ).toEqual({
      action: 'review.request_revision',
      nextState: 'revision_requested',
      reviewRef: 'review:1',
      workRef: 'task:child',
      expectedReviewVersion: 2,
      deficiencyRefs: ['deficiency:missing-source'],
      returnWorkTo: 'in_progress',
      wakeEmployeeId: 'florence',
    })
  })

  it('records exact review rejection reasons and returns work to its responsible employee', () => {
    expect(
      planReviewReject({
        actorEmployeeId: 'sherlock',
        expectedReviewVersion: 2,
        review: review(),
        reasonRefs: ['deficiency:unsafe-output'],
      })
    ).toEqual({
      action: 'review.reject',
      nextState: 'rejected',
      reviewRef: 'review:1',
      workRef: 'task:child',
      expectedReviewVersion: 2,
      reasonRefs: ['deficiency:unsafe-output'],
      returnWorkTo: 'in_progress',
      wakeEmployeeId: 'florence',
    })
  })

  it('forbids self approval unless explicit deterministic policy allows low risk', () => {
    expect(() =>
      planReviewRequest({
        reviewRef: 'review:self',
        workRef: 'task:self',
        actorEmployeeId: 'florence',
        responsibleEmployeeId: 'florence',
        reviewerEmployeeId: 'florence',
        responseOwnerEmployeeId: 'florence',
        resultRefs: ['result:self'],
        evidenceRefs: [],
        dodAssessments: [
          {
            criterionRef: 'delegation_dod:self:0',
            outcome: 'satisfied',
            evidenceRefs: ['result:self'],
          },
        ],
        childResultBindings: [],
        expectedWorkVersion: 1,
        selfApprovalPolicy: 'forbid',
        workRisk: 'low',
      })
    ).toThrowError(expect.objectContaining({ code: 'REVIEW_SELF_APPROVAL_FORBIDDEN' }))
  })
})

describe('P18 idle and repeated-blocker foundation', () => {
  it('blocks idle read-only over actionable work, inbox, results, review, completion, claims, and failures', () => {
    const result = evaluateIdle(
      idle({
        assignedWork: [{ ref: 'task:1', state: 'actionable' }],
        inboxItems: [{ ref: 'message:1', actionable: true }],
        requiredResults: [{ ref: 'result:1', delivered: true, incorporated: false }],
        delegatedReviews: [{ ref: 'review:1', actionable: true }],
        completionBlockers: [{ code: 'FINAL_RESULT_MISSING', ref: 'task:2' }],
        claimedWork: [{ ref: 'task:3', disposition: 'unsettled' }],
        failures: [{ ref: 'step:1', retryable: true }],
      })
    )
    expect(result).toMatchObject({ outcome: 'idle_blocked', stateMutation: 'none' })
    expect(result.blockers).toHaveLength(7)
  })

  it('allows idle for valid waits/review notification and no remaining actionable state', () => {
    expect(
      evaluateIdle(
        idle({
          assignedWork: [
            { ref: 'task:waiting', state: 'actionable' },
            { ref: 'task:review', state: 'review_notified' },
          ],
          waits: [{ workRef: 'task:waiting', valid: true }],
        })
      )
    ).toEqual({
      outcome: 'idle_allowed',
      disposition: 'clean_idle',
      blockers: [],
      stateMutation: 'none',
    })
  })

  it('blocks a claimed waiting state when no valid persisted wait exists', () => {
    expect(
      evaluateIdle(idle({ assignedWork: [{ ref: 'task:waiting', state: 'waiting' }] }))
    ).toMatchObject({
      outcome: 'idle_blocked',
      blockers: [{ code: 'ACTIONABLE_ASSIGNED_WORK', ref: 'task:waiting' }],
      stateMutation: 'none',
    })
  })

  it('forces visible yield after bounded repeated identical blocker repairs', () => {
    expect(
      evaluateGateCircuitBreaker({
        currentBlockerFingerprint: 'fingerprint-a',
        priorRepairFingerprints: ['other', 'fingerprint-a', 'fingerprint-a'],
        maxRepairAttempts: 2,
      })
    ).toEqual({
      outcome: 'visible_yield_required',
      repeatedAttempts: 2,
      nextReentryReason: {
        kind: 'coordination_gate_blocked',
        blockerFingerprint: 'fingerprint-a',
        attemptedRepairs: 2,
      },
    })
    expect(
      evaluateIdle(
        idle({
          inboxItems: [{ ref: 'message:1', actionable: true }],
          circuitBreakerForcedVisibleYield: true,
        })
      )
    ).toMatchObject({
      outcome: 'idle_allowed',
      disposition: 'visible_circuit_breaker_yield',
      stateMutation: 'none',
    })
  })
})
