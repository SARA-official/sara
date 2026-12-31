import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import enSettings from '@/../messages/en/settings.json'
import type {
  ProviderModelCapability,
  RuntimeProfile,
  RuntimeProfileBinding,
} from '@/lib/api/ai-runtime'

const mocks = vi.hoisted(() => ({
  getAiRuntimeCapabilities: vi.fn(),
  getAiRuntimeProfiles: vi.fn(),
  getAiRuntimeBindings: vi.fn(),
  getAiRuntimeWorkloads: vi.fn(),
  createAiRuntimeProfile: vi.fn(),
  updateAiRuntimeProfile: vi.fn(),
  createAiRuntimeBinding: vi.fn(),
  updateAiRuntimeBinding: vi.fn(),
  buildApprovedRuntimeModelOptions: vi.fn(),
}))

vi.mock('@/lib/api/ai-runtime', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/api/ai-runtime')>()
  return { ...actual, ...mocks }
})

vi.mock('@/features/proactive/SaraSettingsTabs', () => ({ SaraSettingsTabs: () => null }))
vi.mock('@/features/proactive/ModelSettingRow', () => ({ ModelSettingRow: () => null }))

import { CompanionSettings } from './CompanionSettings'

const warning = {
  code: 'THINKING_LEVEL_ADJUSTED',
  field: 'reasoning_effort',
  message: 'This run uses high. The stored choice is unchanged.',
}

const capability = {
  provider: 'example',
  model: 'example-reasoner',
  label: 'Example Reasoner',
  protocol: 'openai',
  supportsTools: true,
  supportsParallelTools: false,
  supportsToolChoice: true,
  supportsReasoning: true,
  reasoningParamLocation: 'body',
  // Core's raw compatibility list includes xhigh, while the capability record only
  // documents low and high as native levels for this model.
  supportedReasoningEfforts: ['low', 'high', 'xhigh'],
  supportsThinking: false,
  thinkingParamLocation: 'body',
  supportedThinkingModes: [],
  requiresReasoningReplayForToolCalls: false,
  preservesNativeToolTranscript: true,
  supportsResponseFormatJson: false,
  supportsStructuredOutput: false,
  supportsStreaming: true,
  disabledParamsWhenThinking: [],
  thinkingLevels: [
    { level: 'low', param: 'reasoning_effort', value: 'low' },
    { level: 'high', param: 'reasoning_effort', value: 'high' },
  ],
} satisfies ProviderModelCapability

const profile = {
  id: 'profile-companion',
  tenant_id: 'tenant-owner',
  profile_key: 'chat.companion',
  label: 'Companion',
  description: null,
  provider: capability.provider,
  model: capability.model,
  protocol: capability.protocol,
  is_enabled: true,
  is_system: false,
  max_tokens: 2048,
  temperature: 0.2,
  top_p: 1,
  presence_penalty: 0,
  frequency_penalty: 0,
  response_format: {},
  reasoning_enabled: true,
  reasoning_effort: 'max',
  thinking_enabled: false,
  thinking_config: {},
  tool_mode: 'auto',
  runtime_flags: {},
  warnings: [warning],
} satisfies RuntimeProfile

const binding = {
  id: 'binding-companion',
  runtime_key: 'chat.companion',
  scope_type: 'global',
  scope_id: null,
  profile_id: profile.id,
  priority: 100,
  condition: {},
  is_active: true,
} satisfies RuntimeProfileBinding

function renderSettings() {
  return render(
    <NextIntlClientProvider locale="en" messages={{ settings: enSettings }}>
      <CompanionSettings />
    </NextIntlClientProvider>
  )
}

describe('CompanionSettings thinking effort', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    Object.defineProperty(HTMLElement.prototype, 'hasPointerCapture', { configurable: true, value: () => false })
    Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() })
    mocks.getAiRuntimeCapabilities.mockResolvedValue({ data: { providers: [], models: [] } })
    mocks.getAiRuntimeProfiles.mockResolvedValue({ data: [profile] })
    mocks.getAiRuntimeBindings.mockResolvedValue({ data: [binding] })
    mocks.getAiRuntimeWorkloads.mockResolvedValue({
      data: {
        catalog_version: 'fixture',
        workloads: [
          {
            workload: 'chat.companion',
            effective: {
              status: 'resolved',
              profile_id: profile.id,
              model: profile.model,
              warnings: [warning],
            },
          },
        ],
      },
    })
    mocks.buildApprovedRuntimeModelOptions.mockReturnValue([
      {
        value: capability.model,
        label: capability.label,
        searchText: capability.label,
        provider: capability.provider,
        protocol: capability.protocol,
        capability,
      },
    ])
  })

  it('offers only native levels and shows Core adjustment context inside the info popover', async () => {
    const user = userEvent.setup()
    renderSettings()

    const effort = await screen.findByRole('combobox', {
      name: enSettings.companion.effort,
    })
    expect(effort).toHaveTextContent('max')
    expect(mocks.buildApprovedRuntimeModelOptions).toHaveBeenCalled()
    expect(mocks.createAiRuntimeProfile).not.toHaveBeenCalled()
    expect(mocks.updateAiRuntimeProfile).not.toHaveBeenCalled()
    expect(mocks.createAiRuntimeBinding).not.toHaveBeenCalled()
    expect(mocks.updateAiRuntimeBinding).not.toHaveBeenCalled()

    await user.click(effort)
    const listbox = await screen.findByRole('listbox')
    expect(listbox).toHaveTextContent('Automatic')
    expect(screen.getAllByRole('option').map((option) => option.textContent)).toEqual([
      'Automatic',
      'Low',
      'High',
    ])
    expect(screen.getByRole('option', { name: 'Low' })).toBeInTheDocument()
    expect(screen.getByRole('option', { name: 'High' })).toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'xhigh' })).not.toBeInTheDocument()
    expect(screen.queryByRole('option', { name: 'Maximum' })).not.toBeInTheDocument()
    expect(mocks.createAiRuntimeProfile).not.toHaveBeenCalled()
    expect(mocks.updateAiRuntimeProfile).not.toHaveBeenCalled()
    expect(mocks.createAiRuntimeBinding).not.toHaveBeenCalled()
    expect(mocks.updateAiRuntimeBinding).not.toHaveBeenCalled()

    await user.keyboard('{Escape}')
    expect(screen.queryByText(warning.message)).not.toBeInTheDocument()
    const infoLabel = enSettings.aiRuntime.core.reasoning.infoLabel.replace('{label}', 'Effort')
    await user.click(screen.getByRole('button', { name: infoLabel }))
    expect(await screen.findByText(warning.message)).toBeInTheDocument()
    expect(
      screen.getByText(enSettings.aiRuntime.core.reasoning.storedChoice.replace('{value}', 'max'))
    ).toBeInTheDocument()
    expect(mocks.createAiRuntimeProfile).not.toHaveBeenCalled()
    expect(mocks.updateAiRuntimeProfile).not.toHaveBeenCalled()
    expect(mocks.createAiRuntimeBinding).not.toHaveBeenCalled()
    expect(mocks.updateAiRuntimeBinding).not.toHaveBeenCalled()
    expect(effort).toHaveTextContent('max')
  })
})
