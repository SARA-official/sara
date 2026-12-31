import type {
  ProviderCapabilityGroup,
  ProviderKey,
  ProviderModelCapability,
  ThinkingBudgetCapability,
  ThinkingLevelCapability,
} from './types'

const deprecatedDeepSeekReason =
  'Deprecated DeepSeek alias. Use deepseek-v4-flash or deepseek-v4-pro.'

const deepSeekReasoningEfforts = ['low', 'medium', 'high', 'max', 'xhigh']

/**
 * Native DeepSeek levels (decided 2026-10-26 17:09 Vienna replaces presets).
 * Legacy medium/xhigh remain accepted aliases, never additional native levels.
 *
 * Source: https://api-docs.deepseek.com/api/create-chat-completion and
 * https://api-docs.deepseek.com/guides/thinking_mode, rechecked 2026-10-26:
 * "reasoning_effort ... Possible values: [none, low, high, max] ... The default effort is high.
 * For compatibility with existing software, minimal is accepted and mapped to low, and
 * medium / xhigh are accepted and mapped to high." So the model has three depths — low, high and
 * max. Compatibility aliases stay in `supportedReasoningEfforts` so saved profiles still validate.
 * `none` is not a level: off is sent as `thinking: {type: 'disabled'}`.
 * The reference names `deepseek-flash` and `deepseek-v4-pro`; `deepseek-v4-flash` is the legacy
 * name the same page says is served by that Flash model (finding F60).
 */
const deepSeekThinkingLevels: ThinkingLevelCapability[] = [
  { level: 'low', param: 'reasoning_effort', value: 'low' },
  { level: 'high', param: 'reasoning_effort', value: 'high' },
  { level: 'max', param: 'reasoning_effort', value: 'max' },
]

/**
 * Qwen3.8 thinking levels, as thinking budgets.
 *
 * Source: https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions
 * (page dated Sep 28, 2026; read 2026-10-08), parameter `reasoning_effort`, for "qwen3.8-max,
 * qwen3.8-max-0902, qwen3.8-flash, qwen3.8-2.4t-a95b, qwen3.8-27b": "reasoning_effort and
 * thinking_budget cannot be set at the same time. Setting both will cause an error. However, they
 * support mutual conversion: When thinking_budget is not set, the reasoning_effort levels are
 * automatically mapped to thinking_budget: low corresponds to 4096, medium corresponds to 16384,
 * and xhigh corresponds to 262144. When reasoning_effort is not set, thinking_budget is
 * automatically mapped back to reasoning_effort: 0–4096 corresponds to low, 4097–16384
 * corresponds to medium, and 16385–262144 corresponds to xhigh. When neither is set, the default
 * thinking_budget (131072) and default reasoning_effort (xhigh) are used."
 *
 * SARA sends the budget and never `reasoning_effort` for Qwen: one parameter, so the documented
 * "both set" error cannot happen, and the owner can also type any other number in the same field.
 * The three values are the provider's own equivalents of low / medium / xhigh, not SARA's choice.
 * The page documents this mapping for the 3.8 ids only — qwen3.7-plus therefore gets the budget
 * parameter (same page: `thinking_budget` "applies to ... Qwen3.7") but no levels and no range:
 * its default is "the model's maximum chain-of-thought length", which that page does not state.
 */
const qwen38ThinkingLevels: ThinkingLevelCapability[] = [
  { level: 'low', param: 'thinking_budget', value: 4096 },
  { level: 'medium', param: 'thinking_budget', value: 16384 },
  { level: 'high', param: 'thinking_budget', value: 262144 },
]
const qwen38ThinkingBudget: ThinkingBudgetCapability = {
  param: 'thinking_budget',
  min: 0,
  max: 262144,
  providerDefault: 131072,
}

const deepSeekThinkingBilling = {
  thinkingBilledAsOutput: true,
  // Thinking mode: replay is included in input when tools are supplied, ignored otherwise.
  thinkingReplayBilledAsInput: true,
  providerEffortLevels: ['low', 'high', 'max'],
  thinkingDocumentation: { source: 'https://api-docs.deepseek.com/guides/thinking_mode', checked_at: '2026-10-26' },
}

/**
 * Qwen billing facts, both from Alibaba Model Studio (read 2026-10-08):
 * - https://www.alibabacloud.com/help/en/model-studio/deep-thinking (dated Sep 28, 2026):
 *   "Thinking content is billed by Output Token."
 * - the API reference above, parameter `preserve_thinking`: "When enabled, the reasoning_content
 *   from the historical conversation is included in the input token count and is billed."
 *   It lists qwen3.8-max, qwen3.8-flash and qwen3.7-plus among the supported models.
 */
const qwenThinkingBilling = {
  thinkingBilledAsOutput: true,
  thinkingReplayBilledAsInput: true,
  thinkingDocumentation: { source: 'https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions', checked_at: '2026-10-26' },
} as const

