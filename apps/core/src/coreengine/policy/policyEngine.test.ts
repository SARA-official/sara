import { expect, test } from 'vitest'
import { computePolicyDecision } from './policyEngine'

test('computePolicyDecision returns proposal_required when bulk threshold is exceeded', () => {
  const decision = computePolicyDecision(
    {
      intent: 'tasks.move_status',
      payload: {
        task_ids: [
          '11111111-1111-1111-1111-111111111111',
          '22222222-2222-2222-2222-222222222222',
          '33333333-3333-3333-3333-333333333333',
        ],
        status: 'done',
      },
    },
    { bulk_threshold_n: 2 }
  )

  expect(decision.gate).toBe('proposal_required')
})

test('computePolicyDecision uses tenant override gate when provided', () => {
  const decision = computePolicyDecision(
    {
      intent: 'tasks.create',
      payload: {
        title: 'test',
      },
    },
    {
      intents: {
        'tasks.create': 'confirm',
      },
    }
  )

  expect(decision.gate).toBe('confirm')
})

test('computePolicyDecision returns instant for hat onboarding stage intents', () => {
  const decision = computePolicyDecision({
    intent: 'hat.onboarding_research_stage',
    payload: {
      hat_id: '11111111-1111-1111-1111-111111111111',
      stage: 'context',
    },
  })

  expect(decision.gate).toBe('instant')
})
