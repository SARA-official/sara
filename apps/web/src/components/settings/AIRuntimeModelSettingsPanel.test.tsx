import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getKnowledgeOverview } from '@/lib/api/knowledge'
import {
  getAiRuntimeCapabilities,
  getAiRuntimeBindings,
  getAiRuntimeProfiles,
  getAiRuntimeWorkloads,
  createAiRuntimeBinding,
  updateAiRuntimeProfile,
  type AIWorkloadSettingsProjection,
  type RuntimeProfile,
} from '@/lib/api/ai-runtime'
import { AIRuntimeModelSettingsPanel, describeSaveError } from './AIRuntimeModelSettingsPanel'
import enSettings from '../../../messages/en/settings.json'
import { formatAIRuntimeSaveWarnings } from './aiRuntimeSaveWarnings'

describe('AI runtime save warnings', () => {
  it('formats the partial save with its stable error code', () => {
    const warnings = [{ code: 'SYNC_FAILED', message: 'Runtime profile was not updated.' }]
    expect(formatAIRuntimeSaveWarnings(warnings, key => enSettings.integrationErrors[key as keyof typeof enSettings.integrationErrors])).toBe(
      enSettings.integrationErrors.partial + ' (SYNC_FAILED)'
    )
  })
})

vi.mock('next-intl', () => ({
  useLocale: () => 'en',
  useTranslations: (ns: string) => {
    const translate = (key: string) => ns === 'settings.integrationErrors'
      ? enSettings.integrationErrors[key as keyof typeof enSettings.integrationErrors] : key
    translate.has = () => false
    return translate
  },
}))
vi.mock('@/lib/api-config', () => ({ getApiBaseUrl: () => 'https://api.test' }))
vi.mock('@/lib/auth-utils', () => ({ getAuthHeaders: vi.fn().mockResolvedValue({}) }))
vi.mock('@/design-system', async () => {
  const actual = await vi.importActual<typeof import('@/design-system')>('@/design-system')
  return {
    ...actual,
    Select: ({
      children,
      onValueChange,
      value,
    }: {
      children?: ReactNode
      onValueChange?: (value: string) => void
      value?: string
    }) => (
      <select value={value || ''} onChange={(event) => onValueChange?.(event.target.value)}>
        <option value="" />
        {children}
      </select>
    ),
    SelectContent: ({ children }: { children?: ReactNode }) => <>{children}</>,
    SelectItem: ({ children, value }: { children?: ReactNode; value: string }) => (
      <option value={value}>{children}</option>
    ),
    SelectTrigger: () => null,
    SelectValue: () => null,
    Switch: ({
      'aria-label': ariaLabel,
      checked,
      disabled,
      onCheckedChange,
    }: {
      'aria-label'?: string
      checked?: boolean
      disabled?: boolean
      onCheckedChange?: (checked: boolean) => void
    }) => (
      <input
        aria-label={ariaLabel}
        type="checkbox"
        checked={checked}
        disabled={disabled}
        onChange={(event) => onCheckedChange?.(event.target.checked)}
      />
    ),
    Combobox: ({
      disabled,
      label,
      onValueChange,
      options,
      value,
    }: {
      disabled?: boolean
      label: string
      onValueChange: (value: string | null) => void
      options: Array<{ label: string; value: string }>
      value: string | null
    }) => (
      <select
        aria-label={label}
        disabled={disabled}
        value={value || ''}
        onChange={(event) => onValueChange(event.target.value || null)}
      >
        <option value="" />
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </select>
    ),
  }
})
vi.mock('@/lib/api/knowledge', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/knowledge')>('@/lib/api/knowledge')
  return { ...actual, getKnowledgeOverview: vi.fn() }
})
vi.mock('@/lib/chat-queries', () => ({
  useChatEnginePresets: () => ({ data: null, refetch: vi.fn() }),
  useChatThinkingOptions: () => ({ data: undefined, isError: false, isFetching: false, refetch: vi.fn() }),
}))
vi.mock('@/lib/api/ai-runtime', async () => {
  const actual =
    await vi.importActual<typeof import('@/lib/api/ai-runtime')>('@/lib/api/ai-runtime')
  return {
    ...actual,
    getAiRuntimeCapabilities: vi.fn(),
    getAiRuntimeProfiles: vi.fn().mockResolvedValue({ data: [] }),
    getAiRuntimeBindings: vi.fn().mockResolvedValue({ data: [] }),
    getAiRuntimeWorkloads: vi.fn().mockResolvedValue({ data: null }),
    createAiRuntimeBinding: vi.fn(),
    updateAiRuntimeProfile: vi.fn(),
  }
})

const fetchMock = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubGlobal('fetch', fetchMock)
  vi.mocked(getAiRuntimeCapabilities).mockResolvedValue({
    data: { providers: [], models: [], embedding_models: [] },
  })
  vi.mocked(getAiRuntimeBindings).mockResolvedValue({ data: [] })
  fetchMock.mockImplementation(async (input: string | URL | Request) => {
    const url = String(input)
    if (url.endsWith('/api/user/ai-runtime')) return response({ data: {} })
    if (url.endsWith('/api/me'))
      return response({ platform_admin: false, user: { role: 'member' } })
    throw new Error(`Unexpected request: ${url}`)
  })
})

afterEach(() => {
  vi.useRealTimers()
})

