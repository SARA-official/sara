import { beforeEach, describe, expect, it, vi } from 'vitest'

const store = vi.hoisted(() => ({
  profiles: {} as Record<string, Record<string, unknown>>,
  keys: {} as Record<string, { id: string }>,
  catalog: [] as Array<Record<string, unknown>>,
  updates: vi.fn(),
}))

vi.mock('../ai-runtime/profiles/RuntimeProfileService', async original => ({
  ...(await original<typeof import('../ai-runtime/profiles/RuntimeProfileService')>()),
  RuntimeProfileService: class {
    getProfileByKey = async (_tenant: string, key: string) => store.profiles[key] ?? null
    updateProfile = async (_tenant: string, id: string, patch: object, audit: object) => {
      store.updates(id, patch, audit)
      Object.assign(store.profiles[id]!, patch)
    }
  },
}))
vi.mock('../services/TenantApiKeyService', async original => ({
  ...(await original<typeof import('../services/TenantApiKeyService')>()),
  TenantApiKeyService: class { findActiveKeyForProvider = async (_tenant: string, provider: string) => store.keys[provider] ?? null },
}))
vi.mock('../services/ApiKeyService', async original => ({
  ...(await original<typeof import('../services/ApiKeyService')>()), listTenantCatalogModels: async () => store.catalog,
}))
vi.mock('../services/ModelCapabilityService', () => ({
  hydrateObservedModelCapability: async ({ capability }: { capability: unknown }) => ({ capability }),
}))

import { setOnboardingDefaultModel, setUnchosenDefaultModel } from './onboardingDefaultModel'

const seed = { provider: 'tokenplan', model: 'tokenplan/deepseek-v4.1-flash-1214', protocol: 'openai_chat_completions' }
const offered = (credential_id: string) => ({
  credential_id, selection_model: 'qwen3.8-max', id: 'qwen3.8-max', catalog_provider: 'qwen', catalog_verified: true, chat_available: true,
})
const choice = { tenantId: 't', userId: 'u', modelId: 'qwen3.8-max', effort: null, operationId: 'op', credentialId: 'mine' as string | null, previousModelId: null as string | null }
const models = () => Object.values(store.profiles).map(profile => profile.model)

beforeEach(() => {
  store.updates.mockClear()
  store.keys = { qwen: { id: 'mine' } }
  store.catalog = [offered('mine')]
  store.profiles = Object.fromEntries(['default.fast_chat', 'chat_preset.auto', 'chat_preset.fast'].map(key => [key, { id: key, profile_key: key, ...seed }]))
})

describe('the model chosen in setup', () => {
  it('becomes the model for chat and for background work', async () => {
    await setOnboardingDefaultModel(choice)
    expect(models()).toEqual(['qwen3.8-max', 'qwen3.8-max', 'qwen3.8-max'])
    expect(store.updates).toHaveBeenCalledWith('default.fast_chat', expect.objectContaining({ provider: 'qwen' }),
      { actorUserId: 'u', requestId: 'op', reason: 'onboarding_first_workspace_model' })
    store.updates.mockClear()
    await setOnboardingDefaultModel(choice)
    expect(store.updates).not.toHaveBeenCalled()
  })

  it('keeps "Fast" without thinking when a thinking level is chosen', async () => {
    await setOnboardingDefaultModel({ ...choice, effort: 'medium' })
    expect(store.profiles['chat_preset.auto']).toMatchObject({ model: 'qwen3.8-max', thinking_enabled: true })
    expect(store.profiles['chat_preset.fast']).toMatchObject({ model: 'qwen3.8-max', thinking_enabled: false, reasoning_enabled: false })
  })

  it('replaces the supplied model of a new hosted workspace, also when both run through the same new connection', async () => {
    await setUnchosenDefaultModel(choice)
    expect(models()).toEqual(['qwen3.8-max', 'qwen3.8-max', 'qwen3.8-max'])
    resetToSeed()
    store.keys.tokenplan = { id: 'mine' }
    await setUnchosenDefaultModel(choice)
    expect(models()).toEqual(['qwen3.8-max', 'qwen3.8-max', 'qwen3.8-max'])
  })

  it('follows a new choice after a failed try', async () => {
    for (const profile of Object.values(store.profiles)) Object.assign(profile, { provider: 'qwen', model: 'qwen3.8-flash' })
    await setUnchosenDefaultModel({ ...choice, previousModelId: 'qwen3.8-flash' })
    expect(models()).toEqual(['qwen3.8-max', 'qwen3.8-max', 'qwen3.8-max'])
  })

  it('leaves a chosen model and a model that already answers alone', async () => {
    Object.assign(store.profiles['default.fast_chat']!, { provider: 'qwen', model: 'qwen3.8-flash' })
    store.keys.tokenplan = { id: 'from-before' }
    await setUnchosenDefaultModel(choice)
    await setUnchosenDefaultModel({ ...choice, credentialId: null, previousModelId: 'qwen3.8-flash' })
    expect(store.updates).not.toHaveBeenCalled()
  })

  it('does not stop the first answer over a preset without a catalog row, but refuses a foreign connection', async () => {
    store.catalog = [offered('other')]
    await expect(setUnchosenDefaultModel(choice)).rejects.toMatchObject({ code: 'ONBOARDING_MODEL_UNAVAILABLE' })
    store.catalog = []
    await setUnchosenDefaultModel({ ...choice, credentialId: null })
    expect(store.updates).not.toHaveBeenCalled()
  })
})

function resetToSeed() {
  for (const profile of Object.values(store.profiles)) Object.assign(profile, seed)
}