export const PROVIDER_CAPABILITY_GROUPS: ProviderCapabilityGroup[] = [
  {
    provider: 'typesafe', label: 'TypeSafe / Jev (native intent evaluation)', activeSelectable: true,
    protocols: ['typesafe_systemone'], aliases: ['typesafe', 'jev'],
    warnings: ['Native noul probability judgments only; no prose, chat/tool calls, embeddings or streaming. Compatible only with intent-normalizer evaluation; use the native judgment gateway method.'],
    models: ['jev-1.13.0', 'jev-1.14.0', 'jev-latest', 'jev-preview'].map(model => ({
      provider: 'typesafe' as const, model, label: model, protocol: 'typesafe_systemone' as const,
      supportsTools: false, supportsParallelTools: false, supportsToolChoice: false,
      supportsReasoning: false, reasoningParamLocation: 'none' as const, supportedReasoningEfforts: [],
      supportsThinking: false, thinkingParamLocation: 'none' as const, supportedThinkingModes: [],
      requiresReasoningReplayForToolCalls: false, preservesNativeToolTranscript: false,
      supportsResponseFormatJson: false, supportsStructuredOutput: true, supportsStreaming: false,
      disabledParamsWhenThinking: [], contextWindow: 64_000,
      warnings: ['Official docs.typesafe.ai/api and /models (2026-10-17): native state/questions; noul answers only in SARA. Default64K request/32K per question; long-context header is not enabled. No user-facing text generation.'],
    })),
  },

  {
    provider: 'deepseek',
    label: 'DeepSeek',
    activeSelectable: true,
    protocols: ['deepseek_chat_completions'],
    aliases: ['deepseek'],
    warnings: [
      'DeepSeek thinking with tools requires the provider adapter path because reasoning_content must be replayed during tool loops.',
    ],
    models: [
      {
        provider: 'deepseek',
        model: 'deepseek-v4-flash',
        label: 'DeepSeek V4 Flash',
        protocol: 'deepseek_chat_completions',
        supportsTools: true,
        supportsParallelTools: false,
        supportsToolChoice: false,
        supportsReasoning: true,
        reasoningParamLocation: 'reasoning_effort',
        supportedReasoningEfforts: deepSeekReasoningEfforts,
        supportsThinking: true,
        thinkingParamLocation: 'thinking',
        supportedThinkingModes: ['enabled', 'disabled'],
        thinkingLevels: deepSeekThinkingLevels,
        ...deepSeekThinkingBilling,
        requiresReasoningReplayForToolCalls: true,
        preservesNativeToolTranscript: true,
        supportsResponseFormatJson: true,
        supportsStructuredOutput: true,
        supportsStreaming: true,
        contextWindow: 1_000_000,
        disabledParamsWhenThinking: [
          'temperature',
          'top_p',
          'presence_penalty',
          'frequency_penalty',
        ],
        // Output limit. Source: https://api-docs.deepseek.com/quick_start/pricing ("MAX OUTPUT /
        // MAXIMUM: 384K") and https://api-docs.deepseek.com/api/create-chat-completion ("The value
        // must be between 1 and 384K (393216). When not set, the default is 8K in non-thinking
        // mode, 64K in thinking mode (128K with reasoning_effort set to max)."), read 2026-10-08.
        // The omitted default is a hidden cap (issue 2078 was the older 4096 one), so the documented
        // maximum is sent whenever the owner set no limit.
        maxOutputTokens: 393_216,
        omittedMaxTokens: 'lower_default',
        warnings: [
          'Tool choice is treated as provider-default/auto only in the current runtime.',
          'Thinking with tools requires the provider adapter path so reasoning_content is preserved during continuation.',
        ],
      },
      {
        provider: 'deepseek',
        model: 'deepseek-v4-pro',
        label: 'DeepSeek V4 Pro',
        protocol: 'deepseek_chat_completions',
        supportsTools: true,
        supportsParallelTools: false,
        supportsToolChoice: false,
        supportsReasoning: true,
        reasoningParamLocation: 'reasoning_effort',
        supportedReasoningEfforts: deepSeekReasoningEfforts,
        supportsThinking: true,
        thinkingParamLocation: 'thinking',
        supportedThinkingModes: ['enabled', 'disabled'],
        thinkingLevels: deepSeekThinkingLevels,
        ...deepSeekThinkingBilling,
        requiresReasoningReplayForToolCalls: true,
        preservesNativeToolTranscript: true,
        supportsResponseFormatJson: true,
        supportsStructuredOutput: true,
        supportsStreaming: true,
        contextWindow: 1_000_000,
        disabledParamsWhenThinking: [
          'temperature',
          'top_p',
          'presence_penalty',
          'frequency_penalty',
        ],
        // Output limit. Source: https://api-docs.deepseek.com/quick_start/pricing ("MAX OUTPUT /
        // MAXIMUM: 384K") and https://api-docs.deepseek.com/api/create-chat-completion ("The value
        // must be between 1 and 384K (393216). When not set, the default is 8K in non-thinking
        // mode, 64K in thinking mode (128K with reasoning_effort set to max)."), read 2026-10-08.
        // The omitted default is a hidden cap (issue 2078 was the older 4096 one), so the documented
        // maximum is sent whenever the owner set no limit.
        maxOutputTokens: 393_216,
        omittedMaxTokens: 'lower_default',
        warnings: [
          'Thinking with tools requires the provider adapter path so reasoning_content is preserved during continuation.',
        ],
      },
      {
        provider: 'deepseek',
        model: 'deepseek-chat',
        label: 'DeepSeek Chat (deprecated alias)',
        protocol: 'deepseek_chat_completions',
        supportsTools: true,
        supportsParallelTools: false,
        supportsToolChoice: false,
        supportsReasoning: false,
        reasoningParamLocation: 'none',
        supportedReasoningEfforts: [],
        supportsThinking: false,
        thinkingParamLocation: 'none',
        supportedThinkingModes: [],
        requiresReasoningReplayForToolCalls: false,
        preservesNativeToolTranscript: false,
        supportsResponseFormatJson: true,
        supportsStructuredOutput: true,
        supportsStreaming: true,
        disabledParamsWhenThinking: [],
        deprecated: true,
        deprecatedReason: deprecatedDeepSeekReason,
        // Output maximum unknown: the id appears on no current DeepSeek page (read 2026-10-08), so
        // maxOutputTokens stays unset and no limit is sent for it.
      },
      {
        provider: 'deepseek',
        model: 'deepseek-reasoner',
        label: 'DeepSeek Reasoner (deprecated alias)',
        protocol: 'deepseek_chat_completions',
        supportsTools: false,
        supportsParallelTools: false,
        supportsToolChoice: false,
        supportsReasoning: true,
        reasoningParamLocation: 'reasoning_effort',
        supportedReasoningEfforts: deepSeekReasoningEfforts,
        supportsThinking: true,
        thinkingParamLocation: 'thinking',
        supportedThinkingModes: ['enabled'],
        requiresReasoningReplayForToolCalls: true,
        preservesNativeToolTranscript: false,
        supportsResponseFormatJson: true,
        supportsStructuredOutput: true,
        supportsStreaming: true,
        disabledParamsWhenThinking: [
          'temperature',
          'top_p',
          'presence_penalty',
          'frequency_penalty',
        ],
        deprecated: true,
        deprecatedReason: deprecatedDeepSeekReason,
        // Output maximum unknown: same as deepseek-chat above — unset, no limit is sent.
        advancedToolUseBlocked: true,
      },
    ],
  },
  {
    provider: 'zai',
    label: 'Z.AI',
    activeSelectable: true,
    protocols: ['zai_chat_completions'],
    aliases: ['zai', 'z.ai', 'zhipu', 'bigmodel'],
    warnings: ['z.ai is routed through the OpenAI-compatible SDK path today.'],
    models: [
      {
        provider: 'zai',
        model: 'glm-4.5',
        label: 'GLM 4.5',
        protocol: 'zai_chat_completions',
        supportsTools: true,
        supportsParallelTools: false,
        supportsToolChoice: false,
        supportsReasoning: false,
        reasoningParamLocation: 'none',
        supportedReasoningEfforts: [],
        supportsThinking: false,
        thinkingParamLocation: 'none',
        supportedThinkingModes: [],
        requiresReasoningReplayForToolCalls: false,
        preservesNativeToolTranscript: false,
        supportsResponseFormatJson: true,
        supportsStructuredOutput: true,
        supportsStreaming: true,
        disabledParamsWhenThinking: [],
        // Output limit. Source: https://docs.z.ai/guides/overview/concept-param ("Default
        // max_tokens and maximum supported max_tokens for each model: | glm-4.5 | 65536 | 98304 |"),
        // same row on https://docs.bigmodel.cn/cn/guide/start/concept-param, read 2026-10-08. The
        // omitted default (65536) is below the maximum, so the maximum is sent.
        maxOutputTokens: 98_304,
        omittedMaxTokens: 'lower_default',
      },
    ],
  },
  {
    provider: 'openrouter',
    label: 'OpenRouter',
    activeSelectable: true,
    protocols: ['openrouter_chat_completions'],
    aliases: ['openrouter', 'openrouter.ai'],
    warnings: [
      'OpenRouter is routed through its unified API and SARA pins GLM 5.2 to NovitaAI FP8.',
    ],
    models: [
      {
        provider: 'openrouter',
        model: 'z-ai/glm-5.2',
        label: 'Z.ai: GLM 5.2 via OpenRouter (Novita FP8)',
        protocol: 'openrouter_chat_completions',
        supportsTools: true,
        supportsParallelTools: false,
        supportsToolChoice: false,
        supportsReasoning: true,
        reasoningParamLocation: 'reasoning',
        supportedReasoningEfforts: ['high', 'xhigh'],
        // Carried over from supportedReasoningEfforts above, which predates this control; the two
        // values were not re-read against OpenRouter's documentation on 2026-10-08 (open item in
        // docs/progress/thinking-controls-2026-10-08.md). No new value is claimed here.
        thinkingLevels: [
          { level: 'high', param: 'reasoning_effort', value: 'high' },
          { level: 'max', param: 'reasoning_effort', value: 'xhigh' },
        ],
        supportsThinking: false,
        thinkingParamLocation: 'none',
        supportedThinkingModes: [],
        requiresReasoningReplayForToolCalls: true,
        preservesNativeToolTranscript: false,
        supportsResponseFormatJson: true,
        supportsStructuredOutput: true,
        supportsStreaming: true,
        contextWindow: 1_000_000,
        disabledParamsWhenThinking: [],
        // Output limit of the pinned endpoint. Source:
        // https://openrouter.ai/api/v1/models/z-ai/glm-5.2/endpoints (tag "novita/fp8":
        // "max_completion_tokens": 131072), read 2026-10-08. OpenRouter forwards an absent
        // max_tokens unchanged (https://openrouter.ai/docs/api-reference/parameters: "the provider
        // applies its own default"); what Novita then applies is documented nowhere we could read,
        // so the endpoint maximum is sent rather than trusting an unknown default. Other endpoints
        // of this model have different limits — re-read this when the provider pin changes.
        maxOutputTokens: 131_072,
        omittedMaxTokens: 'unverified',
        warnings: [
          'Reasoning is kept off in the default optional profile because OpenRouter hidden reasoning should not be combined with tool loops until transcript replay is explicitly supported.',
          'Requests are pinned with provider.only=novita, quantizations=fp8, and allow_fallbacks=false.',
        ],
      },
    ],
  },
  {
    provider: 'openai',
    label: 'OpenAI',
    activeSelectable: true,
    protocols: ['openai_chat_completions', 'openai_responses'],
    aliases: ['openai'],
    warnings: ['Read-in models use the credential-bound OpenAI chat-completions transport; unknown capabilities remain explicit.'],
    models: [],
  },
  {
    provider: 'google',
    label: 'Google Gemini',
    activeSelectable: true,
    protocols: ['openai_chat_completions'],
    aliases: ['google', 'gemini'],
    warnings: ['Gemini uses Google’s OpenAI-compatible chat-completions endpoint; model capability facts come from the read-in catalog.'],
    models: [],
  },
  {
    // Alibaba Cloud's DashScope compatible-mode endpoint speaks the OpenAI
    // chat-completions protocol, so Qwen reuses that adapter rather than
    // getting one of its own. The provider key matches the credential's
    // provider_name ('qwen'), which is how the runtime finds the right key.
    provider: 'qwen',
    label: 'Qwen (Alibaba Cloud)',
    activeSelectable: true,
    protocols: ['openai_chat_completions'],
    aliases: ['qwen', 'dashscope', 'aliyun'],
    warnings: [
      'Qwen is reached through the OpenAI-compatible SDK path against the tenant key’s base URL; there is no Qwen-specific adapter.',
      'Tool support is taken from Alibaba Model Studio’s Function Calling documentation, which lists the Qwen-Max, Qwen-Plus and Qwen-Flash series as supporting it. Nothing here is inferred from another provider.',
      'parallel_tool_calls is enabled only for qwen3.8-flash after a thinking-off tenant-gateway probe returned two native calls and accepted their matched continuation. Other tiers and tool_choice remain unmeasured and off; accepted parameters alone do not prove reliable tool turns.',
      'The declared 129,024-token context is the default usable input in compatible mode. These models advertise up to 1M only when max_input_tokens is raised, which SARA does not send — declaring 1M here would let a transcript grow past what the endpoint will accept. Raise this together with that parameter, never alone.',
      'Thinking is taken from Model Studio’s “Use deep thinking models via API” page, which names qwen3.8-max, qwen3.7-plus and qwen3.8-flash individually in its hybrid-thinking model lists and shows enable_thinking on the OpenAI-compatible endpoint for each. It is declared per tier from that list, not inferred from the Qwen3 family.',
      'reasoning_effort is deliberately not sent for any Qwen tier. Model Studio’s API reference (dated Sep 28, 2026) documents it for the 3.8 ids and states that reasoning_effort and thinking_budget in the same call are an error, with a fixed conversion between them (low = 4096, medium = 16384, xhigh = 262144). SARA therefore sends the one parameter that also accepts a free number — thinking_budget — and expresses the levels through it (thinkingLevels); reasoningParamLocation stays none so the two can never meet in one request.',
      'Thinking is replayed for Qwen tool turns through the OpenAI-compatible preserve_thinking parameter. SARA captures reasoning_content as provider-scoped protocol state, sends it back unchanged only to Qwen, and records only bounded counts/usage metadata outside the provider request. requiresReasoningReplayForToolCalls stays on as the capability contract; GLM/OpenRouter replay remain deferred.',
      'Ids are pinned to Model Studio’s versioned tier by owner ruling: the picker must never hide which version runs. A stable alias such as qwen-plus is a blackbox — it silently follows whatever Alibaba currently serves, so the settings page could not answer "3.7 or 3.8?". Dated snapshots are the opposite failure and churn constantly. When Alibaba ships a new version, bump these deliberately rather than letting an alias move underneath the workspace.',
      'The three tiers are deliberately not on one version: max and flash are at 3.8, plus is at 3.7, which is what Model Studio currently lists.',
    ],
    models: [
      {
        provider: 'qwen',
        model: 'qwen3.8-max',
        label: 'Qwen3.8 Max',
        protocol: 'openai_chat_completions',
        supportsTools: true,
        supportsParallelTools: false,
        supportsToolChoice: false,
        supportsReasoning: false,
        reasoningParamLocation: 'none',
        supportedReasoningEfforts: [],
        supportsThinking: true,
        thinkingParamLocation: 'enable_thinking',
        supportedThinkingModes: ['enabled', 'disabled'],
        thinkingLevels: qwen38ThinkingLevels,
        providerEffortLevels: ['low', 'medium', 'xhigh'],
        thinkingBudget: qwen38ThinkingBudget,
        ...qwenThinkingBilling,
        requiresReasoningReplayForToolCalls: true,
        preservesNativeToolTranscript: true,
        supportsResponseFormatJson: true,
        supportsStructuredOutput: true,
        supportsStreaming: true,
        contextWindow: 129_024,
        disabledParamsWhenThinking: [],
        // Output limit. Source: https://www.alibabacloud.com/help/en/model-studio/qwen3-8-max ("Max
        // Output Length 131072 / Max Output Length (Thinking Mode) 131072") and
        // https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions
        // (max_tokens: "The default and maximum values are both the model's maximum output
        // length."), read 2026-10-08. Omitting the field already yields the maximum, so nothing is
        // sent unless the owner sets a limit.
        maxOutputTokens: 131_072,
        omittedMaxTokens: 'model_maximum',
      },
      {
        provider: 'qwen',
        model: 'qwen3.7-plus',
        label: 'Qwen3.7 Plus',
        protocol: 'openai_chat_completions',
        supportsTools: true,
        supportsParallelTools: false,
        supportsToolChoice: false,
        supportsReasoning: false,
        reasoningParamLocation: 'none',
        supportedReasoningEfforts: [],
        supportsThinking: true,
        thinkingParamLocation: 'enable_thinking',
        supportedThinkingModes: ['enabled', 'disabled'],
        thinkingBudget: { param: 'thinking_budget' },
        ...qwenThinkingBilling,
        requiresReasoningReplayForToolCalls: true,
        preservesNativeToolTranscript: true,
        supportsResponseFormatJson: true,
        supportsStructuredOutput: true,
        supportsStreaming: true,
        contextWindow: 129_024,
        disabledParamsWhenThinking: [],
        // Output limit. Source: https://www.alibabacloud.com/help/en/model-studio/qwen3-7-plus ("Max
        // Output Length 131072 / Max Output Length (Thinking Mode) 131072") and
        // https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions
        // (max_tokens: "The default and maximum values are both the model's maximum output
        // length."), read 2026-10-08. Omitting the field already yields the maximum, so nothing is
        // sent unless the owner sets a limit.
        maxOutputTokens: 131_072,
        omittedMaxTokens: 'model_maximum',
      },
      {
        provider: 'qwen',
        model: 'qwen3.8-flash',
        label: 'Qwen3.8 Flash',
        protocol: 'openai_chat_completions',
        supportsTools: true,
        supportsParallelTools: true,
        supportsToolChoice: true,
        supportsReasoning: false,
        reasoningParamLocation: 'none',
        supportedReasoningEfforts: [],
        supportsThinking: true,
        thinkingParamLocation: 'enable_thinking',
        supportedThinkingModes: ['enabled', 'disabled'],
        thinkingLevels: qwen38ThinkingLevels,
        providerEffortLevels: ['low', 'medium', 'xhigh'],
        thinkingBudget: qwen38ThinkingBudget,
        ...qwenThinkingBilling,
        requiresReasoningReplayForToolCalls: true,
        preservesNativeToolTranscript: true,
        supportsResponseFormatJson: true,
        supportsStructuredOutput: true,
        supportsStreaming: true,
        // Exact model limits, read 2026-10-21:
        // https://www.alibabacloud.com/help/en/model-studio/qwen3-8-flash
        // Token Plan exposes this same model/endpoint (not a separate 128k model):
        // https://www.alibabacloud.com/help/en/model-studio/qwen-code
        contextWindow: 1_000_000,
        maxInputTokens: 991_808,
        maxThinkingInputTokens: 983_616,
        disabledParamsWhenThinking: [],
        // Output limit. Source: https://www.alibabacloud.com/help/en/model-studio/qwen3-8-flash ("Max
        // Output Length 131072 / Max Output Length (Thinking Mode) 131072") and
        // https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions
        // (max_tokens: "The default and maximum values are both the model's maximum output
        // length."), read 2026-10-08. Omitting the field already yields the maximum, so nothing is
        // sent unless the owner sets a limit.
        maxOutputTokens: 131_072,
        omittedMaxTokens: 'model_maximum',
      },
    ],
  },
  {
    provider: 'anthropic',
    label: 'Anthropic',
    activeSelectable: true,
    protocols: ['anthropic_messages'],
    aliases: ['anthropic'],
    warnings: ['Read-in models use the native Anthropic Messages adapter; unknown capabilities remain explicit.'],
    // Claude Haiku 4.5 convenience alias and its pinned snapshot are the same model.
    // Source (read 2026-11-08): https://platform.claude.com/docs/en/models/haiku-4-5/overview
    // Model IDs lists both; Max output is 64K tokens. Keep other capability flags at the
    // existing read-in defaults: this registration declares identity, label and documented limits.
    models: ['claude-haiku-4-5', 'claude-haiku-4-5-20251001'].map(model => ({
      provider: 'anthropic', model, label: 'Claude Haiku 4.5', protocol: 'anthropic_messages',
      capabilitiesUnknown: true,
      maxOutputTokens: 64_000, omittedMaxTokens: 'required',
      // Same Haiku 4.5 alias/snapshot: 200K context; source read 2026-11-09:
      // https://platform.claude.com/docs/en/models/haiku-4-5/overview
      contextWindow: 200_000,
      supportsTools: false, supportsParallelTools: false, supportsToolChoice: false,
      supportsReasoning: false, reasoningParamLocation: 'none', supportedReasoningEfforts: [],
      supportsThinking: false, thinkingParamLocation: 'none', supportedThinkingModes: [],
      requiresReasoningReplayForToolCalls: false, preservesNativeToolTranscript: true,
      supportsResponseFormatJson: false, supportsStructuredOutput: false, supportsStreaming: false,
      disabledParamsWhenThinking: [],
    } satisfies ProviderModelCapability)),
  },
]