describe('AIRuntimeModelSettingsPanel save warnings', () => {
  it('waits for optional profiles before seeding saved chat presets', async () => {
    let finishProfiles!: (value: { data: RuntimeProfile[] }) => void
    vi.mocked(getAiRuntimeProfiles).mockReturnValue(
      new Promise((resolve) => {
        finishProfiles = resolve
      })
    )
    vi.mocked(getKnowledgeOverview).mockResolvedValue(null as never)
    vi.mocked(getAiRuntimeCapabilities).mockResolvedValue({
      data: {
        providers: [
          {
            provider: 'openrouter',
            label: 'OpenRouter',
            activeSelectable: true,
            models: [runtimeCapability('qwen3.8-max', 'Qwen')],
          },
        ],
        models: [],
        embedding_models: [],
      },
    } as never)
    fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/api/user/ai-runtime')) return response({ data: {} })
      if (url.endsWith('/api/me'))
        return response({ platform_admin: false, user: { role: 'admin' } })
      if (url.endsWith('/api/user/api-keys')) return response({ data: [] })
      throw new Error(`Unexpected request: ${url}`)
    })
    render(<AIRuntimeModelSettingsPanel />)
    await screen.findByRole('heading', { name: 'core.title' })
    await act(async () => {
      finishProfiles({
        data: [
          runtimeProfile({
            id: 'preset-fast',
            profile_key: 'chat_preset.fast',
            label: 'Saved fast preset',
          }),
        ],
      })
    })
    await waitFor(() => expect(screen.getByDisplayValue('Saved fast preset')).toBeInTheDocument())
    expect(screen.getAllByRole('combobox', { name: 'presets.modelLabel' })[1]).toHaveValue(
      'qwen3.8-max'
    )
  })

  it('shows a partial-save warning instead of unqualified success', async () => {
    const profile = runtimeProfile({ model: 'qwen3.8-max' })
    vi.mocked(getKnowledgeOverview).mockResolvedValue(null as never)
    vi.mocked(getAiRuntimeProfiles).mockResolvedValue({ data: [profile] })
    vi.mocked(updateAiRuntimeProfile).mockResolvedValue({ data: profile })
    fetchMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/user/ai-runtime') && init?.method === 'PATCH') {
        return response({
          data: {},
          runtime_profile_warnings: [
            {
              code: 'RUNTIME_PROFILE_SYNC_FAILED',
              message: 'The runtime profile update failed.',
            },
          ],
        })
      }
      if (url.endsWith('/api/user/ai-runtime')) return response({ data: {} })
      if (url.endsWith('/api/me')) {
        return response({ platform_admin: false, user: { role: 'admin' } })
      }
      if (url.endsWith('/api/user/api-keys')) return response({ data: [] })
      throw new Error(`Unexpected request: ${url}`)
    })

    render(<AIRuntimeModelSettingsPanel />)

    expect(await screen.findByRole('heading', { name: 'core.title' })).toBeInTheDocument()
    const saveButton = screen.getByRole('button', { name: 'core.save' })
    await waitFor(() => expect(saveButton).toBeEnabled())
    fireEvent.click(saveButton)

    expect(
      await screen.findByText(
        enSettings.integrationErrors.partial + ' (RUNTIME_PROFILE_SYNC_FAILED)'
      )
    ).toBeInTheDocument()
    expect(screen.queryByText(/The runtime profile update failed/)).not.toBeInTheDocument()
    expect(screen.queryByText('AI runtime settings saved.')).not.toBeInTheDocument()
  })
})

describe('D2 capability thinking picker', () => {
  it('offers only model-declared levels and keeps the server adjustment in info without writes', async () => {
    const warning = { code: 'THINKING_LEVEL_ADJUSTED', field: 'reasoning_effort',
      message: 'This run uses high; stored max stays unchanged.' }
    const capability = runtimeCapability('fixture-model', 'Fixture model', {
      supportsReasoning: true, reasoningParamLocation: 'reasoning_effort',
      supportedReasoningEfforts: ['low', 'medium', 'high', 'max', 'xhigh'],
      thinkingLevels: [{ level: 'low', param: 'reasoning_effort', value: 'low' },
        { level: 'high', param: 'reasoning_effort', value: 'high' }],
    })
    const profile = runtimeProfile({ model: 'fixture-model', reasoning_enabled: true,
      reasoning_effort: 'max', capability: capability as never, warnings: [warning] })
    vi.mocked(getAiRuntimeProfiles).mockResolvedValue({ data: [profile] })
    vi.mocked(getAiRuntimeWorkloads).mockResolvedValue({ data: null as never })
    vi.mocked(getKnowledgeOverview).mockResolvedValue(null as never)
    vi.mocked(getAiRuntimeCapabilities).mockResolvedValue({ data: { providers: [{
      provider: 'openrouter', label: 'OpenRouter', activeSelectable: true, models: [capability],
      protocols: ['openai'], aliases: [], warnings: [],
    }], models: [], embedding_models: [] } } as never)
    fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/api/user/ai-runtime')) return response({ data: {} })
      if (url.endsWith('/api/me')) return response({ platform_admin: true, user: { role: 'admin' } })
      if (url.endsWith('/api/user/api-keys')) return response({ data: [] })
      throw new Error(`Unexpected request: ${url}`)
    })
    render(<AIRuntimeModelSettingsPanel surface="system-runtime" />)
    await screen.findByRole('heading', { name: 'advanced.profiles.title' })
    await waitFor(() => {
      const effort = [...document.querySelectorAll('select')].find(select => [...select.options].some(option => option.value === 'low'))
      expect(effort).toBeDefined()
      expect([...effort!.options].map(option => option.value).filter(Boolean)).toEqual(['__auto__', 'low', 'high'])
    })
    expect(screen.queryByText(warning.message)).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'core.reasoning.infoLabel' }))
    expect(await screen.findByText(enSettings.integrationErrors.thinking + ' (THINKING_LEVEL_ADJUSTED)')).toBeInTheDocument()
    expect(screen.queryByText(warning.message)).not.toBeInTheDocument()
    expect(updateAiRuntimeProfile).not.toHaveBeenCalled()
    expect(profile.reasoning_effort).toBe('max')
    expect(fetchMock.mock.calls.some(([, init]) => init?.method === 'PATCH')).toBe(false)
  })
})

