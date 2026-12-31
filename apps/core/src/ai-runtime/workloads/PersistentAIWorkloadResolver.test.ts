import { describe, expect, it, vi } from 'vitest'
import {
  PersistentAIWorkloadResolver,
  normalizeAIWorkloadRolloutSetting,
} from './PersistentAIWorkloadResolver'
import type { ResolvedAIModelRuntime } from '../../services/AIModelRuntimeResolver'

function runtime(model: string): ResolvedAIModelRuntime {
  return {
    source: 'settings_standard',
    tenant_id: '00000000-0000-4000-8000-000000000001',
    user_id: '00000000-0000-4000-8000-000000000002',
    provider: 'openai',
    provider_name: 'openai',
    model,
    credentialId: '00000000-0000-4000-8000-000000000003',
    apiKey: 'must-not-be-persisted',
    baseURL: null,
    maxTokens: null,
    ignored_models: [],
  }
}

describe('PersistentAIWorkloadResolver', () => {
  it('carries an explicit tenant and employee through headless Research resolution', async () => {
    const execution = { ...runtime('research-model'), user_id: null }
    const resolveRuntime = vi.fn().mockResolvedValue(execution)
    const resolver = new PersistentAIWorkloadResolver(
      {} as never,
      { resolveRuntime, resolveNamedWorkload: vi.fn() },
      { get: vi.fn().mockResolvedValue({ value: { mode: 'legacy', catalog_version: 1 } }) },
      { decide: vi.fn().mockResolvedValue({ model: null, source: 'workload_binding', tier: 'primary' }) }
    )

    await resolver.resolve({
      workload: 'agent.relationship_research',
      userId: null,
      tenantId: 'tenant-1',
      agentId: 'agent-1',
      requestId: 'dispatch:dispatch-1',
      legacyRuntimeKey: 'canonical_agent.relationship_research',
    })
    expect(resolveRuntime).toHaveBeenCalledWith(expect.objectContaining({
      userId: null, tenantId: 'tenant-1', agentId: 'agent-1',
      runtimeKey: 'canonical_agent.relationship_research',
    }))
    await expect(resolver.resolve({
      workload: 'agent.relationship_research', userId: null, tenantId: 'tenant-1',
    })).rejects.toThrow('tenant, AI employee, and request')
  })


  it('carries metadata mode through both shadow candidates without changing policy or safe parity', async () => {
    const { apiKey: _secret, ...execution } = runtime('profile-model')
    const execute = vi.fn().mockResolvedValue(undefined)
    const values = vi.fn().mockReturnValue({ execute })
    const resolveRuntime = vi.fn().mockResolvedValue(execution)
    const resolveNamedWorkload = vi.fn().mockResolvedValue({ execution, metadata: {
      contract_version: 1, catalog_version: '2026-07-18.v1', workload: 'chat.utility',
      runtime_key: 'canonical_agent.chat', tenant_id: execution.tenant_id, user_id: execution.user_id,
      provider: execution.provider, provider_name: execution.provider_name, model: execution.model,
      credential_alias: execution.credentialId, source: execution.source, max_tokens: execution.maxTokens,
      ignored_models: [],
    } })
    const resolver = new PersistentAIWorkloadResolver(
      { insertInto: vi.fn().mockReturnValue({ values }) } as never,
      { resolveRuntime, resolveNamedWorkload },
      { get: vi.fn().mockResolvedValue({ value: { mode: 'shadow', catalog_version: 1 } }) }
    )
    const result = await resolver.resolve({ workload: 'chat.utility', userId: execution.user_id,
      tenantId: execution.tenant_id, legacyRuntimeKey: 'canonical_agent.chat', credentialMode: 'metadata' })
    expect(result.execution).toEqual(execution)
    expect(Object.hasOwn(result.execution, 'apiKey')).toBe(false)
    expect(resolveRuntime).toHaveBeenCalledWith(expect.objectContaining({ credentialMode: 'metadata' }))
    expect(resolveNamedWorkload).toHaveBeenCalledWith(expect.objectContaining({ workload: 'chat.utility', credentialMode: 'metadata' }))
    expect(values).toHaveBeenCalledWith(expect.objectContaining({ parity: 'exact', rollout_mode: 'shadow', legacy_credential_id: execution.credentialId }))
  })
  it('defaults invalid persisted state to shadow', () => {
    expect(normalizeAIWorkloadRolloutSetting({ mode: 'surprise' })).toMatchObject({
      mode: 'shadow',
    })
  })

  it('serves legacy in shadow and records only safe metadata', async () => {
    const execute = vi.fn().mockResolvedValue(undefined)
    const values = vi.fn().mockReturnValue({ execute })
    const db = { insertInto: vi.fn().mockReturnValue({ values }) }
    const legacy = runtime('legacy-model')
    const canonical = runtime('canonical-model')
    const resolver = new PersistentAIWorkloadResolver(
      db as never,
      {
        resolveRuntime: vi.fn().mockResolvedValue(legacy),
        resolveNamedWorkload: vi.fn().mockResolvedValue({
          execution: canonical,
          metadata: {
            contract_version: 1,
            catalog_version: '2026-07-18.v1',
            workload: 'chat.primary',
            runtime_key: 'canonical_agent.chat',
            tenant_id: canonical.tenant_id,
            user_id: canonical.user_id,
            provider: canonical.provider,
            provider_name: canonical.provider_name,
            model: canonical.model,
            credential_alias: canonical.credentialId,
            source: canonical.source,
            max_tokens: canonical.maxTokens,
            ignored_models: [],
          },
        }),
      },
      { get: vi.fn().mockResolvedValue({ value: { mode: 'shadow', catalog_version: 1 } }) }
    )

    const result = await resolver.resolve({
      workload: 'chat.primary',
      userId: legacy.user_id,
      tenantId: legacy.tenant_id,
    })

    expect(result.execution.model).toBe('legacy-model')
    const persisted = values.mock.calls[0]?.[0]
    expect(persisted).toMatchObject({
      parity: 'model_mismatch',
      legacy_model: 'legacy-model',
      canonical_model: 'canonical-model',
    })
    expect(JSON.stringify(persisted)).not.toContain('must-not-be-persisted')
  })

  it('asks for the workload setting, not the shared default, when the caller names no key', async () => {
    const resolveRuntime = vi.fn().mockResolvedValue(runtime('legacy-model'))
    const resolver = new PersistentAIWorkloadResolver(
      {} as never,
      { resolveRuntime, resolveNamedWorkload: vi.fn() },
      { get: vi.fn().mockResolvedValue({ value: { mode: 'legacy', catalog_version: 1 } }) }
    )

    await resolver.resolve({
      workload: 'chat.title',
      userId: '00000000-0000-4000-8000-000000000002',
      tenantId: '00000000-0000-4000-8000-000000000001',
    })

    expect(resolveRuntime).toHaveBeenCalledWith(
      expect.objectContaining({ runtimeKey: 'chat.title', overrideModel: null })
    )
  })

  it('still shows the runtime resolver a caller candidate the policy could not use', async () => {
    // The resolver is what records a retired model id in `ignored_models`. Swallowing the caller's
    // value at the policy boundary would resolve identically and lose that signal entirely.
    const resolveRuntime = vi.fn().mockResolvedValue(runtime('legacy-model'))
    const resolver = new PersistentAIWorkloadResolver(
      {} as never,
      { resolveRuntime, resolveNamedWorkload: vi.fn() },
      { get: vi.fn().mockResolvedValue({ value: { mode: 'legacy', catalog_version: 1 } }) }
    )

    await resolver.resolve({
      workload: 'chat.title',
      userId: '00000000-0000-4000-8000-000000000002',
      tenantId: '00000000-0000-4000-8000-000000000001',
      overrideModel: 'gpt-4o-mini',
    })

    expect(resolveRuntime).toHaveBeenCalledWith(
      expect.objectContaining({ overrideModel: 'gpt-4o-mini' })
    )
  })
})
