import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getAuthHeaders } from '@/lib/auth-utils'
import {
  buildApprovedEmbeddingModelOptions,
  buildApprovedRuntimeModelOptions,
  buildChatRuntimeModelOptions,
  findRuntimeModelAlias,
  getAiRuntimeCapabilities,
  type KnowledgeEmbeddingModelCapability,
  type ProviderCapabilityGroup,
  type ProviderModelCapability,
} from './ai-runtime'

vi.mock('@/lib/auth-utils', () => ({ getAuthHeaders: vi.fn() }))

const fetchMock = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('fetch', fetchMock)
})

function runtimeModel(
  provider: string,
  model: string,
  label: string,
  deprecated: boolean
): ProviderModelCapability {
  return {
    provider,
    model,
    label,
    protocol: 'openai',
    supportsTools: false,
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
    supportsResponseFormatJson: false,
    supportsStructuredOutput: false,
    supportsStreaming: false,
    disabledParamsWhenThinking: [],
    deprecated,
  }
}

describe('Workspace AI catalog selectors', () => {
  it('builds searchable model choices only from active, non-deprecated catalog entries', () => {
    const groups: ProviderCapabilityGroup[] = [
      {
        provider: 'approved',
        label: 'Approved Provider',
        activeSelectable: true,
        protocols: [],
        aliases: [],
        warnings: [],
        models: [
          runtimeModel('approved', 'approved-model', 'Approved Model', false),
          runtimeModel('approved', 'retired-model', 'Retired Model', true),
        ],
      },
      {
        provider: 'hidden',
        label: 'Hidden Provider',
        activeSelectable: false,
        protocols: [],
        aliases: [],
        warnings: [],
        models: [runtimeModel('hidden', 'provider-discovered-only', 'Discovered', false)],
      },
    ]

    expect(buildApprovedRuntimeModelOptions(groups)).toEqual([
      {
        value: 'approved-model',
        label: 'Approved Model · Approved Provider',
        searchText: 'Approved Model Approved Provider approved-model approved',
      },
    ])
  })

  it('keeps the old model list when the optional catalog is absent and groups only executable included text models', () => {
    const groups: ProviderCapabilityGroup[] = [
      {
        provider: 'first',
        label: 'First Provider',
        activeSelectable: true,
        protocols: [],
        aliases: [],
        warnings: [],
        models: [runtimeModel('first', 'first-model', 'First Model', false)],
      },
      {
        provider: 'tokenplan',
        label: 'Alibaba Token Plan',
        activeSelectable: true,
        protocols: ['openai_chat_completions'],
        aliases: [],
        warnings: [],
        models: [
          {
            ...runtimeModel('tokenplan', 'tokenplan/qwen3.8-max', 'Qwen 3.8 Max', false),
            nativeModel: 'qwen3.8-max',
            includedInTokenPlan: true,
          },
        ],
        catalog_models: [
          {
            id: 'qwen3.8-max',
            label: 'Qwen 3.8 Max',
            modality: 'text',
            includedInTokenPlan: true,
            selection_model: 'tokenplan/qwen3.8-max',
            chat_available: true,
            limitation: null,
          },
          {
            id: 'wan2.7-image',
            label: 'Wan 2.7 Image',
            modality: 'image',
            includedInTokenPlan: true,
            selection_model: null,
            chat_available: false,
            limitation: 'Dedicated image API; this runtime has no image-generation transport.',
          },
        ],
      },
      {
        provider: 'last',
        label: 'Last Provider',
        activeSelectable: true,
        protocols: [],
        aliases: [],
        warnings: [],
        models: [runtimeModel('last', 'last-model', 'Last Model', false)],
      },
    ]

    const withoutOptionalDto: ProviderCapabilityGroup[] = groups.map(
      ({ catalog_models: _catalog, ...group }) => group
    )
    const existingChoices = buildApprovedRuntimeModelOptions(withoutOptionalDto)
    expect(buildChatRuntimeModelOptions(withoutOptionalDto, 'Included in the Token Plan')).toEqual(
      existingChoices
    )

    const choices = buildChatRuntimeModelOptions(groups, 'Included in the Token Plan')
    expect(choices.map((choice) => choice.value)).toEqual([
      'first-model',
      'last-model',
      'tokenplan/qwen3.8-max',
    ])
    expect(choices[2]).toMatchObject({
      value: 'tokenplan/qwen3.8-max',
      label: 'Qwen 3.8 Max',
      groupLabel: 'Included in the Token Plan',
    })
  })

  it('filters embedding choices by the selected approved provider', () => {
    const models: KnowledgeEmbeddingModelCapability[] = [
      { provider: 'jina', model: 'jina-approved', label: 'Jina Approved' },
      { provider: 'openai', model: 'openai-approved', label: 'OpenAI Approved' },
    ]

    expect(buildApprovedEmbeddingModelOptions(models, 'jina').map((item) => item.value)).toEqual([
      'jina-approved',
    ])
  })
})

describe('Workspace AI request cancellation', () => {
  it('honors a pre-aborted signal before acquiring authentication headers', async () => {
    const controller = new AbortController()
    controller.abort()

    await expect(getAiRuntimeCapabilities(controller.signal)).rejects.toMatchObject({
      name: 'AbortError',
    })
    expect(getAuthHeaders).not.toHaveBeenCalled()
    expect(fetchMock).not.toHaveBeenCalled()
  })
})


describe('saved server-bound catalog aliases', () => {
  it('recognizes the saved selector without decoding or confusing another credential', () => {
    const alias = { id: 'old-native-name', selection_model: 'opaque-old-credential-a', message: 'Gültiger alter Name.' }
    const groups = [{ catalog_models: [{ chat_available: true, legacy_aliases: [alias] }] }] as ProviderCapabilityGroup[]
    expect(findRuntimeModelAlias(groups, 'opaque-old-credential-a')).toBe(alias)
    expect(findRuntimeModelAlias(groups, 'old-native-name')).toBe(alias)
    expect(findRuntimeModelAlias(groups, 'opaque-old-credential-b')).toBeUndefined()
    expect(findRuntimeModelAlias(groups, 'missing-model')).toBeUndefined()
    groups[0].catalog_models![0].chat_available = false
    expect(findRuntimeModelAlias(groups, 'opaque-old-credential-a')).toBeUndefined()
  })
})