describe('YouTube runtime binding profile choices', () => {
  it('offers only the dedicated YouTube profile and excludes it from Chat bindings', async () => {
    const chat = runtimeProfile({ id: 'profile-primary-chat', profile_key: 'default.fast_chat' })
    const youtube = runtimeProfile({ id: 'profile-youtube', profile_key: 'youtube.analysis' })
    vi.mocked(getAiRuntimeProfiles).mockResolvedValue({ data: [chat, youtube] })
    vi.mocked(getAiRuntimeWorkloads).mockResolvedValue({
      data: workloadProjection({ model: chat.model, source: 'runtime_profile_binding' }),
    })
    vi.mocked(getKnowledgeOverview).mockResolvedValue(null as never)
    fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/api/user/ai-runtime')) return response({ data: {} })
      if (url.endsWith('/api/me')) {
        return response({ platform_admin: true, user: { role: 'admin' } })
      }
      if (url.endsWith('/api/user/api-keys')) return response({ data: [] })
      throw new Error(`Unexpected request: ${url}`)
    })

    render(<AIRuntimeModelSettingsPanel surface="system-runtime" />)

    await screen.findByRole('heading', { name: 'advanced.bindings.title' })
    const runtimeKeySelect = screen
      .getByText('advanced.bindings.runtimeKey')
      .parentElement?.querySelector('select') as HTMLSelectElement | null
    await waitFor(() => {
      expect(runtimeKeySelect).not.toBeNull()
      expect(Array.from(runtimeKeySelect!.options).map((option) => option.value)).toContain(
        'youtube.analysis'
      )
    })
    fireEvent.change(runtimeKeySelect!, { target: { value: 'youtube.analysis' } })

    await waitFor(() => {
      const profileSelect = screen
        .getByText('advanced.bindings.profile')
        .parentElement?.querySelector('select') as HTMLSelectElement | null
      expect(profileSelect).toBeDefined()
      expect(Array.from(profileSelect!.options).map((option) => option.value)).toEqual([
        '',
        'profile-youtube',
      ])
      expect(profileSelect!.value).toBe('profile-youtube')
    })
    vi.mocked(createAiRuntimeBinding).mockResolvedValue({ data: {} as never })
    fireEvent.click(screen.getByRole('button', { name: 'advanced.bindings.add' }))
    await waitFor(() => {
      expect(createAiRuntimeBinding).toHaveBeenCalledWith(
        expect.objectContaining({ runtime_key: 'youtube.analysis', profile_id: 'profile-youtube' })
      )
    })

    fireEvent.change(runtimeKeySelect!, { target: { value: 'canonical_agent.chat' } })
    await waitFor(() => {
      const profileSelect = screen
        .getByText('advanced.bindings.profile')
        .parentElement?.querySelector('select') as HTMLSelectElement | null
      expect(profileSelect).toBeDefined()
      expect(Array.from(profileSelect!.options).map((option) => option.value)).toEqual([
        '',
        'profile-primary-chat',
      ])
      expect(profileSelect!.value).toBe('')
    })
    const chatProfileSelect = screen
      .getByText('advanced.bindings.profile')
      .parentElement?.querySelector('select') as HTMLSelectElement | null
    fireEvent.change(chatProfileSelect!, { target: { value: 'profile-primary-chat' } })
    fireEvent.click(screen.getByRole('button', { name: 'advanced.bindings.add' }))
    await waitFor(() => {
      expect(createAiRuntimeBinding).toHaveBeenLastCalledWith(
        expect.objectContaining({
          runtime_key: 'canonical_agent.chat',
          profile_id: 'profile-primary-chat',
        })
      )
    })
  })
})

