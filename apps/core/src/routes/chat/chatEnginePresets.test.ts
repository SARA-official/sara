import { describe, expect, it, vi, beforeEach } from 'vitest'
import { listChatProcedureSkills, resolveChatEnginePresetOverride, resolveChatSettings } from './chatEnginePresets'
import { KyselyCapabilityProcedureSkillStore } from '../../capabilities/CapabilityProcedureSkillService'
import { runtimeProfileService } from '../../ai-runtime/profiles'
import { buildChatModelSelection } from '../../ai-runtime/capabilities/modelRegistry'
import { SARA_OWNER_TENANT_ID } from '../../config/ownerTenant'
import { aiModelRuntimeResolver } from '../../services/AIModelRuntimeResolver'
import type { RuntimeProfile } from '../../ai-runtime/profiles'

const catalogState = vi.hoisted(() => ({ rows: [] as unknown[] }))
vi.mock('../../services/ApiKeyService', async (original) => ({
  ...(await original<object>()),
  listTenantCatalogModels: async () => catalogState.rows,
}))
vi.mock('../../services/ModelCapabilityService', () => ({
  hydrateObservedModelCapability: async ({ capability }: { capability: unknown }) => ({ capability }),
  withEndpointModelFacts: async (_tenantId: string, capability: unknown) => capability,
}))

function buildProfile(overrides: Partial<RuntimeProfile> = {}): RuntimeProfile {
  return {
    id: 'profile-1',
    tenant_id: 'tenant-1',
    profile_key: 'chat_preset.fast',
    label: 'Fast',
    description: null,
    provider: 'deepseek',
    model: 'deepseek-v4-flash',
    protocol: 'deepseek_chat_completions',
    is_enabled: true,
    is_system: false,
    max_tokens: 2048,
    temperature: null,
    top_p: null,
    presence_penalty: null,
    frequency_penalty: null,
    response_format: {},
    reasoning_enabled: false,
    reasoning_effort: 'low',
    thinking_enabled: false,
    thinking_config: {},
    tool_mode: 'auto',
    runtime_flags: {},
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  }
}

describe('composer procedure-skill metadata', () => {
  it('excludes non-skill templates, unapproved versions, and missing/ambiguous exact-version artifacts', async () => {
    const base = {
      name: 'Procedure',
      slug: 'procedure',
      description: 'Safe metadata',
      capability_status: 'active',
      version_status: 'private_active',
      version: 1,
      version_id: 'current-version',
      execution_policy: { procedure_skill: true },
    }
    const rows = [
      { ...base, id: 'approved-private' },
      { ...base, id: 'approved-global', version_status: 'global_active' },
      { ...base, id: 'ordinary-template', execution_policy: {} },
      { ...base, id: 'draft', version_status: 'draft' },
      { ...base, id: 'revoked', capability_status: 'blocked' },
      { ...base, id: 'missing-artifact' },
      { ...base, id: 'ambiguous-artifact' },
      { ...base, id: 'wrong-version-artifact' },
    ]
    const query: any = {
      innerJoin: () => query,
      select: () => query,
      where: vi.fn(() => query),
      orderBy: () => query,
      execute: async () => rows,
    }
    const artifacts = vi
      .spyOn(KyselyCapabilityProcedureSkillStore.prototype, 'listProcedureArtifacts')
      .mockImplementation(async (_tenant, id) => {
        if (id === 'missing-artifact') return []
        const artifact = {
          version_id: id === 'wrong-version-artifact' ? 'old-version' : 'current-version',
        } as never
        return id === 'ambiguous-artifact' ? [artifact, artifact] : [artifact]
      })
    try {
      const skills = await listChatProcedureSkills({ selectFrom: () => query } as never, 'tenant-1')
      expect(skills.map((skill) => skill.id)).toEqual(['approved-private', 'approved-global'])
      expect(Object.keys(skills[0]).sort()).toEqual([
        'description',
        'id',
        'name',
        'slug',
        'version',
      ])
      expect(query.where).toHaveBeenCalledWith('capability.tenant_id', '=', 'tenant-1')
      expect(query.where).toHaveBeenCalledWith('version.tenant_id', '=', 'tenant-1')
      expect(artifacts).toHaveBeenCalledWith('tenant-1', 'approved-private')
      expect(artifacts).not.toHaveBeenCalledWith('tenant-1', 'ordinary-template')
    } finally {
      artifacts.mockRestore()
    }
  })
})

