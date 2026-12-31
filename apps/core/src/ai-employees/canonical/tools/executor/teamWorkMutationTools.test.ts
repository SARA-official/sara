import { beforeEach, describe, expect, it, vi } from 'vitest'

const authority = vi.hoisted(() => ({ claim: vi.fn(), release: vi.fn() }))
vi.mock('../../../../coreengine/sharedWorkDiscoveryPersistencePort', () => ({
  coreEngineSharedWorkAuthority: authority,
}))

import { executeCanonicalAgentTeamWorkMutationTool } from './teamWorkMutationTools'
import type { CanonicalAgentExecutorContext, CanonicalAgentExecutorInput } from './shared'

const TENANT_ID = '10000000-0000-4000-8000-000000000001'
const EMPLOYEE_ID = '10000000-0000-4000-8000-000000000002'
const TASK_REF = 'task:10000000-0000-4000-8000-000000000003' as const
const UPDATED_AT = '2026-10-07T10:00:00.123456Z'

function context(
  toolName: 'team_work_claim' | 'team_work_release',
  payload: Record<string, unknown>,
  runtimeOverrides: Record<string, unknown> = {}
): CanonicalAgentExecutorContext {
  const input: CanonicalAgentExecutorInput = {
    tenantId: TENANT_ID,
    agentId: EMPLOYEE_ID,
    toolName,
    payload,
    runtime: {
      sessionId: '10000000-0000-4000-8000-000000000004',
      runId: '10000000-0000-4000-8000-000000000005',
      stepId: '10000000-0000-4000-8000-000000000006',
      toolCallId: 'tool-call-7',
      expectedSessionVersion: 8,
      runLeaseOwner: 'worker-1',
      runLeaseGeneration: 2,
      activeHatId: '10000000-0000-4000-8000-000000000007',
      ...runtimeOverrides,
    } as CanonicalAgentExecutorInput['runtime'],
  }
  return {
    input,
    db: {} as CanonicalAgentExecutorContext['db'],
    parsed: { data: payload },
  }
}