describe('AIRuntimeModelSettingsPanel loading lifecycle', () => {
  it('links the canonical Semantic Memory configuration and Knowledge status owners', async () => {
    vi.mocked(getKnowledgeOverview).mockResolvedValue(null as never)

    render(<AIRuntimeModelSettingsPanel />)

    expect(await screen.findByRole('heading', { name: 'core.title' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'owners.semanticMemory' })).toHaveAttribute(
      'href',
      '/settings/semantic-memory'
    )
    expect(screen.getByRole('link', { name: 'owners.knowledgeOperations' })).toHaveAttribute(
      'href',
      '/operations/knowledge'
    )
  })

  it('uses server runtime readiness to link a missing credential to provider settings', async () => {
    vi.mocked(getKnowledgeOverview).mockResolvedValue(null as never)
    fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/api/user/ai-runtime')) {
        return response({
          data: {
            runtime_readiness: {
              ready: false,
              status: 'provider_credential_missing',
              code: 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING',
              model: 'deepseek-v4-flash',
              provider: 'openrouter',
              credential_configured: false,
            },
          },
        })
      }
      if (url.endsWith('/api/me')) {
        return response({ platform_admin: false, user: { role: 'admin' } })
      }
      if (url.endsWith('/api/user/api-keys')) return response({ data: [] })
      throw new Error(`Unexpected request: ${url}`)
    })

    render(<AIRuntimeModelSettingsPanel />)

    expect(await screen.findByText('notices.providerCredentialMissing')).toBeInTheDocument()
    expect(screen.getByRole('alert')).not.toHaveTextContent('notices.staleHistoricalModelReference')
    expect(screen.getByRole('link', { name: 'notices.openProviderCredentials' })).toHaveAttribute(
      'href',
      '/settings/integrations#ai-providers'
    )
  })

  it('shows the stale historical model notice with the model ID and current-model guidance', async () => {
    vi.mocked(getKnowledgeOverview).mockResolvedValue(null as never)
    fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/api/user/ai-runtime')) {
        return response({
          data: {
            runtime_readiness: {
              ready: false,
              status: 'model_not_configured',
              code: 'AI_RUNTIME_MODEL_NOT_CONFIGURED',
              model: 'retired-model-v1',
              provider: 'openrouter',
              credential_configured: true,
              unavailable_model: {
                model: 'retired-model-v1',
                reason: 'stale_historical_model_id',
              },
            },
          },
        })
      }
      if (url.endsWith('/api/me')) {
        return response({ platform_admin: false, user: { role: 'admin' } })
      }
      if (url.endsWith('/api/user/api-keys')) return response({ data: [] })
      throw new Error(`Unexpected request: ${url}`)
    })

    render(<AIRuntimeModelSettingsPanel />)

    const notice = await screen.findByRole('alert')
    expect(notice).toHaveTextContent('notices.staleHistoricalModelReference')
    expect(notice).toHaveTextContent('retired-model-v1')
    expect(notice).toHaveTextContent('notices.staleHistoricalModelGuidance')
  })

  it('renders primary runtime settings without waiting forever for an optional resource', async () => {
    let optionalSignal: AbortSignal | undefined
    vi.mocked(getKnowledgeOverview).mockImplementation((signal) => {
      optionalSignal = signal
      return new Promise(() => undefined)
    })

    const view = render(<AIRuntimeModelSettingsPanel />)

    expect(await screen.findByRole('heading', { name: 'core.title' })).toBeInTheDocument()
    expect(optionalSignal?.aborted).toBe(false)
    view.unmount()
    expect(optionalSignal?.aborted).toBe(true)
  })

  it('aborts the underlying primary requests when the load deadline expires', async () => {
    vi.useFakeTimers()
    let capabilitySignal: AbortSignal | undefined
    vi.mocked(getAiRuntimeCapabilities).mockImplementation((signal) => {
      capabilitySignal = signal
      return new Promise(() => undefined)
    })

    render(<AIRuntimeModelSettingsPanel />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
      await vi.advanceTimersByTimeAsync(10_000)
    })

    expect(capabilitySignal?.aborted).toBe(true)
    expect(screen.getByText(/AI runtime capabilities timed out/)).toBeInTheDocument()
  })
})

describe('AIRuntimeModelSettingsPanel fallback model', () => {
  it('offers a fallback picker that starts empty, so no turn silently changes model', async () => {
    vi.mocked(getKnowledgeOverview).mockResolvedValue(null as never)
    fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/api/user/ai-runtime'))
        return response({ data: { default_model: 'deepseek-v4-flash' } })
      if (url.endsWith('/api/me'))
        return response({ platform_admin: false, user: { role: 'member' } })
      throw new Error(`Unexpected request: ${url}`)
    })

    render(<AIRuntimeModelSettingsPanel />)

    expect(await screen.findByText('core.fallback.title')).toBeInTheDocument()
    expect(screen.getByText('core.fallback.description')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'core.fallback.clear' })).toBeInTheDocument()
  })

  it('shows the fallback the workspace already chose', async () => {
    vi.mocked(getKnowledgeOverview).mockResolvedValue(null as never)
    fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/api/user/ai-runtime'))
        return response({
          data: { default_model: 'deepseek-v4-flash', fallback_model: 'qwen3.8-max' },
        })
      if (url.endsWith('/api/me'))
        return response({ platform_admin: false, user: { role: 'member' } })
      throw new Error(`Unexpected request: ${url}`)
    })

    render(<AIRuntimeModelSettingsPanel />)

    expect(await screen.findByText('core.fallback.title')).toBeInTheDocument()
  })
})

describe('AIRuntimeModelSettingsPanel auxiliary fallback model', () => {
  it('offers the auxiliary tier its own fallback picker, starting empty', async () => {
    vi.mocked(getKnowledgeOverview).mockResolvedValue(null as never)
    fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/api/user/ai-runtime'))
        return response({ data: { default_model: 'deepseek-v4-flash' } })
      if (url.endsWith('/api/me'))
        return response({ platform_admin: false, user: { role: 'member' } })
      throw new Error(`Unexpected request: ${url}`)
    })

    render(<AIRuntimeModelSettingsPanel />)

    expect(await screen.findByText('core.auxiliaryFallback.title')).toBeInTheDocument()
    expect(screen.getByText('core.auxiliaryFallback.description')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'core.auxiliaryFallback.clear' })).toBeInTheDocument()
  })

  it('keeps the two fallbacks visibly separate', async () => {
    vi.mocked(getKnowledgeOverview).mockResolvedValue(null as never)
    fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/api/user/ai-runtime'))
        return response({
          data: {
            default_model: 'deepseek-v4-flash',
            fallback_model: 'qwen3.8-max',
            auxiliary_fallback_model: 'qwen3.8-max',
          },
        })
      if (url.endsWith('/api/me'))
        return response({ platform_admin: false, user: { role: 'member' } })
      throw new Error(`Unexpected request: ${url}`)
    })

    render(<AIRuntimeModelSettingsPanel />)

    // Two independent choices, two independent controls: the auxiliary tier does not inherit the
    // chat fallback, so a workspace can never confuse which model rescues which workload.
    expect(await screen.findByText('core.fallback.title')).toBeInTheDocument()
    expect(screen.getByText('core.auxiliaryFallback.title')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'core.fallback.clear' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'core.auxiliaryFallback.clear' })).toBeInTheDocument()
  })
})

