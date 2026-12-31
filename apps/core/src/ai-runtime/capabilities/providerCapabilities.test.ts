import { describe, expect, it } from 'vitest'
import { PROVIDER_CAPABILITY_GROUPS, tokenPlanOutputLimit } from './providerCapabilities'
import { thinkingChoices } from './thinkingLevel'
import { requireRequestOutputLimit } from './outputLimit'
import { buildChatModelSelection, getCapabilityByModel, resolveWireModelAlias } from './modelRegistry'
import {
  getProviderModelCapability,
  listProviderCapabilityGroups,
  normalizeProviderKey,
  providerCredentialNames,
  validateRuntimeProfile,
} from './index'

describe('Provider capability registry', () => {
  it('resolves output limits for all fourteen Token Plan text offers and their qualified picker IDs', () => {
    const group = PROVIDER_CAPABILITY_GROUPS.find(group => group.provider === 'tokenplan')!
    const offers = group.catalog_models!.filter(model => model.chat_available && model.modality === 'text')
    expect(offers).toHaveLength(14)
    for (const model of offers) {
      const selected = buildChatModelSelection({credentialId:'test-credential',provider:'tokenplan',
        protocol:'openai_chat_completions',nativeModel:model.id}).selectionModel
      const limit = tokenPlanOutputLimit(model.id).maxOutputTokens
      expect(requireRequestOutputLimit({explicit:null,capability:getCapabilityByModel(selected),model:selected})).toBe(limit)
      expect(limit).toBeGreaterThan(0)
    }
    expect(tokenPlanOutputLimit('deepseek-v4-flash-0731')).toMatchObject({maxOutputTokens:393216,source:'model_studio:deepseek_v4'})
    expect(tokenPlanOutputLimit('qwen3.6-flash').maxOutputTokens).toBe(65536)
    expect(tokenPlanOutputLimit('qwen3.7-max').maxOutputTokens).toBe(131072)
    expect(tokenPlanOutputLimit('auto')).toMatchObject({maxOutputTokens:32768,source:'sara_request_cap:unknown_output_maximum'})
    expect(requireRequestOutputLimit({explicit:4096,capability:getCapabilityByModel('tokenplan/deepseek-v4-flash-0731'),model:'test'})).toBe(4096)
  })
  it('enables measured named tool choice only for Token Plan 0731', () => {
    const selected = getCapabilityByModel('tokenplan/deepseek-v4-flash-0731')!
    expect(selected).toMatchObject({ provider: 'tokenplan', nativeModel: 'deepseek-v4-flash-0731', supportsToolChoice: true })
    expect(getProviderModelCapability({ provider: 'tokenplan', model: 'deepseek-v4-flash-0731' })).toBe(selected)
    for (const model of ['deepseek-v4-pro', 'deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-1214', 'auto'])
      expect(getProviderModelCapability({ provider: 'tokenplan', model })?.supportsToolChoice).toBe(false)
    expect(getProviderModelCapability({ provider: 'qwen', model: 'qwen3.7-plus' })?.supportsToolChoice).toBe(false)
    expect(getProviderModelCapability({ provider: 'deepseek', model: 'deepseek-v4-flash' })?.supportsToolChoice).toBe(false)
  })

  it('keeps the documented Qwen flash total, input and output capacities distinct', () => {
    const capability = getProviderModelCapability({ provider: 'qwen', model: 'qwen3.8-flash' })
    expect(capability?.contextWindow).toBe(1_000_000)
    expect(capability?.maxInputTokens).toBe(991_808)
    expect(capability?.maxThinkingInputTokens).toBe(983_616)
    expect(capability?.maxOutputTokens).toBe(131_072)
    expect(getProviderModelCapability({ provider: 'qwen', model: 'qwen3.8-max' })?.contextWindow).toBe(129_024)
  })

  it('enables measured parallel calls only for the Qwen flash tier', () => {
    expect(
      getProviderModelCapability({ provider: 'qwen', model: 'qwen3.8-flash' })
        ?.supportsParallelTools
    ).toBe(true)
    for (const model of ['qwen3.8-max', 'qwen3.7-plus']) {
      const capability = getProviderModelCapability({ provider: 'qwen', model })
      expect(capability?.supportsParallelTools).toBe(false)
      expect(capability?.supportsToolChoice).toBe(false)
    }
  })

  it('returns DeepSeek v4 flash capability', () => {
    const capability = getProviderModelCapability({
      provider: 'deepseek',
      model: 'deepseek-v4-flash',
    })

    expect(capability?.provider).toBe('deepseek')
    expect(capability?.protocol).toBe('deepseek_chat_completions')
    expect(capability?.supportsTools).toBe(true)
    expect(capability?.supportsThinking).toBe(true)
    expect(capability?.supportsReasoning).toBe(true)
    expect(capability?.thinkingParamLocation).toBe('thinking')
    expect(capability?.reasoningParamLocation).toBe('reasoning_effort')
    expect(capability?.supportedReasoningEfforts).toEqual(['low', 'medium', 'high', 'max', 'xhigh'])
    expect(capability?.requiresReasoningReplayForToolCalls).toBe(true)
    expect(capability?.preservesNativeToolTranscript).toBe(true)
    expect(capability?.contextWindow).toBe(1_000_000)
  })

  it('returns DeepSeek v4 pro capability with guarded thinking settings', () => {
    const capability = getProviderModelCapability({
      provider: 'deepseek',
      model: 'deepseek-v4-pro',
    })

    expect(capability?.supportsThinking).toBe(true)
    expect(capability?.supportsReasoning).toBe(true)
    expect(capability?.thinkingParamLocation).toBe('thinking')
    expect(capability?.supportedReasoningEfforts).toEqual(['low', 'medium', 'high', 'max', 'xhigh'])
    expect(capability?.disabledParamsWhenThinking).toEqual([
      'temperature',
      'top_p',
      'presence_penalty',
      'frequency_penalty',
    ])
    expect(capability?.requiresReasoningReplayForToolCalls).toBe(true)
    expect(capability?.preservesNativeToolTranscript).toBe(true)
    expect(capability?.contextWindow).toBe(1_000_000)
  })

  it('marks deprecated DeepSeek aliases', () => {
    const chat = getProviderModelCapability({ provider: 'deepseek', model: 'deepseek-chat' })
    const reasoner = getProviderModelCapability({
      provider: 'deepseek',
      model: 'deepseek-reasoner',
    })

    expect(chat?.deprecated).toBe(true)
    expect(reasoner?.deprecated).toBe(true)
    expect(chat?.deprecatedReason).toContain('Deprecated DeepSeek alias')
  })

  it('normalizes z.ai legacy provider names', () => {
    expect(listProviderCapabilityGroups().find((group) => group.provider === 'zai')?.label).toBe(
      'Z.AI'
    )
    expect(normalizeProviderKey('zhipu')).toBe('zai')
    expect(getProviderModelCapability({ provider: 'zhipu', model: 'glm-4.5' })?.provider).toBe(
      'zai'
    )
  })

  // The defect: 'zai' is the group's own key, yet the alias table never listed
  // it, so normalizeProviderKey('zai') was null. Capability lookup then found
  // no GLM model under the key the registry itself reports, and a GLM runtime
  // profile failed validation under every spelling of the provider.
  it('normalizes every provider key to itself', () => {
    for (const group of listProviderCapabilityGroups()) {
      expect(normalizeProviderKey(group.provider), group.provider).toBe(group.provider)
      for (const alias of group.aliases) {
        expect(normalizeProviderKey(alias), alias).toBe(group.provider)
      }
    }
  })

  it('finds GLM under the registry key, not only under the legacy alias', () => {
    expect(normalizeProviderKey('zai')).toBe('zai')
    expect(getProviderModelCapability({ provider: 'zai', model: 'glm-4.5' })?.provider).toBe('zai')
  })

  // Before the alias table was seeded from the registry, this profile could not
  // be saved at all: 'zai' normalised to null and every other spelling
  // normalised to 'zai' and then failed capability lookup for the same reason.
  it('accepts a GLM runtime profile and persists the registry key', () => {
    for (const provider of ['zai', 'zhipu', 'z.ai']) {
      const result = validateRuntimeProfile({ provider, model: 'glm-4.5' })
      expect(result.errors, provider).toEqual([])
      expect(result.valid, provider).toBe(true)
      expect(result.normalized.provider, provider).toBe('zai')
      expect(result.normalized.protocol, provider).toBe('zai_chat_completions')
    }
  })

  it('still rejects a provider that is in no group', () => {
    expect(normalizeProviderKey('not-a-provider')).toBeNull()
    expect(normalizeProviderKey('')).toBeNull()
    expect(normalizeProviderKey(null)).toBeNull()
  })

  describe('providerCredentialNames', () => {
    // The registry key and the stored credential name are meant to be one
    // string. Where a provider carries an older name in the field, lookup has
    // to know both or the key is reported missing while it exists.
    it('offers the registry key first and the legacy z.ai names after it', () => {
      expect(providerCredentialNames('zai')).toEqual(['zai', 'z.ai', 'zhipu', 'bigmodel'])
    })

    it('keeps the caller spelling first so an exact stored name still wins', () => {
      expect(providerCredentialNames('zhipu')[0]).toBe('zhipu')
      expect(providerCredentialNames('zhipu')).toContain('zai')
    })

    it('offers no alternative for a provider whose key is already its name', () => {
      expect(providerCredentialNames('deepseek')).toEqual(['deepseek'])
      expect(providerCredentialNames('openai')).toEqual(['openai'])
    })

    // brave/serper and uconnector.<id> are written by flows that own their own
    // names. They are not registry providers, so lookup must not widen them.
    it('leaves a name outside the registry exactly as given', () => {
      expect(providerCredentialNames('brave')).toEqual(['brave'])
      expect(providerCredentialNames('uconnector.abc')).toEqual(['uconnector.abc'])
      expect(providerCredentialNames('')).toEqual([])
    })
  })

  it('returns OpenRouter GLM 5.2 capability pinned for Novita FP8 use', () => {
    const capability = getProviderModelCapability({
      provider: 'openrouter.ai',
      model: 'z-ai/glm-5.2',
    })

    expect(normalizeProviderKey('openrouter.ai')).toBe('openrouter')
    expect(capability?.provider).toBe('openrouter')
    expect(capability?.protocol).toBe('openrouter_chat_completions')
    expect(capability?.supportsTools).toBe(true)
    expect(capability?.supportsReasoning).toBe(true)
    expect(capability?.reasoningParamLocation).toBe('reasoning')
    expect(capability?.supportedReasoningEfforts).toEqual(['high', 'xhigh'])
    expect(capability?.contextWindow).toBe(1_000_000)
    expect(capability?.warnings?.join(' ')).toContain('provider.only=novita')
  })

  it('exposes provider groups for UI consumption', () => {
    const groups = listProviderCapabilityGroups()
    expect(groups.map((group) => group.provider)).toEqual(
      expect.arrayContaining(['deepseek', 'openai', 'openrouter', 'anthropic', 'zai', 'qwen'])
    )
  })

  it('offers Qwen over the OpenAI-compatible protocol under its own provider key', () => {
    // The provider key doubles as the credential name, so it has to match the
    // provider_name the add-key flow now stores for an Aliyun base URL.
    expect(normalizeProviderKey('qwen')).toBe('qwen')
    expect(normalizeProviderKey('dashscope')).toBe('qwen')

    const capability = getProviderModelCapability({ provider: 'qwen', model: 'qwen3.8-max' })
    expect(capability?.provider).toBe('qwen')
    expect(capability?.protocol).toBe('openai_chat_completions')
    expect(capability?.supportsTools).toBe(true)
    expect(capability?.deprecated).toBeFalsy()

    // Thinking is documented per tier on the compatible-mode endpoint; the
    // reasoning-effort depth control is not, and stays off.
    expect(capability?.supportsThinking).toBe(true)
    expect(capability?.supportsReasoning).toBe(false)
    // Declared rather than omitted: an omitted window is silently replaced by
    // DEFAULT_CONTEXT_WINDOW_TOKENS, which is a number nobody chose. This is the
    // default usable input in compatible mode, and deliberately not the 1M the
    // models advertise, because SARA never raises max_input_tokens.
    expect(capability?.contextWindow).toBe(129_024)
    // Documented as accepted parameters, but an accepted parameter is not a
    // measured behaviour, so both stay off until this endpoint is tested.
    expect(capability?.supportsParallelTools).toBe(false)
    expect(capability?.supportsToolChoice).toBe(false)
  })

  it('records where the Qwen tool claim comes from, so it is not mistaken for analogy', () => {
    const group = listProviderCapabilityGroups().find((entry) => entry.provider === 'qwen')
    const warnings = group?.warnings.join(' ') ?? ''

    // The only capability claimed for Qwen is tool support, and it is sourced.
    expect(warnings).toContain('Function Calling')
    expect(warnings).toContain('Nothing here is inferred from another provider')
    expect(group?.models.every((model) => model.supportsTools)).toBe(true)
  })

  // The settings panel enables its reasoning switch on
  // `supportsThinking || supportsReasoning`. Every tier is named individually in
  // Model Studio's hybrid-thinking lists, so every tier gets the switch.
  it('declares thinking for every Qwen tier, with the parameter Alibaba names', () => {
    const group = listProviderCapabilityGroups().find((entry) => entry.provider === 'qwen')

    for (const model of group?.models ?? []) {
      expect(model.supportsThinking, model.model).toBe(true)
      expect(model.thinkingParamLocation, model.model).toBe('enable_thinking')
      expect(model.supportedThinkingModes, model.model).toEqual(['enabled', 'disabled'])
      // Qwen's compatible-mode preserve_thinking contract is now implemented
      // by the shared adapter, so Thinking remains enabled for tool turns.
      expect(model.requiresReasoningReplayForToolCalls, model.model).toBe(true)
      expect(model.preservesNativeToolTranscript, model.model).toBe(true)
    }
  })

  // The depth control is a separate claim from the on/off switch, and the page
  // that documents thinking never mentions reasoning_effort. Declaring it would
  // also collide with thinking_budget, which Model Studio rejects outright.
  it('leaves the Qwen reasoning-effort control undeclared on every tier', () => {
    const group = listProviderCapabilityGroups().find((entry) => entry.provider === 'qwen')

    for (const model of group?.models ?? []) {
      expect(model.supportsReasoning, model.model).toBe(false)
      expect(model.reasoningParamLocation, model.model).toBe('none')
      expect(model.supportedReasoningEfforts, model.model).toEqual([])
    }

    const warnings = group?.warnings.join(' ') ?? ''
    expect(warnings).toContain('reasoning_effort is deliberately not sent')
    expect(warnings).toContain('Use deep thinking models via API')
  })

  // A thinking model whose thinking_enabled cannot be saved is a switch that
  // does nothing. This is the persistence gate the settings panel writes into.
  it('accepts a Qwen runtime profile with thinking enabled', () => {
    const result = validateRuntimeProfile({
      provider: 'qwen',
      model: 'qwen3.8-max',
      thinking_enabled: true,
      tool_mode: 'none',
    })

    expect(result.errors).toEqual([])
    expect(result.valid).toBe(true)
    expect(result.normalized.protocol).toBe('openai_chat_completions')
  })

  it('accepts Qwen thinking with a tool turn after native transcript replay is enabled', () => {
    const result = validateRuntimeProfile({
      provider: 'qwen',
      model: 'qwen3.8-max',
      thinking_enabled: true,
      tool_mode: 'auto',
    })

    expect(result.valid).toBe(true)
    expect(result.warnings.map((warning) => warning.code)).not.toContain(
      'TOOLS_REQUIRE_NATIVE_TRANSCRIPT_REPLAY'
    )
  })

  it('lists the Qwen chat models the workspace can select', () => {
    const group = listProviderCapabilityGroups().find((entry) => entry.provider === 'qwen')
    expect(group?.activeSelectable).toBe(true)
    expect(group?.models.map((model) => model.model)).toEqual([
      'qwen3.8-max',
      'qwen3.7-plus',
      'qwen3.8-flash',
    ])
  })
})