describe('canonical shared-work mutation tool adapter', () => {
  beforeEach(() => {
    authority.claim.mockReset().mockResolvedValue({
      status: 'accepted',
      code: 'CLAIMED',
      actionLogId: '10000000-0000-4000-8000-000000000008',
      taskRef: TASK_REF,
      assignedEmployeeId: EMPLOYEE_ID,
      canonicalSessionId: '10000000-0000-4000-8000-000000000009',
      idempotencyKey: 'claim-key',
      correlationId: 'run:step:tool-call-7',
      claimKind: 'team_queue',
    })
    authority.release.mockReset().mockResolvedValue({
      status: 'accepted',
      code: 'RELEASED',
      actionLogId: '10000000-0000-4000-8000-000000000010',
      taskRef: TASK_REF,
      preservedPartialRefs: ['artifact:partial-1'],
      idempotencyKey: 'release-key',
      correlationId: 'run:step:tool-call-7',
    })
  })

  it('maps only the exact visible discovery OCC tokens into the claim authority', async () => {
    const result = await executeCanonicalAgentTeamWorkMutationTool(
      context('team_work_claim', {
        task_ref: TASK_REF,
        candidate_updated_at: UPDATED_AT,
        candidate_assignment_version: 4,
        candidate_team_config_version: 7,
      })
    )

    expect(authority.claim).toHaveBeenCalledWith({
      type: 'agent_coordination.work.claim',
      command: {
        tenantId: TENANT_ID,
        actorEmployeeId: EMPLOYEE_ID,
        activeHatId: '10000000-0000-4000-8000-000000000007',
        sessionId: '10000000-0000-4000-8000-000000000004',
        expectedSessionVersion: 8,
        runId: '10000000-0000-4000-8000-000000000005',
        runLeaseOwner: 'worker-1',
        runLeaseGeneration: 2,
        stepId: '10000000-0000-4000-8000-000000000006',
        toolCallId: 'tool-call-7',
        subprocessId: null,
        selection: {
          intent: 'agent_coordination.work.claim',
          action: 'work.claim',
          taskRef: TASK_REF,
          expectedUpdatedAt: UPDATED_AT,
          expectedVersion: 4,
          expectedTeamConfigVersion: 7,
        },
      },
    })
    expect(JSON.parse(result as string)).toMatchObject({
      outcome: 'claimed',
      claim_kind: 'team_queue',
      task_ref: TASK_REF,
    })
    expect(JSON.parse(result as string)).not.toHaveProperty('delegation_id')
  })

  it('passes the exact own-delegation candidate ID and reports the authority result', async () => {
    const delegationId = '10000000-0000-4000-8000-000000000011'
    authority.claim.mockResolvedValue({
      status: 'accepted',
      code: 'CLAIMED',
      actionLogId: '10000000-0000-4000-8000-000000000008',
      taskRef: TASK_REF,
      assignedEmployeeId: EMPLOYEE_ID,
      canonicalSessionId: '10000000-0000-4000-8000-000000000009',
      idempotencyKey: 'claim-key',
      correlationId: 'run:step:tool-call-7',
      claimKind: 'delegated_accept',
      delegationId,
    })

    const result = await executeCanonicalAgentTeamWorkMutationTool(
      context('team_work_claim', {
        task_ref: TASK_REF,
        candidate_updated_at: UPDATED_AT,
        candidate_assignment_version: 4,
        candidate_team_config_version: 7,
        candidate_delegation_id: delegationId,
      })
    )

    expect(authority.claim).toHaveBeenCalledWith(
      expect.objectContaining({
        command: expect.objectContaining({
          selection: expect.objectContaining({ candidateDelegationId: delegationId }),
        }),
      })
    )
    expect(JSON.parse(result as string)).toMatchObject({
      outcome: 'delegation_accepted',
      claim_kind: 'delegated_accept',
      delegation_id: delegationId,
      task_ref: TASK_REF,
    })
  })

  it('does not infer delegated acceptance from the submitted candidate field', async () => {
    const candidateDelegationId = '10000000-0000-4000-8000-000000000011'
    const result = await executeCanonicalAgentTeamWorkMutationTool(
      context('team_work_claim', {
        task_ref: TASK_REF,
        candidate_updated_at: UPDATED_AT,
        candidate_assignment_version: 4,
        candidate_team_config_version: 7,
        candidate_delegation_id: candidateDelegationId,
      })
    )

    expect(JSON.parse(result as string)).toMatchObject({
      outcome: 'claimed',
      claim_kind: 'team_queue',
      task_ref: TASK_REF,
    })
    expect(JSON.parse(result as string)).not.toHaveProperty('delegation_id')
  })

  it('preserves an idempotent delegated-accept replay as already claimed', async () => {
    const delegationId = '10000000-0000-4000-8000-000000000011'
    authority.claim.mockResolvedValue({
      status: 'duplicate',
      code: 'CLAIMED',
      actionLogId: '10000000-0000-4000-8000-000000000008',
      taskRef: TASK_REF,
      assignedEmployeeId: EMPLOYEE_ID,
      canonicalSessionId: '10000000-0000-4000-8000-000000000009',
      idempotencyKey: 'claim-key',
      correlationId: 'run:step:tool-call-7',
      claimKind: 'delegated_accept',
      delegationId,
    })

    const result = await executeCanonicalAgentTeamWorkMutationTool(
      context('team_work_claim', {
        task_ref: TASK_REF,
        candidate_updated_at: UPDATED_AT,
        candidate_assignment_version: 4,
        candidate_team_config_version: 7,
        candidate_delegation_id: delegationId,
      })
    )

    expect(JSON.parse(result as string)).toMatchObject({
      outcome: 'already_claimed',
      claim_kind: 'delegated_accept',
      delegation_id: delegationId,
    })
  })

  it('maps release OCC tokens and exact preservation refs without inferring defaults', async () => {
    const result = await executeCanonicalAgentTeamWorkMutationTool(
      context('team_work_release', {
        task_ref: TASK_REF,
        candidate_updated_at: UPDATED_AT,
        candidate_assignment_version: 5,
        candidate_team_config_version: 7,
        reason_ref: 'reason:scope_change',
        preserved_partial_refs: ['artifact:partial-1'],
      })
    )

    expect(authority.release).toHaveBeenCalledWith({
      type: 'agent_coordination.work.release',
      command: {
        tenantId: TENANT_ID,
        actorEmployeeId: EMPLOYEE_ID,
        activeHatId: '10000000-0000-4000-8000-000000000007',
        sessionId: '10000000-0000-4000-8000-000000000004',
        expectedSessionVersion: 8,
        runId: '10000000-0000-4000-8000-000000000005',
        runLeaseOwner: 'worker-1',
        runLeaseGeneration: 2,
        stepId: '10000000-0000-4000-8000-000000000006',
        toolCallId: 'tool-call-7',
        subprocessId: null,
        selection: {
          intent: 'agent_coordination.work.release',
          action: 'work.release',
          taskRef: TASK_REF,
          expectedUpdatedAt: UPDATED_AT,
          expectedVersion: 5,
          expectedTeamConfigVersion: 7,
          reasonRef: 'reason:scope_change',
          preservedPartialRefs: ['artifact:partial-1'],
        },
      },
    })
    expect(JSON.parse(result as string)).toMatchObject({
      outcome: 'released',
      task_ref: TASK_REF,
      preserved_partial_refs: ['artifact:partial-1'],
    })
  })

  it('refuses missing server runtime identity before consulting the mutation authority', async () => {
    await expect(
      executeCanonicalAgentTeamWorkMutationTool(
        context(
          'team_work_claim',
          {
            task_ref: TASK_REF,
            candidate_updated_at: UPDATED_AT,
            candidate_assignment_version: 4,
            candidate_team_config_version: 7,
          },
          { runLeaseOwner: null }
        )
      )
    ).rejects.toThrow('POLICY_DENIED')
    expect(authority.claim).not.toHaveBeenCalled()
  })

  it.each(['claim', 'release'] as const)(
    'preserves only safe typed blockers for a rejected %s',
    async (operation) => {
      const toolName = operation === 'claim' ? 'team_work_claim' : 'team_work_release'
      const rejection = {
        status: 'rejected',
        code: operation === 'claim' ? 'CLAIM_CONFLICT' : 'RELEASE_CONFLICT',
        message: 'the locked task rejected the mutation',
        taskRef: TASK_REF,
        blockingReasons: ['TASK_VERSION_STALE', 'private-value-must-not-be-forwarded'],
      }
      if (operation === 'claim') authority.claim.mockResolvedValue(rejection)
      else authority.release.mockResolvedValue(rejection)

      let thrown: unknown
      try {
        await executeCanonicalAgentTeamWorkMutationTool(
          context(
            toolName,
            operation === 'claim'
              ? {
                  task_ref: TASK_REF,
                  candidate_updated_at: UPDATED_AT,
                  candidate_assignment_version: 4,
                  candidate_team_config_version: 7,
                }
              : {
                  task_ref: TASK_REF,
                  candidate_updated_at: UPDATED_AT,
                  candidate_assignment_version: 4,
                  candidate_team_config_version: 7,
                  reason_ref: 'reason:scope_change',
                  preserved_partial_refs: ['artifact:partial-1'],
                }
          )
        )
      } catch (error) {
        thrown = error
      }

      expect(thrown).toBeInstanceOf(Error)
      const normalized = JSON.parse((thrown as Error).message) as {
        error_code: string
        message: string
      }
      expect(normalized.error_code).toBe('OCC_ERROR')
      expect(normalized.message).toContain('TASK_VERSION_STALE')
      expect(normalized.message).not.toContain('private-value-must-not-be-forwarded')
    }
  )
})
