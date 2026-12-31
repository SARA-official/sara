import { beforeEach, describe, expect, it, vi } from 'vitest'

import { coreIntentSchema } from '../intents/schemas'
import { buildPlanFromIntent } from '../planner/buildPlan'

const proposalCreate = vi.hoisted(() => vi.fn())

vi.mock('../../services/ProposalService', () => ({
  proposalService: { create: proposalCreate },
}))

import { executePlan } from './executePlan'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const USER_ID = '22222222-2222-4222-8222-222222222222'
const AGENT_ID = '33333333-3333-4333-8333-333333333333'
const MESSAGE_ID = '44444444-4444-4444-8444-444444444444'
const CONTACT_ID = '88888888-8888-4888-8888-888888888888'
const PROJECT_ID = '99999999-9999-4999-8999-999999999999'
const HAT_ID = '77777777-7777-4777-8777-777777777777'
const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'

function plan(sourceFields: Record<string, string> = {}) {
  return buildPlanFromIntent(
    coreIntentSchema.parse({
      intent: 'proposals.create',
      payload: {
        interaction_id: '55555555-5555-4555-8555-555555555555',
        agent_id: AGENT_ID,
        type: 'next_action',
        original_text: 'Review a follow-up for this message.',
        ...sourceFields,
      },
    })
  )
}

describe('executePlan proposal source provenance', () => {
  beforeEach(() => {
    proposalCreate.mockReset()
    proposalCreate.mockResolvedValue({ id: '66666666-6666-4666-8666-666666666666' })
  })

  it('persists only the validated source fields with a reviewed proposal', async () => {
    const result = await executePlan({
      context: {
        tenant_id: TENANT_ID,
        hat_id: HAT_ID,
        actor: { type: 'user', id: USER_ID },
        principal: { type: 'human', id: USER_ID },
      },
      plan: plan({
        source_feature: 'mails',
        source_route: '/feed',
        source_entity_type: 'email_message',
        source_entity_id: MESSAGE_ID,
      }),
      gate: 'instant',
      traceId: 'trace-reviewed-mail-proposal',
      source: 'ui',
      lane: 'execution',
    })

    expect(proposalCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant_id: TENANT_ID,
        agent_id: AGENT_ID,
        performance_metrics: {
          source_feature: 'mails',
          source_route: '/feed',
          source_entity_type: 'email_message',
          source_entity_id: MESSAGE_ID,
        },
      })
    )
    expect(result.execution).toEqual({ status: 'executed', mutation_count: 1 })
  })

  it('forwards explicit scoped identities to the canonical proposal service', async () => {
    await executePlan({
      context: {
        tenant_id: TENANT_ID,
        hat_id: HAT_ID,
        actor: { type: 'user', id: USER_ID },
        principal: { type: 'human', id: USER_ID },
      },
      plan: plan({
        contact_id: CONTACT_ID,
        project_id: PROJECT_ID,
        hat_id: HAT_ID,
      }),
      gate: 'instant',
      traceId: 'trace-scoped-proposal',
      source: 'ui',
      lane: 'execution',
    })

    expect(proposalCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant_id: TENANT_ID,
        contact_id: CONTACT_ID,
        project_id: PROJECT_ID,
        hat_id: HAT_ID,
      })
    )
  })

  it('does not invent source provenance for unrelated proposals', async () => {
    await executePlan({
      context: {
        tenant_id: TENANT_ID,
        hat_id: HAT_ID,
        actor: { type: 'user', id: USER_ID },
        principal: { type: 'human', id: USER_ID },
      },
      plan: plan(),
      gate: 'instant',
      traceId: 'trace-proposal-without-source',
      source: 'ui',
      lane: 'execution',
    })

    expect(proposalCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        contact_id: undefined,
        project_id: undefined,
        hat_id: undefined,
        performance_metrics: {},
      })
    )
  })

  it('forwards direct company scope without fabricating an interaction', async () => {
    const companyPlan = buildPlanFromIntent(
      coreIntentSchema.parse({
        intent: 'proposals.create',
        payload: {
          agent_id: AGENT_ID,
          company_id: COMPANY_ID,
          type: 'next_action',
          original_text: 'Review a company-wide opportunity.',
        },
      })
    )

    await executePlan({
      context: {
        tenant_id: TENANT_ID,
        hat_id: HAT_ID,
        actor: { type: 'user', id: USER_ID },
        principal: { type: 'human', id: USER_ID },
      },
      plan: companyPlan,
      gate: 'instant',
      traceId: 'trace-company-proposal',
      source: 'ui',
      lane: 'execution',
    })

    expect(proposalCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        tenant_id: TENANT_ID,
        interaction_id: undefined,
        company_id: COMPANY_ID,
      })
    )
  })
})
