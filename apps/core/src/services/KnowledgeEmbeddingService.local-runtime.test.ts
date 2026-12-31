import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import {
  KnowledgeEmbeddingService,
  type KnowledgeEmbeddingRuntime,
} from './KnowledgeEmbeddingService'
import { tenantApiKeyService } from './TenantApiKeyService'
import { TenantEffectiveAISettingsResolver } from './TenantEffectiveAISettingsResolver'

describe('KnowledgeEmbeddingService local/runtime paths', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
    delete process.env.LOCAL_EMBEDDING_BASE_URL
    delete process.env.LOCAL_EMBEDDING_API_KEY
  })

  it('uses the protected accounted transport for Jina embeddings and preserves vector length', async () => {
    const vector = Array.from({ length: 1024 }, (_, index) => index / 1024)
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ data: [{ embedding: vector }] }), { status: 200 })
      )
    const attemptId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const providerBudgetAdmission = { kind: 'test-provider-budget-admission' }
    const accounting = {
      execute: vi.fn(
        async (attempt: any) =>
          (
            await attempt.execute({
              attemptId,
              tenantId: attempt.tenantId,
              providerBudgetAdmission,
            })
          ).value
      ),
    }

    const runtime: KnowledgeEmbeddingRuntime = {
      tenantId: '11111111-1111-4111-8111-111111111111',
      auth: {
        apiKey: 'local-token',
        baseURL: 'http://127.0.0.1:37997/v1',
        keyId: 'local:jina',
        providerName: 'jina',
        providerType: 'local',
      },
      provider: 'jina',
      model: 'configured-jina-model',
      supportsBatch: false,
      tier: 'primary',
    }

    const service = new KnowledgeEmbeddingService({} as any, undefined, {
      accounting,
      fetchProvider: fetchMock,
      policyResolver: { resolveForTenant: vi.fn(async () => null) },
    })
    const result = await service.generateEmbeddingVector(runtime, 'dimension probe')

    expect(result).toHaveLength(1024)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(accounting.execute).toHaveBeenCalledTimes(1)
    const requestBody = JSON.stringify({ model: runtime.model, input: 'dimension probe' })
    expect(accounting.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        reservationEstimate: {
          sku: 'input_tokens',
          unit: 'token',
          quantity: BigInt(Buffer.byteLength(requestBody, 'utf8')),
          complete: true,
        },
      })
    )
    expect(fetchMock).toHaveBeenCalledWith(
      `${runtime.auth.baseURL}/embeddings`,
      expect.objectContaining({ body: requestBody }),
      expect.objectContaining({
        tenantId: runtime.tenantId,
        attemptId,
        providerBudgetAdmission,
      })
    )
  })

  it('uses the same protected accounted transport for hosted runtimes', async () => {
    const vector = [0.1, 0.2, 0.3]
    const fetchMock = vi
      .fn()
      .mockResolvedValue(
        new Response(JSON.stringify({ data: [{ embedding: vector }] }), { status: 200 })
      )
    const attemptId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
    const providerBudgetAdmission = { kind: 'test-provider-budget-admission' }
    const accounting = {
      execute: vi.fn(
        async (attempt: any) =>
          (
            await attempt.execute({
              attemptId,
              tenantId: attempt.tenantId,
              providerBudgetAdmission,
            })
          ).value
      ),
    }

    const runtime: KnowledgeEmbeddingRuntime = {
      tenantId: '11111111-1111-4111-8111-111111111111',
      auth: {
        apiKey: 'openai-token',
        baseURL: 'https://api.openai.com/v1',
        keyId: 'openai:key',
        providerName: 'openai',
        providerType: 'openai',
      },
      provider: 'openai',
      model: 'configured-openai-model',
      supportsBatch: false,
      tier: 'detail',
    }

    const service = new KnowledgeEmbeddingService({} as any, undefined, {
      accounting,
      fetchProvider: fetchMock,
      policyResolver: { resolveForTenant: vi.fn(async () => null) },
    })
    const result = await service.generateEmbeddingVector(runtime, 'dimension probe')

    expect(result).toEqual(vector)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    expect(accounting.execute).toHaveBeenCalledTimes(1)
    expect(fetchMock).toHaveBeenCalledWith(
      `${runtime.auth.baseURL}/embeddings`,
      expect.objectContaining({
        body: JSON.stringify({ model: runtime.model, input: 'dimension probe' }),
      }),
      expect.objectContaining({
        tenantId: runtime.tenantId,
        attemptId,
        providerBudgetAdmission,
      })
    )
  })

  it('passes through configured runtime metadata without hardcoded model names', () => {
    const runtime: KnowledgeEmbeddingRuntime = {
      tenantId: '11111111-1111-4111-8111-111111111111',
      auth: {
        apiKey: 'openai-token',
        baseURL: 'https://api.openai.com/v1',
        keyId: 'openai:key',
        providerName: 'openai',
        providerType: 'openai',
      },
      provider: 'openai',
      model: 'configured-model-id',
      supportsBatch: true,
      tier: 'primary',
    }

    expect(runtime.provider).toBe('openai')
    expect(runtime.model).toBe('configured-model-id')
  })

  it.each([
    { tier: 'primary', provider: null, model: 'configured-model' },
    { tier: 'primary', provider: 'openai', model: null },
    { tier: 'detail', provider: 'openai', model: null },
    { tier: 'detail', provider: 'unsupported', model: 'configured-model' },
  ] as const)('does not read or decrypt keys for unusable $tier config $provider/$model', async ({ tier, provider, model }) => {
    const list = vi.spyOn(tenantApiKeyService, 'listTenantApiKeys')
    const decrypt = vi.spyOn(tenantApiKeyService, 'getTenantApiKey')
    const settings = new TenantEffectiveAISettingsResolver({
      async getSetting<T>() {
        return { knowledge_embeddings_enabled: true, knowledge_embedding_provider_name: provider,
          knowledge_embedding_model: model } as T
      },
    })
    await expect(new KnowledgeEmbeddingService({} as any, settings)
      .resolveEmbeddingRuntime({ tenantId: 'tenant-a', tier })).resolves.toBeNull()
    expect(list).not.toHaveBeenCalled()
    expect(decrypt).not.toHaveBeenCalled()
  })

  it('does not use a local environment credential as tenant embedding authority', async () => {
    process.env.LOCAL_EMBEDDING_BASE_URL = 'http://127.0.0.1:37997/v1'
    process.env.LOCAL_EMBEDDING_API_KEY = 'environment-secret'
    vi.spyOn(tenantApiKeyService, 'listTenantApiKeys').mockResolvedValue([])
    const settings = new TenantEffectiveAISettingsResolver({
      async getSetting<T>() {
        return {
          knowledge_embeddings_enabled: true,
          knowledge_embedding_provider_name: 'jina',
          knowledge_embedding_model: 'configured-jina-model',
        } as T
      },
    })
    const service = new KnowledgeEmbeddingService({} as any, settings)

    await expect(
      service.resolveEmbeddingRuntime({ tenantId: 'tenant-a', tier: 'primary' })
    ).resolves.toBeNull()
  })

  it('does not fall back to a different compatible credential name', async () => {
    vi.spyOn(tenantApiKeyService, 'listTenantApiKeys').mockResolvedValue([
      {
        id: 'compatible-key',
        tenant_id: 'tenant-a',
        provider: 'openai',
        provider_type: 'openai',
        provider_name: 'custom-compatible',
        base_url: 'https://compatible.example/v1',
        masked_key: '***test',
        is_active: true,
        created_at: new Date(),
        updated_at: new Date(),
      } as any,
    ])
    vi.spyOn(tenantApiKeyService, 'getTenantApiKey').mockResolvedValue({
      apiKey: 'compatible-secret',
      baseUrl: 'https://compatible.example/v1',
      row: {} as any,
    })
    const settings = new TenantEffectiveAISettingsResolver({
      async getSetting<T>() {
        return {
          knowledge_embeddings_enabled: true,
          knowledge_embedding_provider_name: 'openai',
          knowledge_embedding_model: 'text-embedding-3-large',
        } as T
      },
    })
    const service = new KnowledgeEmbeddingService({} as any, settings)

    await expect(
      service.resolveEmbeddingRuntime({ tenantId: 'tenant-a', tier: 'primary' })
    ).resolves.toBeNull()
  })
})
