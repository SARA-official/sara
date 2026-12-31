import { describe, expect, it } from 'vitest'

import type { SharedWorkTaskSnapshot } from './contracts'
import {
  assertSharedWorkResponsibilityBinding,
  classifyTaskLiveness,
  type SharedWorkResponsibilityBinding,
} from './responsibility'

const observedAt = new Date('2026-09-25T00:00:00.000Z')

function task(overrides: Partial<SharedWorkTaskSnapshot> = {}): SharedWorkTaskSnapshot {
  return {
    tenantId: 'tenant-1',
    taskRef: 'task:one',
    assignmentMode: 'team_queue',
    assignedEmployeeId: 'employee-1',
    assignmentSource: 'self_claim',
    state: 'active',
    blocked: false,
    routingKeys: ['research'],
    priority: 80,
    dueAt: null,
    updatedAt: observedAt.toISOString(),
    version: 4,
    reviewerEmployeeId: null,
    ...overrides,
  }
}

function binding(
  overrides: Partial<SharedWorkResponsibilityBinding> = {}
): SharedWorkResponsibilityBinding {
  return {
    mandate: {
      schemaVersion: 'shared_work_responsibility.v1',
      tenantId: 'tenant-1',
      responsibilityRef: 'responsibility:research',
      responsibleEmployeeId: 'employee-1',
      mandateVersion: 3,
      scope: { kind: 'task', taskRef: 'task:one' },
    },
    expectedMandateVersion: 3,
    task: task(),
    evidence: [],
    ...overrides,
  }
}

describe('versioned shared-work responsibility binding', () => {
  it('accepts current correlated evidence and a deliberate park with reevaluation', () => {
    expect(() =>
      assertSharedWorkResponsibilityBinding(
        binding({
          evidence: [
            {
              kind: 'deliberate_park',
              tenantId: 'tenant-1',
              taskRef: 'task:one',
              responsibilityRef: 'responsibility:research',
              mandateVersion: 3,
              ref: 'park:one',
              reasonRef: 'reason:quiet_hours',
              reevaluateAt: '2026-09-25T01:00:00.000Z',
            },
          ],
        }),
        observedAt
      )
    ).not.toThrow()
  })

  it.each([
    [
      'missing version',
      binding({ expectedMandateVersion: undefined as never }),
      'RESPONSIBILITY_VERSION_INVALID',
    ],
    ['stale version', binding({ expectedMandateVersion: 2 }), 'RESPONSIBILITY_VERSION_STALE'],
    [
      'cross-tenant task',
      binding({ task: task({ tenantId: 'tenant-2' }) }),
      'RESPONSIBILITY_TENANT_MISMATCH',
    ],
    [
      'malformed scope ref',
      binding({
        mandate: { ...binding().mandate, scope: { kind: 'task', taskRef: 'task:' as never } },
      }),
      'RESPONSIBILITY_REF_INVALID',
    ],
    [
      'park without a future reevaluation',
      binding({
        evidence: [
          {
            kind: 'deliberate_park',
            tenantId: 'tenant-1',
            taskRef: 'task:one',
            responsibilityRef: 'responsibility:research',
            mandateVersion: 3,
            ref: 'park:one',
            reasonRef: 'reason:quiet_hours',
            reevaluateAt: observedAt.toISOString(),
          },
        ],
      }),
      'RESPONSIBILITY_EVIDENCE_INVALID',
    ],
  ])('rejects %s', (_label, candidate, code) => {
    expect(() => assertSharedWorkResponsibilityBinding(candidate, observedAt)).toThrowError(
      expect.objectContaining({ code })
    )
  })

  it('classifies only actual continuation evidence and leaves empty nonterminal work stranded', () => {
    expect(classifyTaskLiveness(false, [])).toBe('stranded')
    expect(classifyTaskLiveness(false, [{ kind: 'typed_wait' }])).toBe('waiting')
    expect(classifyTaskLiveness(false, [{ kind: 'blocker' }])).toBe('blocked')
    expect(classifyTaskLiveness(false, [{ kind: 'deliberate_park' }])).toBe('parked')
    expect(classifyTaskLiveness(false, [{ kind: 'recovery' }])).toBe('live')
  })
})
