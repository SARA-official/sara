import { describe, expect, it, vi } from 'vitest'
import type { ResolvedRuntimeProfile } from '../profiles'
import { AI_WORKLOAD_CATALOG } from './catalog'
import { buildAIWorkloadSettingsProjection } from './settingsProjection'

function resolvedRuntime(runtimeKey: string): ResolvedRuntimeProfile {
  return {
    profile: {
      id: `profile-${runtimeKey}`,
      tenant_id: 'tenant-a',
      profile_key: `profile.${runtimeKey}`,
      label: runtimeKey,
      description: null,
      provider: 'openai',
      model: 'gpt-5.4',
      protocol: 'responses',
      is_enabled: true,
      is_system: true,
      max_tokens: null,
      temperature: null,
      top_p: null,
      presence_penalty: null,
      frequency_penalty: null,
      response_format: {},
      reasoning_enabled: false,
      reasoning_effort: null,
      thinking_enabled: false,
      thinking_config: {},
      tool_mode: 'auto',
      runtime_flags: {},
    },
    capability: {} as ResolvedRuntimeProfile['capability'],
    source: 'runtime_profile_binding',
    warnings: [],
    disabled_parameters: [],
    resolution_trace: [{ step: runtimeKey, matched: true, reason: 'fixture binding' }],
  }
}

describe('AI workload Workspace settings projection', () => {
  it('resolves embedding rows in the same source scope as prepared execution, without chat fallback', async () => {
    const resolve = vi.fn(async ({ runtimeKey }: { runtimeKey: string }) => resolvedRuntime(runtimeKey))
    const resolveEmbedding = vi.fn(async ({ runtimeKey, sourceType }: { runtimeKey: string; sourceType?: string }) => ({
      ...resolvedRuntime(runtimeKey),
      profile: {
        ...resolvedRuntime(runtimeKey).profile,
        id: sourceType === 'prepared-retrieval' ? 'source-profile' : 'global-profile',
        provider: 'openai',
        model: 'text-embedding-3-small',
        protocol: 'openai_embeddings' as const,
      },
      binding_id: 'effective-source-binding',
    }))
    const projection = await buildAIWorkloadSettingsProjection({
      tenantId: 'tenant-a', userId: 'user-a', resolver: { resolve, resolveEmbedding },
    })
    for (const runtimeKey of ['prepared.embedding.chunk', 'prepared.embedding.query']) {
      expect(resolveEmbedding).toHaveBeenCalledWith({
        tenantId: 'tenant-a', userId: 'user-a', runtimeKey, sourceType: 'prepared-retrieval',
      })
      expect(projection.workloads.find(row => row.runtime_key === runtimeKey)?.effective).toMatchObject({
        status: 'resolved', profile_id: 'source-profile', binding_id: 'effective-source-binding',
        provider: 'openai', model: 'text-embedding-3-small',
      })
    }
    expect(resolve.mock.calls.some(([input]) => input.runtimeKey.startsWith('prepared.embedding.'))).toBe(false)
  })

  it('derives used-by rows from the closed workload catalog and emits an allowlisted DTO', async () => {
    const resolve = vi.fn(async ({ runtimeKey }: { runtimeKey: string }) => ({
      ...resolvedRuntime(runtimeKey),
      binding_id: 'winning-binding',
      apiKey: 'secret-that-must-never-be-returned',
      credential_alias: 'credential-that-must-never-be-returned',
      baseURL: 'https://credential-bearing-provider.example.test',
    }))

    const projection = await buildAIWorkloadSettingsProjection({
      tenantId: 'tenant-a',
      userId: 'user-a',
      resolver: { resolve },
    })

    expect(projection.workloads).toHaveLength(Object.keys(AI_WORKLOAD_CATALOG).length)
    expect(projection.workloads.map((row) => row.workload).sort()).toEqual(
      Object.keys(AI_WORKLOAD_CATALOG).sort()
    )
    // Plus the workspace default and the setting of the chat, minus the companion that follows the chat.
    expect(resolve).toHaveBeenCalledTimes(
      new Set(Object.values(AI_WORKLOAD_CATALOG).map((row) => row.runtime_key)).size + 1
    )
    expect(projection.workloads[0]?.effective).toMatchObject({
      provider: 'openai',
      model: 'gpt-5.4',
      source: 'runtime_profile_binding',
      binding_id: 'winning-binding',
    })
    const serialized = JSON.stringify(projection)
    expect(serialized).not.toContain('secret-that-must-never-be-returned')
    expect(serialized).not.toContain('credential-that-must-never-be-returned')
    expect(serialized).not.toContain('credential-bearing-provider')
    expect(serialized).not.toMatch(/apiKey|credential_alias|baseURL/)
  })
})

