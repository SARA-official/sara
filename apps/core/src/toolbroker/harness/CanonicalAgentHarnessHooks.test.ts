import { describe, expect, it } from 'vitest'
import {
  type CanonicalAgentHarnessHookContext,
  CanonicalAgentHarnessHookRegistry,
} from './CanonicalAgentHarnessHooks'

const context = {
  point: 'before_tool_execution' as const,
  tenantId: 'tenant-1',
  userId: 'user-1',
  agentId: 'agent-1',
  sourceType: 'chat' as const,
  sourceEntityId: 'thread-1',
  sessionId: 'session-1',
  runId: 'run-1',
  toolName: 'connected_system_read',
  payload: {},
}

describe('Canonical agent runtime harness hooks', () => {
  it('fails closed for a policy hook failure', async () => {
    const hooks = new CanonicalAgentHarnessHookRegistry()
    hooks.register({
      id: 'policy.guard',
      point: 'before_tool_execution',
      risk: 'policy',
      run: () => {
        throw new Error('Blocked by policy')
      },
    })

    await expect(hooks.dispatch(context)).resolves.toEqual({
      warnings: [],
      blocked: { hook_id: 'policy.guard', message: 'Blocked by policy' },
    })
  })

  it('keeps an observation failure explicit without blocking a safe read', async () => {
    const hooks = new CanonicalAgentHarnessHookRegistry()
    hooks.register({
      id: 'trace.observer',
      point: 'before_tool_execution',
      risk: 'observability',
      run: () => {
        throw new Error('Trace sink unavailable')
      },
    })

    await expect(hooks.dispatch(context)).resolves.toEqual({
      warnings: [{ hook_id: 'trace.observer', message: 'Trace sink unavailable' }],
      blocked: null,
    })
  })

  it('preserves a research source identity for the registered hook consumer', async () => {
    const hooks = new CanonicalAgentHarnessHookRegistry()
    let observedSourceType: CanonicalAgentHarnessHookContext['sourceType'] | null = null
    hooks.register({
      id: 'research.observer',
      point: 'before_tool_execution',
      risk: 'observability',
      run: (input) => {
        observedSourceType = input.sourceType
      },
    })

    const researchContext = {
      ...context,
      sourceType: 'research' as const,
    } satisfies CanonicalAgentHarnessHookContext

    await expect(hooks.dispatch(researchContext)).resolves.toEqual({
      warnings: [],
      blocked: null,
    })
    expect(observedSourceType).toBe('research')
  })
})
