import { describe, expect, it } from 'vitest'

import { composeSharedWorkReadiness, SHARED_WORK_READINESS_PREREQUISITES } from './readiness'

describe('Shared Work readiness composition', () => {
  it('names the operation-specific prerequisites and becomes ready only when all are true', () => {
    expect(SHARED_WORK_READINESS_PREREQUISITES).toEqual({
      discover: ['team_membership', 'task_snapshot', 'tenant_context'],
      claim: ['team_membership', 'task_snapshot', 'tenant_context', 'claim_transaction'],
      release: ['team_membership', 'task_snapshot', 'tenant_context', 'release_transaction'],
    })

    expect(
      composeSharedWorkReadiness('discover', {
        team_membership: true,
        task_snapshot: true,
        tenant_context: true,
      })
    ).toEqual({
      operation: 'discover',
      ready: true,
      prerequisites: ['team_membership', 'task_snapshot', 'tenant_context'],
      blockedReasons: [],
    })
  })

  it('reports missing and unknown prerequisites as explicit fail-closed reasons', () => {
    expect(
      composeSharedWorkReadiness('claim', {
        team_membership: true,
        task_snapshot: 'unknown',
        tenant_context: true,
      })
    ).toMatchObject({
      ready: false,
      blockedReasons: [
        'UNKNOWN_PREREQUISITE:task_snapshot',
        'MISSING_PREREQUISITE:claim_transaction',
      ],
    })
  })

  it('keeps an explicitly unready release prerequisite visible without activating release', () => {
    expect(
      composeSharedWorkReadiness('release', {
        team_membership: true,
        task_snapshot: true,
        tenant_context: true,
        release_transaction: false,
      })
    ).toEqual({
      operation: 'release',
      ready: false,
      prerequisites: ['team_membership', 'task_snapshot', 'tenant_context', 'release_transaction'],
      blockedReasons: ['UNREADY_PREREQUISITE:release_transaction'],
    })
  })
})
