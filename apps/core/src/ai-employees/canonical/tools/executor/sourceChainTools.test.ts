import { beforeEach, describe, expect, it, vi } from 'vitest'

const assertExecutionAllowed = vi.hoisted(() => vi.fn())
const traceSourceChain = vi.hoisted(() => vi.fn())

vi.mock('../../../../toolbroker/rollout/ToolBrokerRolloutService', () => ({
  ToolBrokerRolloutService: class ToolBrokerRolloutService {
    static forTurn() { return new ToolBrokerRolloutService() }
    assertExecutionAllowed = assertExecutionAllowed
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

import { SourceChainMailboxScopeError } from '../../../../services/prepared-metadata/PreparedSourceChainService'
import { executeCanonicalAgentSourceChainTool } from './sourceChainTools'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const messageRef = 'email_message:33333333-3333-4333-8333-333333333333'
const assetRef = 'asset:44444444-4444-4444-8444-444444444444'

function context(data: Record<string, unknown>, actor: string | null = userId) {
  return {
    input: {
      tenantId,
      agentId: 'agent-1',
      userId: actor ?? undefined,
      toolName: 'source_chain_trace',
      payload: data,
    },
    db: {},
    parsed: { data },
  } as any
}

describe('source_chain_trace mailbox owner scope', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    assertExecutionAllowed.mockResolvedValue({ execution_allowed: true })
    traceSourceChain.mockResolvedValue({ start_ref: messageRef, edges: [] })
  })

  it('traces for the acting user', async () => {
    await executeCanonicalAgentSourceChainTool(context({ start_ref: messageRef }))

    expect(traceSourceChain).toHaveBeenCalledWith({
      tenantId,
      userId,
      startRef: messageRef,
      include: undefined,
    })
  })

  it('refuses a mail ref without an acting user before any statement', async () => {
    const raw = await executeCanonicalAgentSourceChainTool(context({ start_ref: messageRef }, null))

    expect(JSON.parse(raw!)).toMatchObject({ error_code: 'POLICY_DENIED' })
    expect(assertExecutionAllowed).not.toHaveBeenCalled()
    expect(traceSourceChain).not.toHaveBeenCalled()
  })

  it('still traces a non-mail ref without an acting user, reading no mail', async () => {
    await executeCanonicalAgentSourceChainTool(context({ start_ref: assetRef }, null))

    expect(traceSourceChain).toHaveBeenCalledWith(
      expect.objectContaining({ userId: null, startRef: assetRef })
    )
  })

  it('answers a user without an active mailbox as insufficient, never as not found', async () => {
    traceSourceChain.mockRejectedValue(new SourceChainMailboxScopeError('no_active_mailbox'))

    const raw = await executeCanonicalAgentSourceChainTool(context({ start_ref: messageRef }))

    expect(JSON.parse(raw!)).toMatchObject({
      status: 'insufficient',
      insufficient_reason: 'no_active_mailbox',
      source_chain: null,
      limitations: [expect.stringContaining('not evidence that the source does not exist')],
    })
  })

  it("answers a source in another member's mailbox as not found", async () => {
    traceSourceChain.mockResolvedValue(null)

    const raw = await executeCanonicalAgentSourceChainTool(context({ start_ref: messageRef }))

    expect(JSON.parse(raw!)).toMatchObject({ error_code: 'NOT_FOUND' })
  })

  it('maps a refused acting user from the service to a policy denial', async () => {
    traceSourceChain.mockRejectedValue(new SourceChainMailboxScopeError('no_acting_user'))

    const raw = await executeCanonicalAgentSourceChainTool(context({ start_ref: assetRef }))

    expect(JSON.parse(raw!)).toMatchObject({ error_code: 'POLICY_DENIED' })
  })
})