describe('AIRuntimeModelSettingsPanel effective primary chat model', () => {
  it('does not substitute default.fast_chat when the resolved profile is unavailable', async () => {
    const builtInProjection = workloadProjection({
      model: 'qwen3.8-flash',
      source: 'built_in_default',
    })
    builtInProjection.workloads[0].effective.profile_id = 'unavailable-built-in-profile'
    builtInProjection.workloads[0].effective.profile_key = 'built_in.chat'

    vi.mocked(getKnowledgeOverview).mockResolvedValue(null as never)
    vi.mocked(getAiRuntimeProfiles).mockResolvedValue({
      data: [runtimeProfile({ model: 'qwen3.8-max' })],
    })
    vi.mocked(getAiRuntimeWorkloads).mockResolvedValue({ data: builtInProjection })
    vi.mocked(getAiRuntimeCapabilities).mockResolvedValue({
      data: {
        providers: [
          {
            provider: 'openrouter',
            label: 'OpenRouter',
            activeSelectable: true,
            protocols: ['openai'],
            aliases: [],
            warnings: [],
            models: [
              runtimeCapability('qwen3.8-max', 'Qwen Max'),
              runtimeCapability('qwen3.8-flash', 'Qwen Flash'),
            ],
          },
        ],
        models: [],
        embedding_models: [],
      },
    })
    fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/api/user/ai-runtime')) {
        return response({ data: { default_model: 'unrelated-tenant-default' } })
      }
      if (url.endsWith('/api/me')) {
        return response({ platform_admin: false, user: { role: 'admin' } })
      }
      if (url.endsWith('/api/user/api-keys')) return response({ data: [] })
      throw new Error(`Unexpected request: ${url}`)
    })

    render(<AIRuntimeModelSettingsPanel />)

    const modelPicker = await screen.findByRole('combobox', {
      name: 'core.defaultModel.label',
    })
    expect(modelPicker).toHaveValue('qwen3.8-flash')
    expect(modelPicker).toBeDisabled()
    expect(
      screen.getByText('canonical_agent.chat · built_in.chat · built_in_default')
    ).toBeInTheDocument()
    fireEvent.click(screen.getByText('knowledge.title').closest('button')!)
    expect(screen.getByText('embeddings.effectiveTitle')).toBeInTheDocument()
    expect(screen.queryByText('knowledge.embeddingMode.unusedNotice')).not.toBeInTheDocument()
    expect(screen.queryByText('knowledge.toggles.embeddings.label')).not.toBeInTheDocument()
  })

  it('reads and updates the effective prepared embedding profile instead of legacy AI settings', async () => {
    const chat = runtimeProfile()
    const chunk = runtimeProfile({
      id: 'profile-embedding-chunk',
      profile_key: 'prepared.embedding.chunk',
      label: 'Prepared chunk embedding',
      provider: 'openai',
      model: 'text-embedding-3-small',
      protocol: 'openai_embeddings',
      tool_mode: 'none',
    })
    const query = runtimeProfile({
      id: 'profile-embedding-query',
      profile_key: 'prepared.embedding.query',
      label: 'Prepared query embedding',
      provider: 'openai',
      model: 'text-embedding-3-small',
      protocol: 'openai_embeddings',
      tool_mode: 'none',
    })
    const projection = embeddingWorkloadProjection(chat)
    vi.mocked(getKnowledgeOverview).mockResolvedValue(null as never)
    vi.mocked(getAiRuntimeProfiles).mockResolvedValue({ data: [chat, chunk, query] })
    vi.mocked(getAiRuntimeBindings).mockResolvedValue({
      data: [
        {
          id: 'binding-chunk', runtime_key: 'prepared.embedding.chunk', scope_type: 'global',
          scope_id: null, profile_id: chunk.id, priority: 100, condition: {}, is_active: true,
        },
        {
          id: 'binding-query', runtime_key: 'prepared.embedding.query', scope_type: 'global',
          scope_id: null, profile_id: query.id, priority: 100, condition: {}, is_active: true,
        },
      ],
    })
    vi.mocked(getAiRuntimeWorkloads).mockResolvedValue({ data: projection })
    vi.mocked(getAiRuntimeCapabilities).mockResolvedValue({
      data: {
        providers: [], models: [],
        embedding_models: [
          { provider: 'openai', model: 'text-embedding-3-small', label: 'Small' },
          { provider: 'openai', model: 'text-embedding-3-large', label: 'Large' },
        ],
      },
    })
    vi.mocked(updateAiRuntimeProfile).mockResolvedValue({
      data: { ...chunk, model: 'text-embedding-3-large' },
    })
    fetchMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/user/ai-runtime') && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body))
        expect(body).not.toHaveProperty('knowledge_embeddings_enabled')
        expect(body).not.toHaveProperty('default_embedding_processing_mode')
        expect(body).not.toHaveProperty('knowledge_embedding_provider_name')
        expect(body).not.toHaveProperty('knowledge_embedding_model')
        return response({ data: {} })
      }
      if (url.endsWith('/api/user/ai-runtime')) return response({ data: {
        knowledge_embeddings_enabled: false,
        knowledge_embedding_provider_name: null,
        knowledge_embedding_model: null,
      } })
      if (url.endsWith('/api/me')) return response({ platform_admin: false, user: { role: 'admin' } })
      if (url.endsWith('/api/user/api-keys')) return response({ data: [{
        id: 'key-openai', provider_type: 'openai', provider_name: 'openai', key_last_four: '1234',
        is_active: true, base_url: null,
      }] })
      throw new Error(`Unexpected request: ${url}`)
    })

    render(<AIRuntimeModelSettingsPanel />)
    await screen.findByRole('heading', { name: 'core.title' })
    fireEvent.click(screen.getByText('knowledge.title').closest('button')!)
    expect(screen.getByText('embeddings.runtimeStatus.available')).toBeInTheDocument()
    expect(screen.getByText('embeddings.effectiveRuntime')).toBeInTheDocument()
    expect(screen.getByText('embeddings.credential.configured')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'embeddings.details.title' }))
    expect(await screen.findByText('embeddings.details.querySeparate')).toBeInTheDocument()
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' })

    const model = screen.getByRole('combobox', { name: 'knowledge.embeddingModel.label' })
    expect(model).toHaveValue('text-embedding-3-small')
    fireEvent.change(model, { target: { value: 'text-embedding-3-large' } })
    expect(screen.getByText('embeddings.changeEffect')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'embeddings.save' }))
    await waitFor(() => expect(updateAiRuntimeProfile).toHaveBeenCalledWith(
      'profile-embedding-chunk',
      { provider: 'openai', model: 'text-embedding-3-large', protocol: 'openai_embeddings' }
    ))
    expect(updateAiRuntimeProfile).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'core.save' }))
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      'https://api.test/api/user/ai-runtime', expect.objectContaining({ method: 'PATCH' })
    ))
  })

  it('keeps an unreadable canonical embedding projection unknown', async () => {
    vi.mocked(getKnowledgeOverview).mockResolvedValue(null as never)
    vi.mocked(getAiRuntimeProfiles).mockResolvedValue({ data: [runtimeProfile()] })
    vi.mocked(getAiRuntimeWorkloads).mockRejectedValue(new Error('forbidden'))
    fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/api/user/ai-runtime')) return response({ data: {
        knowledge_embeddings_enabled: false,
        knowledge_embedding_provider_name: null,
        knowledge_embedding_model: null,
      } })
      if (url.endsWith('/api/me')) return response({ platform_admin: false, user: { role: 'admin' } })
      if (url.endsWith('/api/user/api-keys')) throw new Error('forbidden')
      throw new Error(`Unexpected request: ${url}`)
    })

    render(<AIRuntimeModelSettingsPanel />)
    await screen.findByRole('heading', { name: 'core.title' })
    fireEvent.click(screen.getByText('knowledge.title').closest('button')!)
    expect(screen.getByText('embeddings.runtimeStatus.unknown')).toBeInTheDocument()
    expect(screen.getByText('embeddings.runtimeDescription.unknown')).toBeInTheDocument()
    expect(screen.getByText('embeddings.credential.unknown')).toBeInTheDocument()
    expect(screen.getByRole('combobox', { name: 'knowledge.embeddingModel.label' })).toBeDisabled()
  })

  it('discloses Qwen thinking replay and billed input beside the existing effective source', async () => {
    const profile = runtimeProfile({
      provider: 'qwen',
      model: 'qwen3.8-max',
      protocol: 'openai_chat_completions',
      thinking_enabled: true,
    })
    vi.mocked(getKnowledgeOverview).mockResolvedValue(null as never)
    vi.mocked(getAiRuntimeProfiles).mockResolvedValue({ data: [profile] })
    vi.mocked(getAiRuntimeWorkloads).mockResolvedValue({
      data: workloadProjection({
        model: 'qwen3.8-max',
        source: 'runtime_profile_binding:canonical_agent.chat',
      }),
    })
    vi.mocked(getAiRuntimeCapabilities).mockResolvedValue({
      data: {
        providers: [
          {
            provider: 'qwen',
            label: 'Qwen (Alibaba Cloud)',
            activeSelectable: true,
            protocols: ['openai_chat_completions'],
            aliases: ['qwen', 'dashscope'],
            warnings: [],
            models: [
              runtimeCapability('qwen3.8-max', 'Qwen Max', {
                provider: 'qwen',
                protocol: 'openai_chat_completions',
                supportsThinking: true,
                supportedThinkingModes: ['enabled', 'disabled'],
                requiresReasoningReplayForToolCalls: true,
                thinkingLevels: [
                  { level: 'low', param: 'thinking_budget', value: 4096 },
                  { level: 'high', param: 'thinking_budget', value: 262144 },
                ],
                thinkingBudget: { param: 'thinking_budget', min: 0, max: 262144 },
                thinkingBilledAsOutput: true,
              }),
            ],
          },
        ],
        models: [],
        embedding_models: [],
      },
    })
    fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input)
      if (url.endsWith('/api/user/ai-runtime')) {
        return response({ data: { default_model: 'qwen3.8-max' } })
      }
      if (url.endsWith('/api/me')) {
        return response({ platform_admin: false, user: { role: 'admin' } })
      }
      if (url.endsWith('/api/user/api-keys')) return response({ data: [] })
      throw new Error(`Unexpected request: ${url}`)
    })

    render(<AIRuntimeModelSettingsPanel />)

    expect(
      await screen.findByText(
        'canonical_agent.chat · default.fast_chat · runtime_profile_binding:canonical_agent.chat'
      )
    ).toBeInTheDocument()
    // One level control generated from the model's capability record replaces the old switch
    // and its hard-coded provider paragraph.
    expect(screen.getByTestId('core-thinking')).toBeInTheDocument()
    expect(screen.getByText('core.thinking.label')).toBeInTheDocument()
    expect(screen.queryByText('core.reasoning.descriptionThinkingQwen')).not.toBeInTheDocument()
  })

  it('shows the canonical source and verifies the edited profile through workload readback', async () => {
    const profile = runtimeProfile({ model: 'qwen3.8-max' })
    const initialProjection = workloadProjection({
      model: 'qwen3.8-max',
      source: 'runtime_profile_binding:canonical_agent.chat',
    })
    const savedProjection = workloadProjection({
      model: 'qwen3.8-flash',
      source: 'runtime_profile_binding:readback',
    })

    vi.mocked(getKnowledgeOverview).mockResolvedValue(null as never)
    vi.mocked(getAiRuntimeProfiles).mockResolvedValue({ data: [profile] })
    vi.mocked(getAiRuntimeWorkloads)
      .mockResolvedValueOnce({ data: initialProjection })
      .mockResolvedValueOnce({ data: savedProjection })
    vi.mocked(getAiRuntimeCapabilities).mockResolvedValue({
      data: {
        providers: [
          {
            provider: 'openrouter',
            label: 'OpenRouter',
            activeSelectable: true,
            protocols: ['openai'],
            aliases: [],
            warnings: [],
            models: [
              runtimeCapability('qwen3.8-max', 'Qwen Max'),
              runtimeCapability('qwen3.8-flash', 'Qwen Flash'),
            ],
          },
        ],
        models: [],
        embedding_models: [],
      },
    })
    vi.mocked(updateAiRuntimeProfile).mockResolvedValue({
      data: { ...profile, model: 'qwen3.8-flash' },
    })
    fetchMock.mockImplementation(async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input)
      if (url.endsWith('/api/user/ai-runtime') && init?.method === 'PATCH') {
        expect(JSON.parse(String(init.body))).not.toHaveProperty('default_model')
        return response({ data: { default_model: 'qwen3.8-flash' } })
      }
      if (url.endsWith('/api/user/ai-runtime')) {
        return response({ data: { default_model: 'qwen3.8-flash' } })
      }
      if (url.endsWith('/api/me')) {
        return response({ platform_admin: false, user: { role: 'admin' } })
      }
      if (url.endsWith('/api/user/api-keys')) return response({ data: [] })
      throw new Error(`Unexpected request: ${url}`)
    })

    render(<AIRuntimeModelSettingsPanel />)

    expect(
      await screen.findByText(
        'canonical_agent.chat · default.fast_chat · runtime_profile_binding:canonical_agent.chat'
      )
    ).toBeInTheDocument()
    const modelPicker = screen.getByRole('combobox', { name: 'core.defaultModel.label' })
    expect(modelPicker).toHaveValue('qwen3.8-max')
    expect(screen.getByRole('combobox', { name: 'core.auxiliary.title' })).toHaveValue(
      'qwen3.8-flash'
    )

    fireEvent.change(modelPicker, { target: { value: 'qwen3.8-flash' } })
    fireEvent.click(screen.getByRole('button', { name: 'core.save' }))

    await waitFor(() =>
      expect(updateAiRuntimeProfile).toHaveBeenCalledWith(
        profile.id,
        expect.objectContaining({ model: 'qwen3.8-flash' })
      )
    )
    expect(
      await screen.findByText(
        'canonical_agent.chat · default.fast_chat · runtime_profile_binding:readback'
      )
    ).toBeInTheDocument()
    expect(getAiRuntimeWorkloads).toHaveBeenCalledTimes(2)
    expect(modelPicker).toHaveValue('qwen3.8-flash')
  })
})

