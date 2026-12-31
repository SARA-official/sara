import { expect, test } from 'vitest'
import { computePolicyDecision } from '../../coreengine/policy/policyEngine'
import { boardManifestApplyExecutionAllowed } from '../../coreengine/policy/boardSchemaApproval'

test('policy gate is proposal_required for bulk move above threshold', () => {
  const decision = computePolicyDecision(
    {
      intent: 'tasks.move_status',
      payload: {
        task_ids: [
          '11111111-1111-4111-8111-111111111111',
          '22222222-2222-4222-8222-222222222222',
          '33333333-3333-4333-8333-333333333333',
        ],
        status: 'done',
      },
    },
    { bulk_threshold_n: 2 }
  )

  expect(decision.gate).toBe('proposal_required')
})

test('policy gate is instant for bulk move below threshold', () => {
  const decision = computePolicyDecision(
    {
      intent: 'tasks.move_status',
      payload: {
        task_ids: ['11111111-1111-4111-8111-111111111111'],
        status: 'done',
      },
    },
    { bulk_threshold_n: 5 }
  )

  expect(decision.gate).toBe('instant')
})

test('policy override can force confirm for tasks.assign', () => {
  const decision = computePolicyDecision(
    {
      intent: 'tasks.assign',
      payload: {
        task_id: '11111111-1111-4111-8111-111111111111',
        assignee_id: null,
      },
    },
    {
      intents: {
        'tasks.assign': 'confirm',
      },
    }
  )

  expect(decision.gate).toBe('confirm')
})

test('manifest Apply is confirm-gated and direct human UI only', () => {
  const decision = computePolicyDecision({
    intent: 'boards.import_manifest',
    payload: {
      target: { mode: 'new' },
      manifest: {},
      expected_current_hash: null,
      confirmed: true,
    },
  })
  expect(decision.gate).toBe('confirm')

  const identity = {
    source: 'ui',
    lane: 'execution',
    intent: 'boards.import_manifest',
    tenantId: 'tenant-1',
    principalType: 'human',
    principalId: 'user-1',
    actorType: 'user',
    actorId: 'user-1',
    requestContext: { authenticatedTenantId: 'tenant-1', authenticatedUserId: 'user-1' },
  }
  expect(boardManifestApplyExecutionAllowed(identity)).toBe(true)
  expect(boardManifestApplyExecutionAllowed({ ...identity, source: 'chat' })).toBe(false)
  expect(boardManifestApplyExecutionAllowed({ ...identity, actorId: 'user-2' })).toBe(false)
  expect(
    boardManifestApplyExecutionAllowed({
      ...identity,
      requestContext: { authenticatedTenantId: 'tenant-1', authenticatedUserId: 'user-2' },
    })
  ).toBe(false)
})
