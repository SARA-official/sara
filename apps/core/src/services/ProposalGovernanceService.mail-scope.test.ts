import { beforeEach, describe, expect, it, vi } from 'vitest'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OTHER_TENANT_ID = '22222222-2222-4222-8222-222222222222'
const USER_ID = '33333333-3333-4333-8333-333333333333'
const AGENT_ID = '44444444-4444-4444-8444-444444444444'
const MESSAGE_ID = '55555555-5555-4555-8555-555555555555'

const state = vi.hoisted(() => ({
  agentTenantId: '11111111-1111-4111-8111-111111111111',
}))

vi.mock('../config/database', () => ({
  getDatabase: () => ({
    selectFrom: (table: string) => {
      const query = {
        select: () => query,
        where: () => query,
        executeTakeFirst: async () => {
          if (table === 'agent') {
            return {
              id: AGENT_ID,
              tenant_id: state.agentTenantId,
              status: 'active',
              policy_id: 'policy-1',
            }
          }
          if (table === 'user_settings') {
            return {
              value: {
                global_daily_limit: 0,
                enforce_policy_scope: true,
                features: {
                  mails: {
                    enabled: true,
                    daily_limit: 0,
                    route_limits: {},
                    allowed_agent_ids: [AGENT_ID],
                    allowed_proposal_types: ['next_action'],
                  },
                },
              },
            }
          }
          if (table === 'ai_policy') return { id: 'policy-1', data_scope: { mails: [MESSAGE_ID] } }
          throw new Error(`Unexpected table ${table}`)
        },
      }
      return query
    },
  }),
}))

import { ProposalGovernanceService } from './ProposalGovernanceService'

function createGovernance() {
  const governance = new ProposalGovernanceService()
  vi.spyOn(
    governance as unknown as { hasAgentPolicyIdColumn: () => Promise<boolean> },
    'hasAgentPolicyIdColumn'
  ).mockResolvedValue(true)
  return governance
}

function sourceInput(messageId: string) {
  return {
    tenantId: TENANT_ID,
    userId: USER_ID,
    agentId: AGENT_ID,
    proposalType: 'next_action',
    sourceFeature: 'mails',
    sourceRoute: '/feed',
    sourceEntityType: 'email_message',
    sourceEntityId: messageId,
  }
}

describe('ProposalGovernanceService Florence mail scope', () => {
  beforeEach(() => {
    state.agentTenantId = TENANT_ID
  })

  it('allows the exact message in the agent mail scope', async () => {
    await expect(
      createGovernance().assertCanCreate(sourceInput(MESSAGE_ID))
    ).resolves.toBeUndefined()
  })

  it('denies a different message even when the feature and agent are enabled', async () => {
    await expect(
      createGovernance().assertCanCreate(sourceInput('66666666-6666-4666-8666-666666666666'))
    ).rejects.toMatchObject({ code: 'FORBIDDEN', statusCode: 403 })
  })

  it('denies an agent from another tenant before reading policy scope', async () => {
    state.agentTenantId = OTHER_TENANT_ID
    await expect(createGovernance().assertCanCreate(sourceInput(MESSAGE_ID))).rejects.toMatchObject(
      { code: 'FORBIDDEN', statusCode: 403 }
    )
  })
})