describe('the setting shown is the setting a call reads', () => {
  const stored = (profileKey: string) => ({ ...resolvedRuntime(profileKey), source: 'stored_profile' as const,
    profile: { ...resolvedRuntime(profileKey).profile, profile_key: profileKey, model: 'chat-model' } })

  it('reads the chat from its stored profile, and the companion too until it has its own', async () => {
    const own = { ...resolvedRuntime('chat.companion'), binding_id: 'companion-binding' }
    const resolver = {
      resolve: vi.fn(async ({ runtimeKey }: { runtimeKey: string }) => resolvedRuntime(runtimeKey)),
      resolveStoredProfile: vi.fn(async ({ profileKey }: { profileKey: string }) => stored(profileKey)),
      resolveBound: vi.fn(async (): Promise<ResolvedRuntimeProfile | null> => null),
    }
    const row = async (workload: string) => (await buildAIWorkloadSettingsProjection({
      tenantId: 'tenant-a', userId: 'user-a', resolver })).workloads.find(entry => entry.workload === workload)
    expect(await row('chat.primary')).toMatchObject({ setting_profile_key: 'chat_preset.auto', follows: null,
      shared_with: [], effective: { profile_key: 'chat_preset.auto', model: 'chat-model', binding_id: null } })
    expect(await row('chat.memory_pass')).toMatchObject({ setting_profile_key: null, shared_with: ['agent.execution'],
      effective: { profile_key: 'profile.canonical_agent.chat', model: 'gpt-5.4' } })
    expect(await row('chat.companion')).toMatchObject({ follows: 'chat.primary',
      effective: { profile_key: 'chat_preset.auto', binding_id: null } })
    resolver.resolveBound.mockResolvedValue(own)
    expect(await row('chat.companion')).toMatchObject({ follows: null, setting_profile_key: null,
      effective: { profile_key: 'profile.chat.companion', binding_id: 'companion-binding' } })
  })
})

describe('what the settings page needs to edit a workload honestly', () => {
  it('names the shared setting, the followers of the default, and a workload without any model', async () => {
    const resolve = vi.fn(async ({ runtimeKey }: { runtimeKey: string }) => {
      if (runtimeKey === 'notes.ai_action')
        throw Object.assign(new Error('No AI model is set'), { code: 'AI_RUNTIME_MODEL_NOT_CONFIGURED' })
      return { ...resolvedRuntime(runtimeKey), ...(runtimeKey === 'chat.title' ? { source: 'workspace_default' as const } : {}) }
    })
    const projection = await buildAIWorkloadSettingsProjection({ tenantId: 'tenant-a', userId: 'user-a', resolver: { resolve } })
    const row = (key: string) => projection.workloads.find((item) => item.workload === key)!
    expect(projection.workspace_default).toMatchObject({ runtime_key: 'global.default',
      effective: { status: 'resolved' }, followers: ['chat.title'] })
    expect(row('evidence_research.review').shared_with).toHaveLength(5)
    expect(row('chat.title').shared_with).toEqual([])
    expect([row('chat.title'), row('email.index_classification'), row('prepared.embedding.chunk')].map((item) => item.model_kind))
      .toEqual(['text', 'judgment', 'embedding'])
    expect(row('knowledge.generation').thinking_locked).toBe('off')
    expect(row('notes.ai_action').effective).toMatchObject({ status: 'disabled',
      warnings: [{ code: 'AI_RUNTIME_MODEL_NOT_CONFIGURED' }] })
  })

  it('does not hide any other failure', async () => {
    const resolve = vi.fn().mockRejectedValue(new Error('RLS_DENIED'))
    await expect(buildAIWorkloadSettingsProjection({ tenantId: 'tenant-a', userId: 'user-a', resolver: { resolve } }))
      .rejects.toThrow('RLS_DENIED')
  })
})