/**
 * Direct DeepSeek API id for the Flash model. Measured 2026-10-26: GET https://api.deepseek.com/models
 * lists exactly `deepseek-flash` and `deepseek-v4-pro`; `deepseek-v4-flash` is only the legacy name.
 * The id is registered under provider `deepseek` with the same capabilities as the legacy entry, so it
 * resolves to the tenant's direct DeepSeek credential and sends the thinking-off control.
 */
{
  const deepseek = PROVIDER_CAPABILITY_GROUPS.find(group => group.provider === 'deepseek')
  const flash = deepseek?.models.find(model => model.model === 'deepseek-v4-flash')
  if (deepseek && flash && !deepseek.models.some(model => model.model === 'deepseek-flash')) {
    deepseek.models.push({ ...flash, model: 'deepseek-flash', label: 'DeepSeek Flash' })
  }
}

/** Actual Token Plan endpoint /models, 2026-10-25: complete 20 entries, has_more=false.
 * Entitlement/modality (read 2026-10-25):
 * https://www.alibabacloud.com/help/en/model-studio/token-plan-personal-overview
 * Wire controls: /deep-thinking, /deepseek-api and /glm (read 2026-10-17).
 * No Team-only models or paid-provider capabilities are inferred into this subscription.
 */
const tokenPlanTextModels = [
  'qwen3.7-max', 'qwen3.7-plus', 'qwen3.6-flash', 'glm-5.2', 'deepseek-v4-pro',
  'deepseek-v4-flash-0731', 'qwen3.8-max', 'qwen3.8-flash', 'deepseek-v4.1-flash', 'glm-5.3', 'auto',
  'deepseek-v4-pro-0813', 'deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-1214',
  // Token Plan Personal lists qwen4-max (overview page updated 2026-12-08, read 2026-12-08):
  // https://www.alibabacloud.com/help/en/model-studio/token-plan-personal-overview
  'qwen4-max',
]

