import { beforeEach, describe, expect, it, vi } from 'vitest'
import { runWithDatabaseTenantContext } from '../services/DatabaseTenantContext'
const mocks = vi.hoisted(() => ({ profile: vi.fn(), findKey: vi.fn(), getKey: vi.fn(), policy: vi.fn() }))
vi.mock('./profiles/RuntimeProfileResolver', () => ({ RuntimeProfileResolver: class { resolveEmbedding = mocks.profile } }))
vi.mock('../services/TenantApiKeyService', () => ({ TenantApiKeyService: class {
  findActiveKeyForProvider = mocks.findKey; getTenantApiKey = mocks.getKey
} }))
vi.mock('../services/ProviderEgressPolicyService', () => ({ ProviderEgressPolicyService: class { resolveForTenant = mocks.policy } }))
import { modelRuntimeAccessor } from './ModelRuntimeAccessor'
const input = { db: {} as any, tenantId: 'tenant-a', userId: 'actor-a', runtimeKey: 'prepared.embedding.query' as const,
  sourceType: 'prepared-retrieval', endpointPath: '/embeddings' as const }

describe('embedding access to the common model runtime resolvers', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.profile.mockResolvedValue({ profile: { provider: 'openai', model: 'text-embedding-test' } })
    mocks.findKey.mockResolvedValue({ id: 'credential-a', provider_name: 'openai', base_url: 'https://provider.example/v1/' })
    mocks.getKey.mockResolvedValue({ apiKey: 'test-only', baseUrl: 'https://provider.example/v1/',
      row: { is_active: true, provider_name: 'openai', base_url: 'https://provider.example/v1/' } })
    mocks.policy.mockResolvedValue(null)
  })

  it('preserves actor/workload binding and normalized endpoint using the canonical resolvers', async () => {
    const result = await modelRuntimeAccessor.resolveEmbedding(input)
    expect(result).toMatchObject({ provider: 'openai', model: 'text-embedding-test', baseUrl: 'https://provider.example/v1',
      credentialId: 'credential-a', actorUserId: 'actor-a', endpointPolicy: null })
    expect(mocks.profile).toHaveBeenCalledWith({ tenantId: 'tenant-a', userId: 'actor-a', runtimeKey: 'prepared.embedding.query', sourceType: 'prepared-retrieval' })
    expect(mocks.policy).toHaveBeenCalledWith('tenant-a', 'https://provider.example/v1/embeddings')
  })

  it('denies a mismatched authenticated tenant before profile or key lookup', async () => {
    await expect(runWithDatabaseTenantContext({ tenantId: 'tenant-b', userId: 'actor-b' }, () => modelRuntimeAccessor.resolveEmbedding(input))).rejects.toThrow('POLICY_TENANT_MISMATCH')
    expect(mocks.profile).not.toHaveBeenCalled()
    expect(mocks.findKey).not.toHaveBeenCalled()
  })

  it('retains the missing-credential failure without starting policy/egress', async () => {
    mocks.findKey.mockResolvedValueOnce(null)
    await expect(modelRuntimeAccessor.resolveEmbedding(input)).rejects.toThrow('EMBEDDING_PROVIDER_CREDENTIAL_MISSING')
    expect(mocks.getKey).not.toHaveBeenCalled(); expect(mocks.policy).not.toHaveBeenCalled()
  })

  it.each([
    { is_active: false, provider_name: 'openai', base_url: 'https://provider.example/v1/' },
    { is_active: true, provider_name: 'different', base_url: 'https://provider.example/v1/' },
    { is_active: true, provider_name: 'openai', base_url: 'https://changed.example/v1/' },
  ])('rejects credential rotation or deactivation between identity and decryption', async row => {
    mocks.getKey.mockResolvedValueOnce({ apiKey: 'test-only', baseUrl: row.base_url, row })
    await expect(modelRuntimeAccessor.resolveEmbedding(input)).rejects.toThrow('EMBEDDING_PROVIDER_CREDENTIAL_CHANGED')
    expect(mocks.policy).not.toHaveBeenCalled()
  })

  it('rechecks policy at each request boundary instead of trusting an earlier batch result', async () => {
    await modelRuntimeAccessor.resolveEmbedding(input)
    mocks.policy.mockResolvedValueOnce({ id: 'current-policy' })
    expect(await modelRuntimeAccessor.resolveEndpointPolicy({ db: input.db, tenantId: input.tenantId,
      endpoint: 'https://provider.example/v1/embeddings' })).toEqual({ id: 'current-policy' })
    expect(mocks.policy).toHaveBeenCalledTimes(2)
  })
})