describe('describeSaveError', () => {
  const t = (key: string) => key

  it('translates the auxiliary-fallback rejection rather than showing the raw 400 body', () => {
    // The guard answers with a structured {code, field, message}. Rendering that verbatim puts a
    // JSON blob in front of the user, and the server's English sentence is not a German UI's
    // answer either, so the one code this panel can provoke gets a translated string.
    const message = describeSaveError(
      JSON.stringify({
        code: 'AUXILIARY_FALLBACK_MODEL_MATCHES_AUXILIARY',
        field: 'auxiliary_fallback_model',
        message: 'server sentence',
      }),
      t
    )

    expect(message).toBe('core.auxiliaryFallback.matchesAuxiliary')
    expect(message).not.toContain('{')
  })

  it("maps model refusals and withholds server sentences", () => {
    expect(
      describeSaveError(
        JSON.stringify({ code: 'MODEL_NOT_APPROVED', message: 'Model "x" is not approved.' }),
        t
      )
    ).toBe('model (MODEL_NOT_APPROVED)')

    expect(describeSaveError(JSON.stringify({ error: 'Active tenant is required' }), t)).toBe(
      'failed (REQUEST_FAILED)'
    )
  })

  it('never exposes unstructured response bodies', () => {
    expect(describeSaveError('Bad Gateway', t)).toBe('failed (REQUEST_FAILED)')
    expect(describeSaveError('{not json', t)).toBe('failed (REQUEST_FAILED)')
    expect(describeSaveError('   ', t)).toBe('failed (REQUEST_FAILED)')
  })
})

