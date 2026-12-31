import { describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler,
  type CompiledQuery } from 'kysely'
import {
  AIModelRuntimeResolver,
  chooseAIModelRuntimeCandidate,
  isStaleAIModelId,
  normalizeAIModelCandidate,
  tenantCredentialAlias,
  toAIModelRuntimeReadiness,
  toSafeAIWorkloadResolutionMetadata,
} from './AIModelRuntimeResolver'
import { modelRuntimeCache } from '../ai-runtime/ModelRuntimeCache'
import * as credentialNotifier from './ProviderKeyIssueNotifier'
import { TenantApiKeyService } from './TenantApiKeyService'
import * as encryption from '../lib/encryption'
import * as adapterFlags from '../ai-runtime/gateway/adapterFeatureFlags'
import { detectProviderFromModel, type TenantCatalogModel } from './ApiKeyService'
import * as apiKeyService from './ApiKeyService'
import { buildChatModelSelection } from '../ai-runtime/capabilities/modelRegistry'

function usageDatabase(execute: (query: CompiledQuery) => Promise<{ rows: never[] }>) {
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({ executeQuery: execute }) as never
  return new Kysely<any>({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
    createIntrospector: db => new PostgresIntrospector(db), createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
}

describe('runtime credential usage bookkeeping', () => {
  it('coalesces same-key writes across resolvers for a minute while keeping credential reads fresh', async () => {
    const writes: CompiledQuery[] = []
    const db = usageDatabase(async query => { writes.push(query); return { rows: [] } })
    const clock = vi.spyOn(Date, 'now').mockReturnValue(100_000)
    const credentials = { findActiveKeyForProvider: vi.fn().mockResolvedValue({
      id: 'credential-a', provider_name: 'deepseek', provider_type: 'openai',
    }) }
    const first = new AIModelRuntimeResolver(db, {} as never, credentials as never)
    const second = new AIModelRuntimeResolver(db, {} as never, credentials as never)
    const input = { tenantId: 'tenant-a', userId: 'actor-a', overrideModel: 'deepseek-v4-flash',
      credentialMode: 'metadata' as const }
    const flush = (resolver: AIModelRuntimeResolver, tenant = 'tenant-a') =>
      (resolver as any).markApiKeyUsed(tenant, 'credential-a')
    try {
      await first.resolveRuntime(input)
      await flush(first)
      await second.resolveRuntime(input)
      await flush(second)
      expect(credentials.findActiveKeyForProvider).toHaveBeenCalledTimes(2)
      expect(writes).toHaveLength(1)
      expect(writes[0].parameters).toEqual(['tenant-a', 'credential-a'])
      await second.resolveRuntime({ ...input, tenantId: 'tenant-b' })
      await flush(second, 'tenant-b')
      expect(writes).toHaveLength(2)
      expect(writes[1].parameters).toEqual(['tenant-b', 'credential-a'])
      clock.mockReturnValue(160_000)
      await first.resolveRuntime(input)
      await flush(first)
      expect(writes).toHaveLength(3)
      expect(credentials.findActiveKeyForProvider).toHaveBeenCalledTimes(4)
    } finally { clock.mockRestore(); await db.destroy() }
  })

  it('shares an in-flight usage write and retries immediately after a failed write', async () => {
    let finish!: () => void
    const pending = new Promise<void>(resolve => { finish = resolve })
    const execute = vi.fn(async () => { await pending; throw new Error('usage write failed') })
    const db = usageDatabase(execute)
    const resolver = new AIModelRuntimeResolver(db, {} as never, {} as never)
    try {
      const first = (resolver as any).markApiKeyUsed('tenant-a', 'credential-a')
      const second = (resolver as any).markApiKeyUsed('tenant-a', 'credential-a')
      finish()
      expect((await Promise.allSettled([first, second])).map(result => result.status))
        .toEqual(['rejected', 'rejected'])
      expect(execute).toHaveBeenCalledTimes(1)
      execute.mockImplementationOnce(async () => ({ rows: [] } as never))
      await (resolver as any).markApiKeyUsed('tenant-a', 'credential-a')
      expect(execute).toHaveBeenCalledTimes(2)
    } finally { await db.destroy() }
  })
})

describe('AIModelRuntimeResolver model selection', () => {
  it('resolves a catalog-selected FOSS local model for every work, and only in a self-hosted installation', async () => {
    const protocol = 'openai_chat_completions'
    const credentialId = 'local-credential'
    const model = 'qwen3:0.6b'
    const baseURL = 'http://127.0.0.1:11434/v1'
    const { selectionModel } = buildChatModelSelection({ credentialId, provider: 'openai', protocol, nativeModel: model })
    const row = {
      id: model, label: model, selection_model: selectionModel, chat_available: true,
      credential_id: credentialId, chat_provider: 'openai', chat_protocol: protocol,
      credential_provider: 'openai', provider_type: 'openai', provider_base_url: baseURL,
      pricing: { state: 'unknown', message: 'No price for a local model' },
    } satisfies Partial<TenantCatalogModel>
    const db = usageDatabase(async query => ({ rows: query.sql.startsWith('select') ? [{
      id: credentialId, provider_name: 'openai', provider_type: 'openai', base_url: baseURL, auth_mode: 'none',
    }] as never[] : [] }))
    const catalog = vi.spyOn(apiKeyService, 'listTenantCatalogModels')
      .mockResolvedValue([row as TenantCatalogModel])
    const resolver = new AIModelRuntimeResolver(db, {} as never, undefined, { getSetting: vi.fn() })
    const input = { tenantId: 'tenant-a', userId: 'actor-a', overrideModel: selectionModel }
    vi.stubEnv('SARA_DEPLOYMENT_MODE', 'foss')
    try {
      await expect(resolver.resolveRuntime({ ...input, credentialMode: 'transport' })).resolves.toMatchObject({
        model, selection_model: selectionModel, apiKey: null, approvedEndpointMode: 'local', baseURL,
      })
      // Decided 2026-12-30: also for notes, mail and the like. Their key is the model's selection id, never a secret.
      await expect(resolver.resolveRuntime(input)).resolves.toMatchObject({
        model, selection_model: selectionModel, apiKey: selectionModel, approvedEndpointMode: 'local', baseURL,
      })
      vi.stubEnv('SARA_DEPLOYMENT_MODE', 'saas')
      for (const credentialMode of [undefined, 'transport', 'metadata'] as const) {
        await expect(resolver.resolveRuntime({ ...input, credentialMode })).rejects.toMatchObject({ code: 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING' })
      }
    } finally {
      vi.unstubAllEnvs()
      catalog.mockRestore()
      await db.destroy()
    }
  })

  it('checks the authenticated tenant/agent profile and adapter gates before advertising a model', async () => {
    const runtimeProfiles = {
      resolve: vi.fn().mockResolvedValue({
        profile: {
          model: 'deepseek-v4-flash',
          reasoning_enabled: false,
          thinking_enabled: false,
          // A resolved profile always carries runtime_flags; rebinding reads context_budget from it.
          runtime_flags: {},
        },
        capability: {},
        warnings: [],
        resolution_trace: ['tenant-approved'],
      }),
    }
    const adapterGate = vi
      .spyOn(adapterFlags, 'assertProviderAdapterEnabled')
      .mockImplementation(({ profile }) => {
        if (profile.capability.provider === 'qwen') throw new Error('adapter disabled')
      })
    const resolver = new AIModelRuntimeResolver(
      {} as never,
      runtimeProfiles as never,
      {
        findActiveKeyForProvider: vi.fn().mockResolvedValue({ id: 'credential' }),
      } as never
    )
    try {
      const choices = await resolver.listAvailableChatModels('tenant-1', 'user-1', 'agent-1')
      expect(runtimeProfiles.resolve).toHaveBeenCalledWith({
        tenantId: 'tenant-1',
        userId: 'user-1',
        agentId: 'agent-1',
        runtimeKey: 'canonical_agent.chat',
      })
      expect(choices.some((choice) => choice.provider === 'qwen')).toBe(false)
      expect(choices.some((choice) => choice.provider === 'deepseek')).toBe(true)
      expect(adapterGate).toHaveBeenCalledWith(
        expect.objectContaining({
          hasTools: true,
          profile: expect.objectContaining({ resolution_trace: ['tenant-approved'] }),
        })
      )
    } finally {
      adapterGate.mockRestore()
    }
  })
  it('offers only current tool models with this tenant’s real active provider credential and leaks no credential fields', async () => {
    const tenantApiKeys = {
      findActiveKeyForProvider: vi.fn(async (tenant: string, provider: string) =>
        tenant === 'tenant-one' && provider === 'deepseek'
          ? { id: 'credential-1', key_encrypted: 'secret' }
          : null
      ),
    }
    const resolver = new AIModelRuntimeResolver(
      {} as never,
      { resolve: vi.fn() } as never,
      tenantApiKeys as never
    )
    const first = await resolver.listAvailableChatModels('tenant-one')
    const second = await resolver.listAvailableChatModels('tenant-two')
    expect(first.length).toBeGreaterThan(0)
    expect(first.every((choice) => choice.provider === 'deepseek')).toBe(true)
    expect(
      first.every((choice) => Object.keys(choice).sort().join(',') === 'label,model,provider')
    ).toBe(true)
    expect(first.some((choice) => isStaleAIModelId(choice.model))).toBe(false)
    expect(second).toEqual([])
    expect(JSON.stringify(first)).not.toContain('secret')
    expect(tenantApiKeys.findActiveKeyForProvider).toHaveBeenCalledWith('tenant-two', 'deepseek')
  })

  it('omits plaintext only for explicit metadata resolution and keeps default decryption', async () => {
    const decrypt = vi.spyOn(encryption, 'decryptApiKeyAsync').mockResolvedValue('inert-plaintext')
    const runtimeProfiles = { resolve: vi.fn().mockResolvedValue({
      profile: { model: 'deepseek-v4-flash', provider: 'deepseek' },
    }) }
    const tenantApiKeys = { findActiveKeyForProvider: vi.fn().mockResolvedValue({
      id: 'credential-a', provider_type: 'openai', provider_name: 'deepseek',
      key_encrypted: 'encrypted-value', key_iv: 'iv', key_salt: 'salt', key_tag: 'tag', key_version: 1,
    }) }
    const resolver = new AIModelRuntimeResolver({} as never, runtimeProfiles as never, tenantApiKeys as never)
    const input = { tenantId: 'tenant-a', userId: 'user-a', runtimeKey: 'canonical_agent.chat' }
    try {
      const metadata = await resolver.resolveRuntime({ ...input, credentialMode: 'metadata' })
      expect(metadata).toMatchObject({ tenant_id: 'tenant-a', user_id: 'user-a', credentialId: 'credential-a', model: 'deepseek-v4-flash' })
      expect(Object.hasOwn(metadata, 'apiKey')).toBe(false)
      expect(JSON.stringify(metadata)).not.toMatch(/encrypted-value|inert-plaintext|key_encrypted|key_iv|key_salt|key_tag/)
      expect(decrypt).not.toHaveBeenCalled()
      expect(tenantApiKeys.findActiveKeyForProvider).toHaveBeenCalledWith('tenant-a', 'deepseek')
      const plaintext = await resolver.resolveRuntime(input)
      expect(plaintext.apiKey).toBe('inert-plaintext')
      expect(decrypt).toHaveBeenCalledOnce()
      const corrupt = new Error('inert corrupt encrypted credential')
      decrypt.mockImplementationOnce(() => { throw corrupt })
      await expect(resolver.resolveRuntime(input)).rejects.toBe(corrupt)
      tenantApiKeys.findActiveKeyForProvider.mockResolvedValueOnce(null)
      await expect(resolver.resolveRuntime({ ...input, credentialMode: 'metadata' })).rejects.toMatchObject({ code: 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING' })
      expect(decrypt).toHaveBeenCalledTimes(2)
    } finally { decrypt.mockRestore() }
  })
  it('uses the settings standard model by default', () => {
    const choice = chooseAIModelRuntimeCandidate({
      standardModel: 'deepseek-v4-flash',
      environmentModel: 'deepseek-chat',
    })

    expect(choice.model).toBe('deepseek-v4-flash')
    expect(choice.source).toBe('settings_standard')
  })

  it('allows explicit scoped overrides when they are current model ids', () => {
    const choice = chooseAIModelRuntimeCandidate({
      overrideModel: 'glm-4.5',
      standardModel: 'deepseek-v4-flash',
    })

    expect(choice.model).toBe('glm-4.5')
    expect(choice.source).toBe('operation_override')
  })

  it('does not select a profile fallback for a stale explicit override', () => {
    const choice = chooseAIModelRuntimeCandidate({
      overrideModel: 'gpt-4o-mini',
      standardModel: 'deepseek-v4-flash',
    })

    expect(choice.model).toBeNull()
    expect(choice.source).toBeNull()
    expect(choice.ignored_models).toEqual([
      {
        source: 'override',
        model: 'gpt-4o-mini',
        reason: 'stale_historical_model_id',
      },
    ])
  })

  it('rejects a stale explicit override before profile or credential lookup', async () => {
    const runtimeProfiles = { resolve: vi.fn() }
    const tenantApiKeys = { findActiveKeyForProvider: vi.fn() }
    const resolver = new AIModelRuntimeResolver(
      {} as never,
      runtimeProfiles as never,
      tenantApiKeys as never
    )

    await expect(
      resolver.resolveRuntime({
        tenantId: 'tenant-1',
        userId: 'user-1',
        overrideModel: 'gpt-4o-mini',
      })
    ).rejects.toMatchObject({
      code: 'AI_RUNTIME_STALE_MODEL_OVERRIDE',
      reason: 'stale_historical_model_id',
      model: 'gpt-4o-mini',
      provider: 'openai',
      message: 'The explicitly selected AI model is unavailable because its model ID is retired.',
    })

    expect(runtimeProfiles.resolve).not.toHaveBeenCalled()
    expect(tenantApiKeys.findActiveKeyForProvider).not.toHaveBeenCalled()
  })

  it('uses a current explicit override without resolving the profile', async () => {
    const runtimeProfiles = { resolve: vi.fn() }
    const tenantApiKeys = { findActiveKeyForProvider: vi.fn().mockResolvedValue(null) }
    const resolver = new AIModelRuntimeResolver(
      {} as never,
      runtimeProfiles as never,
      tenantApiKeys as never
    )

    await expect(
      resolver.resolveRuntime({
        tenantId: 'tenant-1',
        userId: 'user-1',
        overrideModel: 'gpt-5.4-mini',
      })
    ).rejects.toMatchObject({
      code: 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING',
      model: 'gpt-5.4-mini',
      provider: 'openai',
    })

    expect(runtimeProfiles.resolve).not.toHaveBeenCalled()
    expect(tenantApiKeys.findActiveKeyForProvider).toHaveBeenCalledWith('tenant-1', 'openai')
  })

  it('only uses environment fallback when explicitly allowed', () => {
    expect(
      chooseAIModelRuntimeCandidate({
        environmentModel: 'deepseek-v4-flash',
        allowEnvironmentFallback: false,
      }).model
    ).toBeNull()

    const choice = chooseAIModelRuntimeCandidate({
      environmentModel: 'deepseek-v4-flash',
      allowEnvironmentFallback: true,
    })

    expect(choice.model).toBe('deepseek-v4-flash')
    expect(choice.source).toBe('environment_fallback')
  })

  it('filters known stale model ids', () => {
    expect(isStaleAIModelId('claude-3-5-sonnet-20241022')).toBe(true)
    expect(isStaleAIModelId('gpt-4o-mini')).toBe(true)
    expect(isStaleAIModelId('deepseek-chat')).toBe(true)
    expect(normalizeAIModelCandidate('deepseek-v4-flash')).toBe('deepseek-v4-flash')
    expect(normalizeAIModelCandidate('gpt-4.1-mini')).toBeNull()
  })

  it('uses the selected tenant key row id as a non-secret credential alias', () => {
    expect(tenantCredentialAlias({ id: '94c44376-c3fc-41b9-9514-09acbd5832a4' })).toBe(
      '94c44376-c3fc-41b9-9514-09acbd5832a4'
    )
  })

  it('reports the resolved model and matching tenant credential without secret fields', async () => {
    const runtimeProfiles = {
      resolve: vi.fn().mockResolvedValue({
        profile: { model: 'deepseek-v4-flash', provider: 'deepseek' },
      }),
    }
    const tenantApiKeys = {
      findActiveKeyForProvider: vi.fn().mockResolvedValue({
        id: 'credential-1',
        key_encrypted: 'must-not-leak',
      }),
    }
    const resolver = new AIModelRuntimeResolver(
      {} as never,
      runtimeProfiles as never,
      tenantApiKeys as never
    )

    const readiness = await resolver.getReadiness({
      tenantId: 'tenant-1',
      userId: 'user-1',
      runtimeKey: 'canonical_agent.chat',
    })

    expect(runtimeProfiles.resolve).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      userId: 'user-1',
      runtimeKey: 'canonical_agent.chat',
    })
    expect(tenantApiKeys.findActiveKeyForProvider).toHaveBeenCalledWith('tenant-1', 'deepseek')
    expect(readiness).toEqual({
      ready: true,
      status: 'ready',
      code: null,
      model: 'deepseek-v4-flash',
      provider: 'deepseek',
      credential_configured: true,
    })
    expect(JSON.stringify(readiness)).not.toMatch(/credential-1|must-not-leak|apiKey|baseURL/)
  })

  it('reports a stable missing-provider-credential readiness code', async () => {
    const runtimeProfiles = {
      resolve: vi.fn().mockResolvedValue({
        profile: { model: 'deepseek-v4-flash', provider: 'deepseek' },
      }),
    }
    const tenantApiKeys = { findActiveKeyForProvider: vi.fn().mockResolvedValue(null) }
    const resolver = new AIModelRuntimeResolver(
      {} as never,
      runtimeProfiles as never,
      tenantApiKeys as never
    )

    await expect(
      resolver.getReadiness({
        tenantId: 'tenant-1',
        userId: 'user-1',
        runtimeKey: 'canonical_agent.chat',
      })
    ).resolves.toEqual({
      ready: false,
      status: 'provider_credential_missing',
      code: 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING',
      model: 'deepseek-v4-flash',
      provider: 'deepseek',
      credential_configured: false,
    })

    await expect(
      resolver.resolveRuntime({
        tenantId: 'tenant-1',
        userId: 'user-1',
        runtimeKey: 'canonical_agent.chat',
      })
    ).rejects.toMatchObject({
      code: 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING',
      model: 'deepseek-v4-flash',
      provider: 'deepseek',
    })
    expect(runtimeProfiles.resolve).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'tenant-1',
        userId: 'user-1',
        runtimeKey: 'canonical_agent.chat',
      })
    )
    expect(tenantApiKeys.findActiveKeyForProvider).toHaveBeenCalledWith('tenant-1', 'deepseek')
  })

  it('resolves a headless employee profile only within its explicit tenant', async () => {
    const runtimeProfiles = {
      resolve: vi.fn().mockResolvedValue({
        profile: { model: 'gpt-5', provider: 'openai' },
      }),
    }
    const tenantApiKeys = { findActiveKeyForProvider: vi.fn().mockResolvedValue(null) }
    const resolver = new AIModelRuntimeResolver(
      {
        selectFrom: vi.fn(() => {
          throw new Error('unexpected user lookup')
        }),
      } as never,
      runtimeProfiles as never,
      tenantApiKeys as never
    )

    await expect(
      resolver.resolveCredentialForModel({
        userId: null,
        tenantId: 'tenant-1',
        agentId: 'agent-1',
        model: 'gpt-5',
      })
    ).rejects.toMatchObject({ code: 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING' })
    expect(tenantApiKeys.findActiveKeyForProvider).toHaveBeenCalledWith('tenant-1', 'openai')

    await expect(
      resolver.resolveRuntime({
        userId: null,
        tenantId: 'tenant-1',
        agentId: 'agent-1',
        runtimeKey: 'canonical_agent.relationship_research',
      })
    ).rejects.toMatchObject({ code: 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING' })
    expect(runtimeProfiles.resolve).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      userId: undefined,
      agentId: 'agent-1',
      runtimeKey: 'canonical_agent.relationship_research',
    })
    await expect(
      resolver.resolveRuntime({
        userId: null,
        tenantId: 'tenant-1',
        runtimeKey: 'canonical_agent.relationship_research',
      })
    ).rejects.toThrow('explicit tenant and AI employee')
  })

  it('does not query credentials when no usable model resolves', async () => {
    const tenantApiKeys = { findActiveKeyForProvider: vi.fn() }
    const resolver = new AIModelRuntimeResolver(
      {} as never,
      { resolve: vi.fn().mockResolvedValue({ profile: { model: '', provider: '' } }) } as never,
      tenantApiKeys as never
    )

    await expect(
      resolver.getReadiness({ tenantId: 'tenant-1', userId: 'user-1' })
    ).resolves.toEqual({
      ready: false,
      status: 'model_not_configured',
      code: 'AI_RUNTIME_MODEL_NOT_CONFIGURED',
      model: null,
      provider: null,
      credential_configured: false,
    })
    expect(tenantApiKeys.findActiveKeyForProvider).not.toHaveBeenCalled()
  })

  it('exposes only a safe unavailable-model descriptor for a stale selected profile model', async () => {
    const runtimeProfiles = {
      resolve: vi.fn().mockResolvedValue({
        profile: { model: 'gpt-4o-mini', provider: 'openai' },
      }),
    }
    const tenantApiKeys = { findActiveKeyForProvider: vi.fn() }
    const resolver = new AIModelRuntimeResolver(
      {} as never,
      runtimeProfiles as never,
      tenantApiKeys as never
    )

    await expect(
      resolver.getReadiness({ tenantId: 'tenant-1', userId: 'user-1' })
    ).resolves.toEqual({
      ready: false,
      status: 'model_not_configured',
      code: 'AI_RUNTIME_MODEL_NOT_CONFIGURED',
      model: null,
      provider: null,
      credential_configured: false,
      unavailable_model: {
        model: 'gpt-4o-mini',
        reason: 'stale_historical_model_id',
      },
    })
    expect(tenantApiKeys.findActiveKeyForProvider).not.toHaveBeenCalled()
  })

  it('keeps the public readiness DTO secret-free even when given a credential row', () => {
    const readiness = toAIModelRuntimeReadiness({
      model: 'gpt-5.4-mini',
      provider: 'openai',
      credential: { id: 'credential-secret-adjacent-id' },
    })

    expect(readiness.ready).toBe(true)
    expect(JSON.stringify(readiness)).not.toContain('credential-secret-adjacent-id')
  })

  it('creates shadow-safe workload metadata without credentials or provider URLs', () => {
    const metadata = toSafeAIWorkloadResolutionMetadata({
      workload: 'chat.primary',
      runtimeKey: 'canonical_agent.chat',
      runtime: {
        source: 'settings_standard',
        tenant_id: 'tenant-1',
        user_id: 'user-1',
        provider: 'openai',
        provider_name: 'openai',
        model: 'gpt-5.4-mini',
        credentialId: 'credential-1',
        apiKey: 'must-not-leak',
        baseURL: 'https://internal-provider.example/v1',
        maxTokens: 600,
        ignored_models: [],
      },
    })

    expect(metadata).toMatchObject({
      contract_version: 1,
      workload: 'chat.primary',
      runtime_key: 'canonical_agent.chat',
      credential_alias: 'credential-1',
      max_tokens: 600,
    })
    expect(JSON.stringify(metadata)).not.toContain('must-not-leak')
    expect(JSON.stringify(metadata)).not.toContain('internal-provider.example')
  })

  it('maps a named workload to its governed runtime key and default token bound', async () => {
    const resolver = new AIModelRuntimeResolver({} as never)
    const resolveRuntime = vi.spyOn(resolver, 'resolveRuntime').mockResolvedValue({
      source: 'settings_standard',
      tenant_id: 'tenant-1',
      user_id: 'user-1',
      provider: 'openai',
      provider_name: 'openai',
      model: 'gpt-5.4-mini',
      credentialId: 'credential-1',
      apiKey: 'secret',
      baseURL: null,
      maxTokens: 600,
      ignored_models: [],
    })

    const result = await resolver.resolveNamedWorkload({
      workload: 'chat.utility',
      userId: 'user-1',
      tenantId: 'tenant-1',
    })

    expect(resolveRuntime).toHaveBeenCalledWith(
      expect.objectContaining({
        runtimeKey: 'canonical_agent.chat',
        maxTokens: 600,
      })
    )
    expect(result.metadata.workload).toBe('chat.utility')
    expect(result.execution.apiKey).toBe('secret')
    expect(JSON.stringify(result.metadata)).not.toContain('secret')
  })

  it('rejects model overrides where the workload policy forbids them', async () => {
    const resolver = new AIModelRuntimeResolver({} as never)
    const resolveRuntime = vi.spyOn(resolver, 'resolveRuntime')

    await expect(
      resolver.resolveNamedWorkload({
        workload: 'chat.primary',
        userId: 'user-1',
        overrideModel: 'gpt-5.4-mini',
      })
    ).rejects.toMatchObject({ code: 'AI_WORKLOAD_MODEL_OVERRIDE_FORBIDDEN' })
    expect(resolveRuntime).not.toHaveBeenCalled()
  })
})

/**
 * End-to-end at the unit level: the runtime profile the settings UI persists
 * for GLM carries the registry provider key 'zai', while the credential in the
 * field is named 'zhipu'. These run the real TenantApiKeyService lookup rather
 * than a mock of it, because the mismatch lived between the two services and a
 * mocked lookup is exactly what hid it.
 */
describe('resolving a GLM credential across the zai/zhipu name change', () => {
  function fakeKeyDb(rows: Array<Record<string, unknown>>) {
    const matches = (row: any, filters: Array<[string, string, unknown]>) =>
      filters.every(([column, op, value]) =>
        op === 'in' ? (value as unknown[]).includes(row[column]) : row[column] === value
      )
    return {
      selectFrom() {
        const filters: Array<[string, string, unknown]> = []
        const builder: any = {
          selectAll: () => builder,
          where: (column: string, op: string, value: unknown) => {
            filters.push([column, op, value])
            return builder
          },
          orderBy: () => builder,
          executeTakeFirst: async () => rows.find((row) => matches(row, filters)),
          execute: async () => rows.filter((row) => matches(row, filters)),
        }
        return builder
      },
    }
  }

  function keyRow(providerName: string) {
    return {
      id: `key-${providerName}`,
      tenant_id: 'tenant-1',
      provider_name: providerName,
      provider_type: 'openai',
      base_url: 'https://api.z.ai/api/paas/v4/',
      is_active: true,
      created_at: '2026-02-04T23:35:02.828Z',
    }
  }

  async function readinessFor(profileProvider: string, storedName: string) {
    const runtimeProfiles = {
      resolve: vi.fn().mockResolvedValue({
        profile: { model: 'glm-4.5', provider: profileProvider },
      }),
    }
    const resolver = new AIModelRuntimeResolver(
      {} as never,
      runtimeProfiles as never,
      new TenantApiKeyService(fakeKeyDb([keyRow(storedName)]) as never)
    )
    return resolver.getReadiness({ tenantId: 'tenant-1', userId: 'user-1' })
  }

  // The regression itself. Before the fix this returned credential_configured
  // false and dispatch raised AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING, for a
  // workspace that held a working z.ai key the whole time.
  it('finds the legacy zhipu credential for a zai profile', async () => {
    expect(await readinessFor('zai', 'zhipu')).toMatchObject({
      ready: true,
      model: 'glm-4.5',
      provider: 'zai',
      credential_configured: true,
    })
  })

  it('still finds it once the row is renamed to zai', async () => {
    expect(await readinessFor('zai', 'zai')).toMatchObject({
      ready: true,
      credential_configured: true,
    })
  })

  // Profiles written before the registry normalised the key carry 'zhipu'.
  it('resolves either stored name for a legacy zhipu profile', async () => {
    expect(await readinessFor('zhipu', 'zhipu')).toMatchObject({ credential_configured: true })
    expect(await readinessFor('zhipu', 'zai')).toMatchObject({ credential_configured: true })
  })

  it('reports the credential missing when the workspace really has none', async () => {
    const runtimeProfiles = {
      resolve: vi.fn().mockResolvedValue({ profile: { model: 'glm-4.5', provider: 'zai' } }),
    }
    const resolver = new AIModelRuntimeResolver(
      {} as never,
      runtimeProfiles as never,
      new TenantApiKeyService(fakeKeyDb([keyRow('deepseek')]) as never)
    )

    expect(await resolver.getReadiness({ tenantId: 'tenant-1', userId: 'user-1' })).toMatchObject({
      ready: false,
      credential_configured: false,
    })
  })
})

describe('native TypeSafe credential purpose', () => {
  it.each(['canonical_agent.tool_intent_normalizer','lagebild.hint_judgment'])('refuses generic generation and preserves native credential purpose %s', async (runtimeKey) => {
    const tenantApiKeys = { findActiveKeyForProvider: vi.fn().mockResolvedValue({ id: 'native-credential', provider_type: 'typesafe', provider_name: 'typesafe' }) }
    const decrypt = vi.spyOn(encryption, 'decryptApiKeyAsync')
    const resolver = new AIModelRuntimeResolver({} as never, {} as never, tenantApiKeys as never)
    try {
      await expect(resolver.resolveRuntime({ tenantId: 'tenant-a', userId: 'actor-a', overrideModel: 'jev-latest', runtimeKey: 'canonical_agent.chat' })).rejects.toMatchObject({ code: 'AI_NATIVE_JUDGMENT_ONLY' })
      expect(tenantApiKeys.findActiveKeyForProvider).not.toHaveBeenCalled()
      expect(decrypt).not.toHaveBeenCalled()
      const result = await resolver.resolveRuntime({ tenantId: 'tenant-a', userId: 'actor-a', overrideModel: 'jev-latest', runtimeKey, nativeIntentEvaluation: true, credentialMode: 'metadata' })
      expect(result).toMatchObject({ tenant_id: 'tenant-a', credentialId: 'native-credential', provider: 'typesafe', provider_name: 'typesafe', model: 'jev-latest' })
      expect(tenantApiKeys.findActiveKeyForProvider).toHaveBeenCalledWith('tenant-a', 'typesafe')
      expect(decrypt).not.toHaveBeenCalled()
    } finally { decrypt.mockRestore() }
  })
})


describe('Token Plan runtime identity', () => {
  it('keeps the selected subscription identity when its validated stored credential is named qwen', async () => {
    const tenantApiKeys = {findActiveKeyForProvider:vi.fn(async()=>({id:'plan-key',provider_type:'openai',provider_name:'qwen',base_url:'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1'}))}
    const resolver = new AIModelRuntimeResolver({} as never, {resolve:vi.fn()} as never, tenantApiKeys as never)
    const result = await resolver.resolveRuntime({tenantId:'tenant-a',userId:'user-a',overrideModel:'tokenplan/deepseek-v4-pro',credentialMode:'metadata'})
    expect(result).toMatchObject({tenant_id:'tenant-a',provider:'openai',provider_name:'tokenplan',model:'tokenplan/deepseek-v4-pro',credentialId:'plan-key'})
    expect(tenantApiKeys.findActiveKeyForProvider).toHaveBeenCalledWith('tenant-a','tokenplan')
    expect(Object.hasOwn(result,'apiKey')).toBe(false)
    expect(detectProviderFromModel('deepseek-v4-pro')).toBe('deepseek')
    expect(detectProviderFromModel('glm-5.2')).toBe('zai')
    expect(detectProviderFromModel('qwen3.8-flash')).toBe('qwen')
  })
})


describe('canonical runtime cached credential authority', () => {
  it('validates the actual active row per hit, captures cold-row revision without another read and returns only runtime', async () => {
    let credential: any = { id: 'credential-a', tenant_id: 'tenant-a', provider: 'openai',
      provider_type: 'openai', provider_name: 'deepseek', base_url: 'https://api.deepseek.com/v1',
      key_encrypted: 'inert-ciphertext-one', key_iv: 'iv', key_salt: 'salt', key_tag: 'tag',
      key_version: null, key_last_four: '0001', is_active: true, last_used_at: null,
      created_at: '2026-10-24T00:00:00Z', updated_at: '2026-10-24T00:00:00Z' }
    const reads: Array<Array<[string, string, unknown]>> = []
    const db = { selectFrom: () => {
      const filters: Array<[string, string, unknown]> = []
      const query: any = { selectAll: () => query, orderBy: () => query,
        where: (column: string, op: string, value: unknown) => { filters.push([column, op, value]); return query },
        executeTakeFirst: async () => {
          reads.push(filters)
          return credential && filters.every(([column, op, value]) => op === 'in'
            ? (value as unknown[]).includes(credential[column]) : credential[column] === value)
            ? structuredClone(credential) : undefined
        },
        execute: async () => { reads.push(filters); return [] } }
      return query
    } }
    const saved = new Map<string, any>()
    const cache = vi.spyOn(modelRuntimeCache, 'read').mockImplementation(async (input: any) => {
      const key = JSON.stringify([input.domain, input.key])
      if (saved.has(key) && await input.valid(saved.get(key))) return structuredClone(saved.get(key))
      const value = await input.load(); saved.set(key, structuredClone(value)); return value
    })
    const notify = vi.spyOn(credentialNotifier, 'notifyMissingProviderCredential').mockResolvedValue(undefined)
    const resolver = new AIModelRuntimeResolver(db as never)
    const used = vi.spyOn(resolver as any, 'markApiKeyUsed').mockResolvedValue(undefined)
    const cold = vi.spyOn(resolver as any, 'resolveRuntimeUncached')
    const input = { tenantId: 'tenant-a', userId: 'actor-a', overrideModel: 'deepseek-v4-flash',
      credentialMode: 'metadata' as const }
    try {
      const first = await resolver.resolveRuntime(input)
      expect(first).toMatchObject({ model: 'deepseek-v4-flash', credentialId: 'credential-a', tenant_id: 'tenant-a' })
      expect(Object.keys(first)).not.toContain('runtime')
      expect(Object.keys(first)).not.toContain('credentialRevision')
      expect(JSON.stringify(first)).not.toContain('inert-ciphertext')
      expect(reads).toHaveLength(1)
      expect(cold).toHaveBeenCalledOnce()
      credential = { ...credential, last_used_at: new Date(), updated_at: new Date() }
      expect(await resolver.resolveRuntime(input)).toEqual(first)
      expect(cold).toHaveBeenCalledOnce()
      expect(reads.at(-1)).toEqual([['tenant_id', '=', 'tenant-a'], ['is_active', '=', true], ['provider_name', '=', 'deepseek']])
      credential = { ...credential, key_encrypted: 'inert-ciphertext-two', key_tag: 'rotated-tag' }
      expect(await resolver.resolveRuntime(input)).toEqual(first)
      expect(cold).toHaveBeenCalledTimes(2)
      credential = { ...credential, is_active: false }
      await expect(resolver.resolveRuntime(input)).rejects.toMatchObject({ code: 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING' })
      expect(notify).toHaveBeenCalledOnce()
    } finally { cache.mockRestore(); notify.mockRestore(); used.mockRestore(); cold.mockRestore() }
  })

  it('rechecks canonical provider selection so a new exact key replaces an active alias, while catalog selection stays ID-bound', async () => {
    const alias: any = { id: 'alias-key', tenant_id: 'tenant-a', provider_type: 'openai', provider_name: 'zhipu',
      is_active: true, key_encrypted: 'alias-secret', key_iv: 'iv', key_salt: 'salt', key_tag: 'alias-tag',
      key_version: null, last_used_at: null, updated_at: 'old' }
    const exact: any = { ...alias, id: 'exact-key', provider_name: 'zai', key_encrypted: 'exact-secret', key_tag: 'exact-tag' }
    const saved = new Map<string, any>()
    const cache = vi.spyOn(modelRuntimeCache, 'read').mockImplementation(async (input: any) => {
      const key = JSON.stringify([input.domain, input.key])
      if (saved.has(key) && await input.valid(saved.get(key))) return structuredClone(saved.get(key))
      const value = await input.load(); saved.set(key, structuredClone(value)); return value
    })
    const resolver = new AIModelRuntimeResolver({} as never)
    const used = vi.spyOn(resolver as any, 'markApiKeyUsed').mockResolvedValue(undefined)
    const selected = vi.spyOn(resolver as any, 'getApiKeyRowForProvider')
      .mockResolvedValueOnce(exact)
    const uncached = vi.spyOn(resolver as any, 'resolveRuntimeUncached').mockImplementation(async (_input: any, onCredential: any) => {
      const row = selected.mock.calls.length > 0 ? exact : alias
      onCredential(row, { kind: 'provider', providerName: 'zai' })
      return { tenant_id: 'tenant-a', user_id: 'actor-a', provider: 'openai', provider_name: 'zai',
        model: 'glm-5.2', credentialId: row.id, baseURL: null, maxTokens: null, ignored_models: [] }
    })
    const input = { tenantId: 'tenant-a', userId: 'actor-a', overrideModel: 'glm-5.2', credentialMode: 'metadata' as const }
    try {
      const first = await resolver.resolveRuntime(input)
      expect(first.credentialId).toBe('alias-key')
      expect(alias.is_active).toBe(true)

      const next = await resolver.resolveRuntime(input)
      expect(selected).toHaveBeenCalledWith('tenant-a', 'zai')
      expect(uncached).toHaveBeenCalledTimes(2)
      expect(next.credentialId).toBe('exact-key')

      const catalogResolver = new AIModelRuntimeResolver({} as never)
      const catalogUsed = vi.spyOn(catalogResolver as any, 'markApiKeyUsed').mockResolvedValue(undefined)
      const catalogRead = vi.spyOn(catalogResolver as any, 'readActiveCredential').mockResolvedValue(exact)
      const catalogUncached = vi.spyOn(catalogResolver as any, 'resolveRuntimeUncached').mockImplementation(async (_input: any, onCredential: any) => {
        onCredential(exact, { kind: 'catalog', credentialId: 'catalog-bound-key' })
        return { tenant_id: 'tenant-a', user_id: 'actor-a', provider: 'openai', provider_name: 'zai',
          model: 'glm-5.2', credentialId: 'catalog-bound-key', baseURL: null, maxTokens: null, ignored_models: [] }
      })
      try {
        await catalogResolver.resolveRuntime({ ...input, runtimeKey: 'catalog-bound-test' })
        await catalogResolver.resolveRuntime({ ...input, runtimeKey: 'catalog-bound-test' })
        expect(catalogRead).toHaveBeenCalledWith('tenant-a', 'catalog-bound-key')
        expect(catalogUncached).toHaveBeenCalledOnce()
      } finally { catalogRead.mockRestore(); catalogUsed.mockRestore(); catalogUncached.mockRestore() }
    } finally { cache.mockRestore(); selected.mockRestore(); used.mockRestore(); uncached.mockRestore() }
  })
})
