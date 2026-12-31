import { afterEach, describe, expect, it, vi } from 'vitest'
import { persistentAIWorkloadResolver } from '../ai-runtime/workloads'
import { AgentRuntimeService } from './AgentRuntimeService'

const TENANT = '11111111-1111-4111-8111-111111111111'
const AGENT = '22222222-2222-4222-8222-222222222222'
const DISPATCH = '33333333-3333-4333-8333-333333333333'

afterEach(() => vi.restoreAllMocks())

describe('Research dispatch model authority', () => {
  const dispatch = { id: DISPATCH, tenant_id: TENANT, owner_employee_id: AGENT }

  it('resolves the research workload from the dispatch employee without a Task or user', async () => {
    const db = { selectFrom: vi.fn(() => { throw new Error('unexpected database lookup') }) }
    const resolve = vi.spyOn(persistentAIWorkloadResolver, 'resolve').mockResolvedValue({
      execution: {
        source: 'settings_standard',
        tenant_id: TENANT,
        user_id: null,
        provider: 'openai',
        provider_name: 'openai',
        model: 'gpt-5',
        credentialId: '44444444-4444-4444-8444-444444444444',
        apiKey: 'tenant-secret',
        baseURL: null,
        maxTokens: null,
        ignored_models: [],
      },
      metadata: {} as never,
    })
    const service = new AgentRuntimeService(db as never)

    const runtime = await service.resolveAgentModelRuntimeForDispatch({
      tenantId: TENANT, agentId: AGENT, dispatchId: DISPATCH, dispatch,
    })

    expect(resolve).toHaveBeenCalledWith({
      workload: 'agent.relationship_research',
      userId: null,
      tenantId: TENANT,
      agentId: AGENT,
      requestId: `dispatch:${DISPATCH}`,
      legacyRuntimeKey: 'canonical_agent.relationship_research',
    })
    expect(runtime).toMatchObject({ user_id: null, model: 'gpt-5' })
    expect(db.selectFrom).not.toHaveBeenCalled()
  })

  it.each([
    { ...dispatch, id: 'other-dispatch' },
    { ...dispatch, tenant_id: 'other-tenant' },
    { ...dispatch, owner_employee_id: 'other-agent' },
  ])('rejects a mismatched dispatch before resolving credentials', async (wrongDispatch) => {
    const resolve = vi.spyOn(persistentAIWorkloadResolver, 'resolve')
    const service = new AgentRuntimeService({} as never)
    await expect(service.resolveAgentModelRuntimeForDispatch({
      tenantId: TENANT, agentId: AGENT, dispatchId: DISPATCH, dispatch: wrongDispatch,
    })).rejects.toThrow('Research dispatch does not belong')
    expect(resolve).not.toHaveBeenCalled()
  })
})