describe('resolveChatEnginePresetOverride', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('returns null when tenantId is missing', async () => {
    const result = await resolveChatEnginePresetOverride('user-1', null, 'fast')
    expect(result).toBeNull()
  })

  it('returns null when no preset profile is configured', async () => {
    vi.spyOn(runtimeProfileService, 'getProfileByKey').mockResolvedValue(null)
    const result = await resolveChatEnginePresetOverride('user-1', 'tenant-1', 'fast')
    expect(result).toBeNull()
  })

  it('returns null when the configured preset profile is disabled', async () => {
    vi.spyOn(runtimeProfileService, 'getProfileByKey').mockResolvedValue(
      buildProfile({ is_enabled: false })
    )
    const result = await resolveChatEnginePresetOverride('user-1', 'tenant-1', 'fast')
    expect(result).toBeNull()
  })

  it('returns null when the model is not in the capability registry', async () => {
    vi.spyOn(runtimeProfileService, 'getProfileByKey').mockResolvedValue(
      buildProfile({ provider: 'nonexistent-provider', model: 'nonexistent-model' })
    )
    const result = await resolveChatEnginePresetOverride('user-1', 'tenant-1', 'fast')
    expect(result).toBeNull()
  })

  it('returns null when credential resolution throws', async () => {
    vi.spyOn(runtimeProfileService, 'getProfileByKey').mockResolvedValue(buildProfile())
    vi.spyOn(aiModelRuntimeResolver, 'resolveCredentialForModel').mockRejectedValue(
      new Error('no key configured')
    )
    const result = await resolveChatEnginePresetOverride('user-1', 'tenant-1', 'fast')
    expect(result).toBeNull()
  })

  it('resolves a real runtime + resolvedProfile when the preset is configured and enabled', async () => {
    const profile = buildProfile()
    vi.spyOn(runtimeProfileService, 'getProfileByKey').mockResolvedValue(profile)
    vi.spyOn(aiModelRuntimeResolver, 'resolveCredentialForModel').mockResolvedValue({
      source: 'operation_override',
      tenant_id: 'tenant-1',
      user_id: 'user-1',
      provider: 'openai',
      provider_name: 'deepseek',
      model: 'deepseek-v4-flash',
      credentialId: 'cred-1',
      apiKey: 'secret',
      baseURL: null,
      maxTokens: 2048,
      ignored_models: [],
    })

    const result = await resolveChatEnginePresetOverride('user-1', 'tenant-1', 'fast')

    expect(result).not.toBeNull()
    expect(result?.runtime.model).toBe('deepseek-v4-flash')
    expect(result?.resolvedProfile.source).toBe('chat_preset_override')
    expect(result?.resolvedProfile.profile.profile_key).toBe('chat_preset.fast')
    expect(runtimeProfileService.getProfileByKey).toHaveBeenCalledWith(
      'tenant-1',
      'chat_preset.fast'
    )
    expect(aiModelRuntimeResolver.resolveCredentialForModel).toHaveBeenCalledWith({
      userId: 'user-1',
      tenantId: 'tenant-1',
      model: 'deepseek-v4-flash',
      maxTokens: 2048,
    })
  })
})

describe('one source for the offered models and the selection check', () => {
  const haiku = {
    model: 'chat-model:v1:anthropic:anthropic_messages:ejK6uHnCqrbCKabu9JWrQZE6bnbGpiFRBS-pgNnAeYk:Y2xhdWRlLWhhaWt1LTQtNS0yMDI1MTAwMQ',
    native_model: 'claude-haiku-4-5-20251001', label: 'Claude Haiku 4.5', provider: 'anthropic',
  }
  beforeEach(() => {
    vi.restoreAllMocks()
    catalogState.rows = []
    vi.spyOn(aiModelRuntimeResolver, 'readChatModelOptions').mockResolvedValue({ offered: [haiku], hidden: [] })
    vi.spyOn(runtimeProfileService, 'listProfiles').mockResolvedValue([
      buildProfile({ profile_key: 'chat_preset.auto', provider: 'deepseek', model: 'deepseek-flash', thinking_enabled: false, reasoning_enabled: false }),
      buildProfile({ profile_key: 'chat_preset.fast', provider: 'qwen', model: 'qwen3.8-flash' }),
    ])
  })
  const settings = (model?: string) => resolveChatSettings({
    tenantId: '00000000-0000-4000-8000-000000000001', userId: 'user-1', selection: null,
    workspaceProfile: buildProfile({ profile_key: 'chat_preset.auto', provider: 'deepseek', model: 'deepseek-flash' }),
    overrides: model ? { model } : {},
  })

  it('reads the enabled workspace choice and the complete preset set together', async () => {
    const result = await resolveChatSettings({ tenantId: 'tenant-1', userId: 'user-1', selection: null })
    expect(result.model).toBe('deepseek-flash')
    expect(runtimeProfileService.listProfiles).toHaveBeenCalledOnce()
    expect(runtimeProfileService.listProfiles).toHaveBeenCalledWith(
      'tenant-1', ['chat_preset.auto', 'chat_preset.fast', 'chat_preset.deep'])
    expect(aiModelRuntimeResolver.readChatModelOptions).toHaveBeenCalledOnce()
    expect(aiModelRuntimeResolver.readChatModelOptions).toHaveBeenCalledWith('tenant-1')
  })

  it('accepts a model that only a preset names, because the picker offers it', async () => {
    const result = await settings('qwen3.8-flash')
    expect(result.chat_settings.effective_selection.model).toBe('qwen3.8-flash')
  })

  it('accepts a model switched on in Settings', async () => {
    const result = await settings(haiku.model)
    expect(result.chat_settings.effective_selection.model).toBe(haiku.model)
  })

  it('refuses a model no credential serves', async () => {
    await expect(settings('qwen3.8-max')).rejects.toMatchObject({ code: 'CHAT_MODEL_UNAVAILABLE' })
  })

  const catalogRow = (id: string, credential = 'cred-1') => ({
    id, label: id, credential_id: credential, chat_available: true, catalog_verified: true, modality: 'text',
    selection_model: 'qwen3.8-max', chat_provider: 'qwen', provider_label: 'Alibaba Token Plan',
  })

  it('accepts a model the credentials serve although nobody switched it on', async () => {
    catalogState.rows = [catalogRow('qwen3.8-max')]
    const result = await settings('qwen3.8-max')
    expect(result.chat_settings.effective_selection.model).toBe('qwen3.8-max')
  })

  it('refuses a model an admin hid, and offers it again once shown', async () => {
    catalogState.rows = [catalogRow('qwen3.8-max')]
    vi.mocked(aiModelRuntimeResolver.readChatModelOptions).mockResolvedValue({ offered: [haiku], hidden: [{ credential_id: 'cred-1', native_model: 'qwen3.8-max' }] })
    await expect(settings('qwen3.8-max')).rejects.toMatchObject({ code: 'CHAT_MODEL_UNAVAILABLE' })
    vi.mocked(aiModelRuntimeResolver.readChatModelOptions).mockResolvedValue({ offered: [haiku], hidden: [] })
    await expect(settings('qwen3.8-max')).resolves.toBeTruthy()
  })
})

