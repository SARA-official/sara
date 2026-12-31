import { describe, expect, it } from 'vitest'

import { coreIntentSchema } from './intents/schemas'
import { buildPlanFromIntent } from './planner/buildPlan'

const basePayload = {
  interaction_id: '11111111-1111-4111-8111-111111111111',
  agent_id: '22222222-2222-4222-8222-222222222222',
  type: 'next_action',
  original_text: 'Review a follow-up for this message.',
}

const CONTACT_ID = '44444444-4444-4444-8444-444444444444'
const PROJECT_ID = '55555555-5555-4555-8555-555555555555'
const HAT_ID = '66666666-6666-4666-8666-666666666666'
const COMPANY_ID = '77777777-7777-4777-8777-777777777777'

describe('proposal source provenance', () => {
  it('preserves explicit tenant-scoped identities through the canonical intent and action', () => {
    const intent = coreIntentSchema.parse({
      intent: 'proposals.create',
      payload: {
        ...basePayload,
        contact_id: CONTACT_ID,
        project_id: PROJECT_ID,
        hat_id: HAT_ID,
      },
    })

    expect(buildPlanFromIntent(intent).actions).toEqual([
      {
        type: 'proposal.create',
        payload: expect.objectContaining({
          contact_id: CONTACT_ID,
          project_id: PROJECT_ID,
          hat_id: HAT_ID,
        }),
      },
    ])
  })

  it('preserves the governed source through the canonical intent and action', () => {
    const intent = coreIntentSchema.parse({
      intent: 'proposals.create',
      payload: {
        ...basePayload,
        source_feature: 'mails',
        source_route: '/feed',
        source_entity_type: 'email_message',
        source_entity_id: '33333333-3333-4333-8333-333333333333',
      },
    })

    expect(buildPlanFromIntent(intent).actions).toEqual([
      {
        type: 'proposal.create',
        payload: expect.objectContaining({
          source_feature: 'mails',
          source_route: '/feed',
          source_entity_type: 'email_message',
          source_entity_id: '33333333-3333-4333-8333-333333333333',
        }),
      },
    ])
  })

  it('preserves direct company scope without requiring an interaction', () => {
    const intent = coreIntentSchema.parse({
      intent: 'proposals.create',
      payload: {
        agent_id: basePayload.agent_id,
        company_id: COMPANY_ID,
        type: basePayload.type,
        original_text: basePayload.original_text,
      },
    })

    expect(buildPlanFromIntent(intent).actions).toEqual([
      {
        type: 'proposal.create',
        payload: expect.objectContaining({
          interaction_id: undefined,
          company_id: COMPANY_ID,
        }),
      },
    ])
  })

  it('rejects a proposal without interaction or company scope', () => {
    expect(() =>
      coreIntentSchema.parse({
        intent: 'proposals.create',
        payload: {
          agent_id: basePayload.agent_id,
          type: basePayload.type,
          original_text: basePayload.original_text,
        },
      })
    ).toThrow(/interaction or company/i)
  })

  it('rejects empty or unbounded source fields', () => {
    expect(() =>
      coreIntentSchema.parse({
        intent: 'proposals.create',
        payload: { ...basePayload, source_feature: ' ' },
      })
    ).toThrow()
    expect(() =>
      coreIntentSchema.parse({
        intent: 'proposals.create',
        payload: { ...basePayload, source_entity_id: 'x'.repeat(256) },
      })
    ).toThrow()
  })
})