describe('optional normalizer OFF settings projection', () => {
  it('keeps missing-binding OFF explicit and secret-free while resolving the rest of the catalog', async () => {
    const resolve = vi.fn(async ({ runtimeKey }: { runtimeKey: string }) => resolvedRuntime(runtimeKey))
    const resolveOptional = vi.fn(async () => ({ profile: null, source: 'no_binding' as const, binding_id: null,
      warnings: [{ code: 'OPTIONAL_WORKLOAD_DISABLED', message: 'No binding', secret: 'private-credential' }],
      resolution_trace: [{ step: 'missing', matched: false, reason: 'No binding', secret: 'private-credential' }],
    }))
    const result = await buildAIWorkloadSettingsProjection({ tenantId: 'tenant-a', userId: 'auth-a', resolver: { resolve, resolveOptional } })
    expect(result.workloads.find(row => row.workload === 'chat.tool_intent_normalizer')?.effective).toEqual({
      status: 'disabled', profile_id: null, profile_key: null, provider: null, model: null,
      source: 'no_binding', binding_id: null, warnings: [{ code: 'OPTIONAL_WORKLOAD_DISABLED', message: 'No binding' }],
      resolution_trace: [{ step: 'missing', matched: false, reason: 'No binding' }],
    })
    expect(resolveOptional).toHaveBeenCalledTimes(3) // normalizer, hint judgment, and S-01 mail classification
    expect(resolveOptional.mock.calls.map(([value]) => value.runtimeKey)).toContain('email.index_classification')
    expect(result.workloads.find(row => row.workload === 'chat.memory_write_judgment')?.effective)
      .toEqual(result.workloads.find(row => row.workload === 'chat.tool_intent_normalizer')?.effective)
    expect(resolve.mock.calls.some(([value]) => ['canonical_agent.tool_intent_normalizer','lagebild.hint_judgment'].includes(value.runtimeKey))).toBe(false)
    expect(JSON.stringify(result)).not.toContain('private-credential')
  })
})

describe('built-in mail writing profile editor projection', () => {
  it('exposes only mail editor values for effective built-in Qwen without leaking resolver internals', async () => {
    const resolve = vi.fn(async ({ runtimeKey }: { runtimeKey: string }) => ({
      ...resolvedRuntime(runtimeKey), source: 'built_in_default' as const,
      apiKey: 'resolver-secret', baseURL: 'https://private-endpoint.invalid',
      profile: {
        ...resolvedRuntime(runtimeKey).profile, id: 'built_in:default.fast_chat',
        profile_key: 'built_in.default.fast_chat', provider: 'qwen', model: 'qwen3.8-flash',
        protocol: 'openai_chat_completions' as const,
        runtime_flags: { built_in_default: true, apiKey: 'nested-secret' },
      },
    }))
    const projection = await buildAIWorkloadSettingsProjection({ tenantId: 'tenant-a', userId: 'user-a', resolver: { resolve } })
    const mail = projection.workloads.find(row => row.workload === 'mail.compose')!.effective
    expect(mail).toMatchObject({
      status: 'resolved', model: 'qwen3.8-flash', source: 'built_in_default',
      editor_profile: {
        max_tokens: null, temperature: null, top_p: null, presence_penalty: null, frequency_penalty: null,
        reasoning_enabled: false, reasoning_effort: null, thinking_enabled: false, tool_mode: 'auto',
        response_format: {}, thinking_config: {}, runtime_flags: { built_in_default: true },
      },
    })
    expect(projection.workloads.filter(row => 'editor_profile' in row.effective).map(row => row.workload)).toEqual(['lagebild.hint_semantics','lagebild.hint_judgment','mail.compose'])
    expect(JSON.stringify(projection)).not.toMatch(/resolver-secret|nested-secret|private-endpoint|apiKey|baseURL/)
  })
})