function response(payload: unknown): Pick<Response, 'ok' | 'json' | 'text'> {
  return { ok: true, json: async () => payload, text: async () => JSON.stringify(payload) }
}

function runtimeCapability(model: string, label: string, overrides: Record<string, unknown> = {}) {
  return {
    provider: 'openrouter',
    model,
    label,
    protocol: 'openai',
    supportsTools: true,
    supportsParallelTools: true,
    supportsToolChoice: true,
    supportsReasoning: false,
    reasoningParamLocation: 'none',
    supportedReasoningEfforts: [],
    supportsThinking: false,
    thinkingParamLocation: 'none',
    supportedThinkingModes: [],
    requiresReasoningReplayForToolCalls: false,
    preservesNativeToolTranscript: true,
    supportsResponseFormatJson: true,
    supportsStructuredOutput: true,
    supportsStreaming: true,
    disabledParamsWhenThinking: [],
    ...overrides,
  }
}

function runtimeProfile(overrides: Partial<RuntimeProfile> = {}): RuntimeProfile {
  return {
    id: 'profile-primary-chat',
    tenant_id: 'tenant-1',
    profile_key: 'default.fast_chat',
    label: 'Primary chat',
    description: null,
    provider: 'openrouter',
    model: 'qwen3.8-max',
    protocol: 'openai',
    is_enabled: true,
    is_system: true,
    max_tokens: 2048,
    temperature: 0.2,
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
    ...overrides,
  }
}