describe('Token Plan subscription registry', () => {
  it('accepts the measured 1017 medium + JSON object combination without extending sibling models', () => {
    const capability = getProviderModelCapability({ provider: 'tokenplan', model: 'tokenplan/deepseek-v4.1-flash-1017' })!
    expect(capability.supportedReasoningEfforts).toContain('medium')
    expect(capability.providerEffortLevels).toContain('medium')
    expect(thinkingChoices(capability)).toContain('medium')
    expect(capability.supportsResponseFormatJson).toBe(true)
    expect(capability.supportsStructuredOutput).toBe(false)
    expect(validateRuntimeProfile({ provider: 'tokenplan', model: capability.model,
      thinking_enabled: true, reasoning_enabled: true, reasoning_effort: 'medium',
      response_format: { type: 'json_object' }, tool_mode: 'none' }).valid).toBe(true)
    const c1214 = getProviderModelCapability({ provider: 'tokenplan', model: 'tokenplan/deepseek-v4.1-flash-1214' })!
    expect(c1214.contextWindow).toBe(1_000_000)
    expect(c1214.supportedReasoningEfforts).toEqual(['low', 'medium', 'high', 'max'])
    expect(thinkingChoices(c1214)).toContain('medium')
    expect(c1214.supportsResponseFormatJson).toBe(true)
    expect(c1214.supportsStructuredOutput).toBe(false)
    for (const model of ['deepseek-v4.1-flash', 'deepseek-v4-flash-0731', 'deepseek-v4-pro', 'deepseek-v4-pro-0813']) {
      const sibling = getProviderModelCapability({ provider: 'tokenplan', model: `tokenplan/${model}` })!
      expect(thinkingChoices(sibling)).not.toContain('medium')
      expect(sibling.supportedReasoningEfforts).not.toContain('medium')
      expect(sibling.supportsResponseFormatJson).toBe(false)
    }
  })

  it('registers the complete actual catalog without exposing media as executable chat or conflating paid identities', () => {
    const group = listProviderCapabilityGroups().find(group => group.provider === 'tokenplan')!
    expect(group.catalog_models).toHaveLength(22)
    expect(new Set(group.catalog_models!.map(model => model.id)).size).toBe(22)
    expect(group.models).toHaveLength(15)
    expect(group.catalog_models!.filter(model => !model.chat_available)).toHaveLength(8)
    expect(group.catalog_models).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'deepseek-v4-pro-0813', modality: 'text', chat_available: true }),
      expect.objectContaining({ id: 'deepseek-v4.1-flash-1017', modality: 'text', chat_available: true }),
      expect.objectContaining({ id: 'deepseek-v4.1-flash-1214', modality: 'text', chat_available: true }),
      expect.objectContaining({ id: 'qwen-audio-3.0-asr-flash', modality: 'audio', chat_available: false }),
      expect.objectContaining({ id: 'qwen-image-3.0-pro', modality: 'image', chat_available: false }),
    ]))
    for (const catalog of group.catalog_models!) {
      expect(catalog.includedInTokenPlan).toBe(true)
      if (catalog.modality !== 'text') {
        expect(catalog.selection_model).toBeNull()
        expect(getProviderModelCapability({ provider: 'tokenplan', model: catalog.id })).toBeNull()
      }
    }
    for (const capability of group.models) {
      expect(capability.model).toBe(`tokenplan/${capability.nativeModel}`)
      expect(getProviderModelCapability({ provider: 'tokenplan', model: capability.nativeModel! })).toBe(capability)
      expect(getProviderModelCapability({ provider: 'tokenplan', model: capability.model })).toBe(capability)
    }
    expect(normalizeProviderKey('qwen')).toBe('qwen')
    expect(getProviderModelCapability({ provider: 'deepseek', model: 'deepseek-v4-pro' })?.provider).toBe('deepseek')
    expect(getProviderModelCapability({ provider: 'tokenplan', model: 'deepseek-v4-pro' })?.provider).toBe('tokenplan')
    expect(group.catalog_models!.some(model => /kimi|glm-5\.4/i.test(model.id))).toBe(false)
  })
  it('requires canonical selection ids and preserves thinking-only and unknown-tool boundaries', () => {
    expect(validateRuntimeProfile({ provider: 'tokenplan', model: 'glm-5.3', thinking_enabled: true }).errors.map(x => x.code)).toContain('MODEL_SELECTION_ID_REQUIRED')
    expect(validateRuntimeProfile({ provider: 'tokenplan', model: 'tokenplan/glm-5.3', thinking_enabled: false }).errors.map(x => x.code)).toContain('THINKING_CANNOT_BE_DISABLED')
    expect(validateRuntimeProfile({ provider: 'tokenplan', model: 'tokenplan/glm-5.3', thinking_enabled: true }).valid).toBe(true)
    const auto = getProviderModelCapability({provider:'tokenplan',model:'tokenplan/auto'})!
    expect(auto).toMatchObject({supportsTools:false,supportsParallelTools:false,supportsToolChoice:false,supportsThinking:false,supportsStructuredOutput:false})
    expect(validateRuntimeProfile({provider:'tokenplan',model:auto.model,tool_mode:'auto'}).valid).toBe(false)
    expect(validateRuntimeProfile({provider:'tokenplan',model:auto.model,tool_mode:'none'}).valid).toBe(true)
  })

  it('sends the direct DeepSeek wire id for a saved legacy deepseek-v4-flash selection', () => {
    const legacy = buildChatModelSelection({
      credentialId: 'credential-a', provider: 'deepseek', protocol: 'deepseek_chat_completions', nativeModel: 'deepseek-v4-flash',
    })
    const capability = getCapabilityByModel(legacy.selectionModel)
    // The saved token keeps its identity; only the wire id changes, and the capabilities stay known.
    expect(capability).toMatchObject({ model: legacy.selectionModel, nativeModel: 'deepseek-flash', provider: 'deepseek', supportsThinking: true })
    expect(capability?.capabilitiesUnknown).toBeUndefined()
    const canonical = buildChatModelSelection({
      credentialId: 'credential-a', provider: 'deepseek', protocol: 'deepseek_chat_completions', nativeModel: 'deepseek-flash',
    })
    expect(getCapabilityByModel(canonical.selectionModel)?.nativeModel).toBe('deepseek-flash')
    expect(resolveWireModelAlias('tokenplan', 'deepseek-v4-flash')).toBe('deepseek-v4-flash')
  })
})


describe('Token Plan context windows (decided 2026-11-09)', () => {
  it('registers documented context for every chat-available text model and leaves auto unavailable', () => {
    const group = listProviderCapabilityGroups().find(g => g.provider === 'tokenplan')!
    const offered = group.catalog_models!.filter(m => m.chat_available && m.modality === 'text')
    expect(offered).toHaveLength(14)
    for (const offer of offered) {
      const capability = getProviderModelCapability({ provider: 'tokenplan', model: offer.selection_model! })
      expect(capability?.contextWindow).toBe(offer.id.startsWith('glm-') ? 1_048_576 : 1_000_000)
    }
    expect(group.catalog_models!.find(m => m.id === 'auto')?.chat_available).toBe(false)
  })
})