/** Output-only inheritance: never infer other endpoint capabilities from a different provider. */
export function tokenPlanOutputLimit(nativeModel: string): { maxOutputTokens: number; source: string } {
  // Model Studio DeepSeek API, default parameter table + shared V4 output maximum, read 2026-11-08:
  // https://www.alibabacloud.com/help/en/model-studio/deepseek-api
  if (['deepseek-v4-pro', 'deepseek-v4-pro-0813', 'deepseek-v4-flash-0731',
    'deepseek-v4.1-flash', 'deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-1214'].includes(nativeModel))
    return { maxOutputTokens: 393_216, source: 'model_studio:deepseek_v4' }
  // Exact Model Studio model cards, Context Limits, read 2026-11-08 (Singapore supported):
  // https://help.aliyun.com/en/model-studio/qwen3-7-max
  // https://help.aliyun.com/en/model-studio/qwen3-6-flash
  if (nativeModel === 'qwen3.7-max') return { maxOutputTokens: 131_072, source: 'model_studio:qwen3_7_max' }
  if (nativeModel === 'qwen3.6-flash') return { maxOutputTokens: 65_536, source: 'model_studio:qwen3_6_flash' }
  // Exact model card, "Maximum Output" without thinking mode 131,072 (page updated 2026-12-07, read 2026-12-08):
  // https://www.alibabacloud.com/help/en/model-studio/qwen4-max
  if (nativeModel === 'qwen4-max') return { maxOutputTokens: 131_072, source: 'model_studio:qwen4_max' }
  const native = PROVIDER_CAPABILITY_GROUPS.filter(group => ['deepseek', 'zai', 'qwen'].includes(group.provider))
    .flatMap(group => group.models).find(model => (model.nativeModel ?? model.model) === nativeModel)
  if (native?.maxOutputTokens && Number.isInteger(native.maxOutputTokens) && native.maxOutputTokens > 0)
    return { maxOutputTokens: native.maxOutputTokens, source: `native_registry:${native.provider}/${nativeModel}` }
  // Explicit SARA request cap, NOT a claimed provider maximum. The Token Plan/GLM docs do not
  // specify an output maximum for glm-5.2/glm-5.3 or auto's routed model. 32768 gives memory
  // proposals room without assuming the 128K/384K maximum of another model. Owner/profile
  // explicit limits still take precedence. This prevents pre-dispatch failure (08.11. 12:23Z).
  return { maxOutputTokens: 32_768, source: 'sara_request_cap:unknown_output_maximum' }
}
/** Context only: exact Token Plan identities, not inherited transport/thinking claims. */
export function tokenPlanContextWindow(nativeModel: string): { contextWindow: number; source: string } | null {
  // Token Plan Personal lists these exact model IDs (Singapore), read 2026-11-09:
  // https://www.alibabacloud.com/help/en/model-studio/token-plan-personal-overview
  // Context Limits in each exact Model Studio model card, read 2026-11-09:
  // https://www.alibabacloud.com/help/en/model-studio/qwen3-7-max
  // https://www.alibabacloud.com/help/en/model-studio/qwen3-7-plus
  // https://www.alibabacloud.com/help/en/model-studio/qwen3-6-flash
  // https://www.alibabacloud.com/help/en/model-studio/qwen3-8-max
  // https://www.alibabacloud.com/help/en/model-studio/qwen3-8-flash
  const qwenCards: Record<string, string> = {
    'qwen3.7-max': 'qwen3-7-max', 'qwen3.7-plus': 'qwen3-7-plus',
    'qwen3.6-flash': 'qwen3-6-flash', 'qwen3.8-max': 'qwen3-8-max', 'qwen3.8-flash': 'qwen3-8-flash',
    // Context Length 1,000,000 (page updated 2026-12-07, read 2026-12-08):
    // https://www.alibabacloud.com/help/en/model-studio/qwen4-max
    'qwen4-max': 'qwen4-max',
  }
  if (Object.hasOwn(qwenCards, nativeModel)) return { contextWindow: 1_000_000,
    source: `https://www.alibabacloud.com/help/en/model-studio/${qwenCards[nativeModel]}` }
  // https://www.alibabacloud.com/help/en/model-studio/glm-5-2
  // https://www.alibabacloud.com/help/en/model-studio/glm-5-3
  // Exact Context Window is 1048576, not the rounded "1M" headline (read 2026-11-09).
  if (nativeModel === 'glm-5.2' || nativeModel === 'glm-5.3') return { contextWindow: 1_048_576,
    source: `https://www.alibabacloud.com/help/en/model-studio/${nativeModel.replace('.', '-')}` }
  // Token Plan confirms the same V4 Flash 0731 identity, not today's direct-API Flash alias:
  // https://www.alibabacloud.com/help/en/model-studio/token-plan-personal-overview
  // https://huggingface.co/deepseek-ai/DeepSeek-V4-Flash-0731 (official V4 Flash release;
  // million-token V4 context). This permits the existing V4-family 1000000 API value.
  // Read 2026-11-09; no claim that 0731 is the current direct-API Flash snapshot.
  if (nativeModel === 'deepseek-v4-flash-0731') return { contextWindow: 1_000_000,
    source: 'https://huggingface.co/deepseek-ai/DeepSeek-V4-Flash-0731' }
  // Exact base + snapshot Context Limits share the model card; read 2026-11-09:
  // https://www.alibabacloud.com/help/en/model-studio/deepseek-v4-pro
  // https://www.alibabacloud.com/help/en/model-studio/deepseek-v4-1-flash
  if (['deepseek-v4-pro', 'deepseek-v4-pro-0813'].includes(nativeModel)) return { contextWindow: 1_000_000,
    source: 'https://www.alibabacloud.com/help/en/model-studio/deepseek-v4-pro' }
  if (['deepseek-v4.1-flash', 'deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-1214'].includes(nativeModel)) return { contextWindow: 1_000_000,
    source: 'https://www.alibabacloud.com/help/en/model-studio/deepseek-v4-1-flash' }
  // Token Plan documents auto routing, but no fixed context guarantee. Do not invent one;
  // an unresolved context cannot be offered for chat (no implicit 128000 fallback).
  return null
}
const tokenPlanMediaModels = [
  { id: 'wan2.7-image', modality: 'image' as const },
  { id: 'wan2.7-image-pro', modality: 'image' as const },
  { id: 'qwen-audio-3.0-tts-plus', modality: 'audio' as const },
  { id: 'qwen-audio-3.0-realtime-plus', modality: 'audio' as const },
  { id: 'wan3.0-video', modality: 'video' as const },
  { id: 'qwen-audio-3.0-asr-flash', modality: 'audio' as const },
  { id: 'qwen-image-3.0-pro', modality: 'image' as const },
]
PROVIDER_CAPABILITY_GROUPS.push({
  provider: 'tokenplan', label: 'Alibaba Token Plan', activeSelectable: true,
  protocols: ['openai_chat_completions'], aliases: ['tokenplan'],
  warnings: [
    'Only the exact stored Token Plan Singapore endpoint is eligible. Paid Qwen, DeepSeek and GLM credentials are separate bindings.',
    'Catalog membership does not add media transports or provider Harness tools.',
  ],
  catalog_models: [
    ...tokenPlanTextModels.map(id => ({ id, label: id, modality: 'text' as const, includedInTokenPlan: true,
      selection_model: `tokenplan/${id}`, chat_available: tokenPlanContextWindow(id) !== null,
      limitation: id === 'auto' ? 'No documented fixed context window for automatic routing; unavailable in chat.' : null })),
    ...tokenPlanMediaModels.map(({ id, modality }) => ({ id, label: id, modality, includedInTokenPlan: true,
      selection_model: null, chat_available: false,
      limitation: 'Medienmodell: In SARA nicht für den Chat verfügbar.' })),
  ],
  models: tokenPlanTextModels.map(id => {
    const existing = PROVIDER_CAPABILITY_GROUPS.find(group => group.provider === 'qwen')?.models.find(model => model.model === id)
    const auto = id === 'auto', onlyThinking = id === 'glm-5.3', qwen = id.startsWith('qwen'), glm = id.startsWith('glm')
    // /deepseek-api, read 2026-10-25: Pro-0813 supports low; undated Pro maps it to high.
    // Token Plan Singapore /chat/completions probe, 2026-11-10 18:10 Vienna: exact 1017
    // accepted medium, json_object, and both (3 HTTP 200s; reasoning_content + parsed JSON).
    // Acceptance does not prove medium is honored; the provider may map it to another effort.
    // Evidence: internal notes json_schema is untested.
    const efforts = id === 'deepseek-v4-pro' ? ['high', 'max']
      : (id === 'deepseek-v4.1-flash-1017' || id === 'deepseek-v4.1-flash-1214') ? ['low', 'medium', 'high', 'max'] : ['low', 'high', 'max']
    return {
      ...(existing ?? {}), provider: 'tokenplan', model: `tokenplan/${id}`, nativeModel: id, label: id,
      maxOutputTokens: tokenPlanOutputLimit(id).maxOutputTokens,
      contextWindow: tokenPlanContextWindow(id)?.contextWindow,
      includedInTokenPlan: true, protocol: 'openai_chat_completions',
      supportsTools: !auto, supportsParallelTools: existing?.supportsParallelTools ?? false,
      // Exact Token Plan Singapore 0731 probe, 2026-11-12: thinking off,
      // named memory_commit accepted (HTTP200, native tool_calls, 1498+144 tokens).
      // Evidence: internal notes
      // This is not inherited into paid DeepSeek/Qwen or other Token Plan models.
      supportsToolChoice: id === 'deepseek-v4-flash-0731' || (existing?.supportsToolChoice ?? false),
      // "the default is high" (read 2026-12-30, page of 2026-12-28): .../model-studio/deepseek-api; the model
      // card .../model-studio/deepseek-v4-1-flash names 1214 and 1017 as its snapshots.
      ...(id.startsWith('deepseek-v4.1-flash') ? { defaultReasoningEffort: 'high' } : {}),
      supportsReasoning: !auto && !qwen, reasoningParamLocation: !auto && !qwen ? 'reasoning_effort' : 'none',
      supportedReasoningEfforts: auto || qwen ? [] : (id === 'glm-5.2' ? ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] : efforts),
      ...(!auto && !qwen ? { providerEffortLevels: id === 'glm-5.2' ? ['high', 'max'] : efforts } : {}),
      thinkingDocumentation: { source: 'https://www.alibabacloud.com/help/en/model-studio/qwen-api-via-openai-chat-completions', checked_at: '2026-10-26' },
      supportsThinking: !auto, thinkingParamLocation: auto || onlyThinking ? 'none' : 'enable_thinking',
      supportedThinkingModes: auto ? [] : onlyThinking ? ['enabled'] : ['enabled', 'disabled'],
      ...(existing?.thinkingLevels ? { thinkingLevels: existing.thinkingLevels } : !auto && !qwen ? {
        thinkingLevels: efforts.map(value => ({ level: value as 'low' | 'medium' | 'high' | 'max', param: 'reasoning_effort' as const, value })),
      } : {}),
      requiresReasoningReplayForToolCalls: existing?.requiresReasoningReplayForToolCalls ?? false, preservesNativeToolTranscript: !auto,
      supportsResponseFormatJson: (id === 'deepseek-v4.1-flash-1017' || id === 'deepseek-v4.1-flash-1214') ? true : (existing?.supportsResponseFormatJson ?? false),
      supportsStructuredOutput: existing?.supportsStructuredOutput ?? false,
      supportsStreaming: existing?.supportsStreaming ?? false,
      disabledParamsWhenThinking: existing?.disabledParamsWhenThinking ?? [],
      ...(glm ? { toolStream: true } : {}),
      warnings: auto ? ['Underlying auto routing and custom-tool/thinking/structured-output capabilities are not verified.'] : [
        'Custom function calling and thinking controls are documented for this exact ID; parallel tools and tool_choice stay off unless already measured for the exact model on this endpoint.',
        'Received reasoning_content is preserved as opaque provider-scoped protocol state; a Token Plan DeepSeek replay requirement is not inferred from the paid native API.',
      ],
    } satisfies ProviderModelCapability
  }),
})