function workloadProjection(input: {
  model: string
  source: string
}): AIWorkloadSettingsProjection {
  return {
    catalog_version: 'test',
    workloads: [
      {
        workload: 'chat.memory_pass',
        runtime_key: 'canonical_agent.chat',
        family: 'chat',
        description: 'Primary chat reply',
        model_override: 'forbidden',
        default_max_tokens: null,
        effective: {
          status: 'resolved',
          profile_id: 'profile-primary-chat',
          profile_key: 'default.fast_chat',
          provider: 'openrouter',
          model: input.model,
          source: input.source,
          warnings: [],
          resolution_trace: [],
        },
      },
    ],
  }
}

function embeddingWorkloadProjection(chat: RuntimeProfile): AIWorkloadSettingsProjection {
  return {
    catalog_version: 'test',
    workloads: [
      workloadProjection({ model: chat.model, source: 'runtime_profile_binding' }).workloads[0],
      {
        workload: 'prepared.embedding.chunk', runtime_key: 'prepared.embedding.chunk',
        family: 'prepared_work', description: 'Chunk embeddings', model_override: 'forbidden',
        default_max_tokens: null,
        effective: {
          status: 'resolved', binding_id: 'binding-chunk', profile_id: 'profile-embedding-chunk',
          profile_key: 'prepared.embedding.chunk', provider: 'openai',
          model: 'text-embedding-3-small', source: 'runtime_profile_binding', warnings: [],
          resolution_trace: [],
        },
      },
      {
        workload: 'prepared.embedding.query', runtime_key: 'prepared.embedding.query',
        family: 'prepared_work', description: 'Query embeddings', model_override: 'forbidden',
        default_max_tokens: null,
        effective: {
          status: 'resolved', binding_id: 'binding-query', profile_id: 'profile-embedding-query',
          profile_key: 'prepared.embedding.query', provider: 'openai',
          model: 'text-embedding-3-small', source: 'runtime_profile_binding', warnings: [],
          resolution_trace: [],
        },
      },
    ],
  }
}

describe('workspace Jev outage policy in existing support models card',()=>{
  it('defaults to no substitute and saves one explicitly selected model through the existing profile API',async()=>{
    const anchor=runtimeProfile({id:'jev-policy-anchor',profile_key:'canonical_agent.tool_intent_normalizer',runtime_flags:{purpose:'keep'}})
    vi.mocked(getKnowledgeOverview).mockResolvedValue(null as never)
    vi.mocked(getAiRuntimeProfiles).mockResolvedValue({data:[anchor]})
    vi.mocked(getAiRuntimeCapabilities).mockResolvedValue({data:{providers:[{
      provider:'typesafe',label:'TypeSafe',activeSelectable:true,protocols:['typesafe_systemone'],aliases:[],warnings:[],
      models:[runtimeCapability('jev-1.14.0','Jev stable',{provider:'typesafe',protocol:'typesafe_systemone'})],
    }],models:[],embedding_models:[]}})
    fetchMock.mockImplementation(async(input:string|URL|Request)=>{
      const url=String(input)
      if(url.endsWith('/api/user/ai-runtime'))return response({data:{}})
      if(url.endsWith('/api/me'))return response({platform_admin:false,user:{role:'admin'}})
      if(url.endsWith('/api/user/api-keys'))return response({data:[]})
      throw new Error(`Unexpected request: ${url}`)
    })
    vi.mocked(updateAiRuntimeProfile).mockImplementation(async(_id,patch)=>({data:{...anchor,...patch}}))
    render(<AIRuntimeModelSettingsPanel />)
    const select=await screen.findByRole('combobox',{name:'supportModels.jev.title'})
    await waitFor(()=>expect(select).not.toBeDisabled())
    expect(select).toHaveValue('')
    expect(Array.from(select.querySelectorAll('option')).map(option=>option.value)).not.toContain('deepseek-v4-flash')
    expect(updateAiRuntimeProfile).not.toHaveBeenCalled()
    fireEvent.change(select,{target:{value:'jev-1.14.0'}})
    // An unrelated flag changed since the page loaded. The setting row re-reads before patching.
    vi.mocked(getAiRuntimeProfiles).mockResolvedValue({data:[{...anchor,runtime_flags:{purpose:'keep',newer_flag:true}}]})
    fireEvent.click(screen.getByRole('button',{name:'supportModels.jev.save'}))
    await waitFor(()=>expect(updateAiRuntimeProfile).toHaveBeenCalledWith(anchor.id,{runtime_flags:{purpose:'keep',newer_flag:true,jev_outage:{fallback_model:'jev-1.14.0'}}}))
    expect(await screen.findByText('supportModels.jev.saved')).toBeInTheDocument()
    expect(select).toHaveValue('jev-1.14.0')
  })
  it('does not offer an effective write when workspace model settings are not editable',async()=>{
    vi.mocked(getKnowledgeOverview).mockResolvedValue(null as never)
    render(<AIRuntimeModelSettingsPanel />)
    expect(await screen.findByRole('combobox',{name:'supportModels.jev.title'})).toBeDisabled()
    expect(screen.getByRole('button',{name:'supportModels.jev.save'})).toBeDisabled()
    expect(updateAiRuntimeProfile).not.toHaveBeenCalled()
  })
})