describe('4.20 saved Owner Direct model admission', () => {
  const direct = buildChatModelSelection({ credentialId: 'TEST Direct key', provider: 'deepseek',
    protocol: 'deepseek_chat_completions', nativeModel: 'deepseek-flash' }).selectionModel
  const tokenPlan = buildChatModelSelection({ credentialId: 'TEST Token Plan key', provider: 'tokenplan',
    protocol: 'openai_chat_completions', nativeModel: 'deepseek-v4.1-flash-1017' }).selectionModel
  const selection = Object.freeze({ model: direct })
  const input = {
    tenantId: SARA_OWNER_TENANT_ID, userId: 'user-1', selection,
    workspaceProfile: buildProfile({ model: 'qwen3.8-flash', provider: 'qwen', protocol: 'openai_chat_completions' }),
    models: [
      { model: direct, native_model: 'deepseek-flash', label: 'DeepSeek Flash', provider: 'deepseek' },
      { model: 'qwen3.8-flash', native_model: 'qwen3.8-flash', label: 'Qwen Flash', provider: 'qwen' },
    ],
  }

  it('freezes the thread credential and effort instead of the workspace Token Plan at admission', async () => {
    const workspaceProfile = buildProfile({ model: tokenPlan, provider: 'tokenplan',
      protocol: 'openai_chat_completions', thinking_enabled: true, reasoning_enabled: true })
    const thread = Object.freeze({ model: direct, effort: 'high' })
    const settings = { ...input, workspaceProfile, selection: thread }
    await expect(resolveChatSettings(settings)).resolves.toMatchObject({
      model: direct,
      thinking: { reasoning_effort: 'high' },
      chat_settings: { selection: thread, effective_selection: { model: direct, effort: 'high' },
        resolved: { model: 'deepseek-flash', provider: 'deepseek', route: 'direct', effort: 'high' } },
    })
    await expect(resolveChatSettings({ ...settings, selection: null })).resolves.toMatchObject({
      model: tokenPlan,
      chat_settings: { resolved: { model: 'deepseek-v4.1-flash-1017', provider: 'tokenplan' } },
    })
  })

  it('honors an explicit Direct send and its effort over a saved Token Plan choice', async () => {
    await expect(resolveChatSettings({ ...input, selection: { model: tokenPlan },
      overrides: { model: direct, thinking: 'on', effort: 'high' } })).resolves.toMatchObject({
      model: direct, thinking: { reasoning_effort: 'high' },
      chat_settings: { resolved: { provider: 'deepseek', route: 'direct', effort: 'high' } },
    })
  })

  it('keeps an explicit non-DeepSeek selection and another workspace’s saved Direct model', async () => {
    await expect(resolveChatSettings({ ...input, overrides: { model: 'qwen3.8-flash' } }))
      .resolves.toMatchObject({ model: 'qwen3.8-flash' })
    await expect(resolveChatSettings({ ...input, tenantId: 'tenant-2' })).resolves.toMatchObject({ model: direct })
  })
})
