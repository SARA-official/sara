import { beforeEach, describe, expect, it, vi } from 'vitest'

const assertExecutionAllowed = vi.hoisted(() => vi.fn())
const lookupEmailIntelligence = vi.hoisted(() => vi.fn())
const traceSourceChain = vi.hoisted(() => vi.fn())

vi.mock('../../../../toolbroker/rollout/ToolBrokerRolloutService', () => ({
  ToolBrokerRolloutService: class ToolBrokerRolloutService {
    static forTurn() { return new ToolBrokerRolloutService() }
    assertExecutionAllowed = assertExecutionAllowed
  },
}))

vi.mock('../../../../services/prepared-metadata/PreparedEmailIntelligenceService', () => ({
  PreparedEmailIntelligenceService: class PreparedEmailIntelligenceService {
    lookupMessage = lookupEmailIntelligence
  },
}))

vi.mock(
  '../../../../services/prepared-metadata/PreparedSourceChainService',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../../../../services/prepared-metadata/PreparedSourceChainService')
    >()),
    PreparedSourceChainService: class PreparedSourceChainService {
      trace = traceSourceChain
    },
  })
)

import { executeCanonicalAgentEmailIntelligenceTool } from './emailIntelligenceTools'
import { executeCanonicalAgentSourceChainTool } from './sourceChainTools'

const tenantId = '11111111-1111-4111-8111-111111111111'

function context(toolName: string, data: Record<string, unknown>) {
  return {
    input: {
      tenantId,
      agentId: 'agent-1',
      toolName,
      payload: data,
    },
    db: {},
    parsed: { data },
  } as any
}

describe('Canonical agent runtime direct Tool Broker rollout guards', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    assertExecutionAllowed.mockResolvedValue({ execution_allowed: true })
    lookupEmailIntelligence.mockResolvedValue({ message_id: 'message-1' })
    traceSourceChain.mockResolvedValue({ start_ref: 'email:message-1' })
  })

  it.each([
    {
      name: 'email intelligence',
      execute: () =>
        executeCanonicalAgentEmailIntelligenceTool(
          context('email_classification_read', { message_id: 'message-1' })
        ),
      capabilityId: 'sara.email_intelligence.signals',
      owner: lookupEmailIntelligence,
    },
    {
      name: 'source-chain tracing',
      execute: () =>
        executeCanonicalAgentSourceChainTool(
          context('source_chain_trace', { start_ref: 'email:message-1' })
        ),
      capabilityId: 'sara.source_chain.trace',
      owner: traceSourceChain,
    },
  ])('blocks $name before its owner executes', async ({ execute, capabilityId, owner }) => {
    assertExecutionAllowed.mockRejectedValueOnce(new Error('Capability is disabled.'))

    await expect(execute()).rejects.toThrow('Capability is disabled.')

    expect(assertExecutionAllowed).toHaveBeenCalledWith(tenantId, capabilityId, '1.0.0')
    expect(owner).not.toHaveBeenCalled()
  })

})