export const PROVIDER_MODEL_CAPABILITIES: ProviderModelCapability[] =
  PROVIDER_CAPABILITY_GROUPS.flatMap((group) => group.models)

/**
 * Every credential name a provider key may legitimately be stored under, in
 * preference order: the caller's own spelling, then the registry key, then the
 * group's remaining aliases.
 *
 * The invariant this repo wants is that a provider key doubles as the stored
 * credential's `provider_name` — 'qwen' the registry key is 'qwen' the stored
 * name, which is why Qwen resolves. z.ai predates that rule: the registry key
 * is 'zai' while credentials added before it are named 'zhipu', so a GLM
 * runtime profile normalises to 'zai' and then finds no key at dispatch.
 * Credential lookup consults this list so both spellings resolve, and so the
 * code is correct before and after the 'zhipu' -> 'zai' data rename.
 */
export function providerCredentialNames(value: string | null | undefined): string[] {
  const normalized = value?.trim().toLowerCase()
  if (!normalized) return []

  const key = normalizeProviderKey(normalized)
  const group = key ? PROVIDER_CAPABILITY_GROUPS.find((entry) => entry.provider === key) : undefined

  return [...new Set([normalized, ...(key ? [key] : []), ...(group ? group.aliases : [])])]
}

/**
 * Alias -> provider key, built from the registry itself.
 *
 * This was a hand-written if-chain, and it drifted: it mapped 'zhipu', 'z.ai'
 * and 'bigmodel' onto 'zai' but never mapped 'zai' onto itself, so the one
 * spelling that is the group's own key normalised to null. Capability lookup
 * then found no GLM model for provider 'zai' and a GLM runtime profile failed
 * validation under every spelling. Seeding the table from each group's key and
 * aliases makes a canonical key self-normalising by construction, so a provider
 * added to the registry cannot drift out of normalisation again.
 */
const PROVIDER_KEY_BY_ALIAS: ReadonlyMap<string, ProviderKey> = new Map(
  PROVIDER_CAPABILITY_GROUPS.flatMap((group) =>
    [group.provider, ...group.aliases].map(
      (alias) => [alias.trim().toLowerCase(), group.provider] as const
    )
  )
)

export function normalizeProviderKey(value: string | null | undefined): ProviderKey | null {
  const normalized = value?.trim().toLowerCase()
  if (!normalized) return null
  return PROVIDER_KEY_BY_ALIAS.get(normalized) ?? null
}
