import { cleanup, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import type {
  AvailableModel,
  EmailTriageSettings,
  EmailTriageSettingsResponse,
} from '@/lib/api/settings-email-triage'

import { StepBModelPanel } from './StepBModelPanel'

const api = vi.hoisted(() => ({
  getEmailTriageSettings: vi.fn(),
  updateEmailTriageSettings: vi.fn(),
  getAvailableModelsForUser: vi.fn(),
}))

vi.mock('@/lib/api/settings-email-triage', () => api)

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 })

const MODELS: AvailableModel[] = [
  { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', provider: 'deepseek' },
  { id: 'gpt-5-mini', name: 'GPT-5 mini', provider: 'openai' },
]

function makeSettings(overrides: Partial<EmailTriageSettings> = {}): EmailTriageSettings {
  return {
    ai_step_enabled: false,
    ai_model_mode: 'workspace_default',
    ai_model: '',
    ai_employee_id: null,
    ...overrides,
  } as EmailTriageSettings
}

function makeResponse(
  overrides: Partial<EmailTriageSettingsResponse> = {}
): EmailTriageSettingsResponse {
  const settings = overrides.settings ?? makeSettings()
  return {
    settings,
    effective_settings: settings,
    defaults: makeSettings(),
    step_b_options: {
      workspace_default_model: 'deepseek-v4-flash',
      model_modes: ['employee_default', 'workspace_default', 'custom'],
      employees: [
        {
          id: 'employee-1',
          name: 'Mara',
          agent_key: 'mara',
          status: 'active',
          default_model: 'gpt-5-mini',
        },
      ],
    },
    runtime: {
      env_email_triage_enabled: true,
      env_ai_step_enabled: true,
      env_rspamd_enabled: true,
    },
    ...overrides,
  }
}

describe('StepBModelPanel', () => {
  beforeEach(() => {
    api.getEmailTriageSettings.mockResolvedValue(makeResponse())
    api.getAvailableModelsForUser.mockResolvedValue(MODELS)
    api.updateEmailTriageSettings.mockImplementation(
      async (patch: Partial<EmailTriageSettings>) => ({
        success: true,
        settings: makeSettings(patch),
      })
    )
  })

  afterEach(() => {
    cleanup()
    vi.clearAllMocks()
  })

  it('renders the saved Step B configuration rather than a blank default', async () => {
    api.getEmailTriageSettings.mockResolvedValue(
      makeResponse({
        settings: makeSettings({
          ai_step_enabled: true,
          ai_model_mode: 'custom',
          ai_model: 'gpt-5-mini',
        }),
      })
    )

    render(<StepBModelPanel />)

    await waitFor(() => expect(screen.getByLabelText('Run Step B')).toBeChecked())
    expect(screen.getByLabelText('Model source')).toHaveTextContent('Custom model')
    expect(screen.getByText('Workspace default: deepseek-v4-flash')).toBeInTheDocument()
  })

  it('persists the model override through the email-triage settings endpoint', async () => {
    const user = userEvent.setup()
    render(<StepBModelPanel />)

    await waitFor(() => expect(screen.getByLabelText('Run Step B')).toBeInTheDocument())
    await user.click(screen.getByLabelText('Run Step B'))
    await user.click(screen.getByRole('button', { name: 'Save Step B model' }))

    await waitFor(() => expect(api.updateEmailTriageSettings).toHaveBeenCalledTimes(1))
    expect(api.updateEmailTriageSettings.mock.calls[0]?.[0]).toEqual({
      ai_step_enabled: true,
      ai_model_mode: 'workspace_default',
      ai_model: '',
      ai_employee_id: null,
    })
    expect(await screen.findByText('Saved. The next Step B call uses it.')).toBeInTheDocument()
  })

  it('refuses to save a custom source with no model instead of discarding the choice', async () => {
    const user = userEvent.setup()
    api.getEmailTriageSettings.mockResolvedValue(
      makeResponse({ settings: makeSettings({ ai_model_mode: 'custom', ai_model: '' }) })
    )

    render(<StepBModelPanel />)

    await waitFor(() => expect(screen.getByLabelText('Run Step B')).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: 'Save Step B model' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Choose a custom model, or pick a different model source.'
    )
    expect(api.updateEmailTriageSettings).not.toHaveBeenCalled()
  })

  it('refuses to save a model no connected provider offers', async () => {
    const user = userEvent.setup()
    api.getEmailTriageSettings.mockResolvedValue(
      makeResponse({
        settings: makeSettings({ ai_model_mode: 'custom', ai_model: 'retired-model' }),
      })
    )

    render(<StepBModelPanel />)

    await waitFor(() => expect(screen.getByLabelText('Run Step B')).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: 'Save Step B model' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'No connected provider offers retired-model.'
    )
    expect(api.updateEmailTriageSettings).not.toHaveBeenCalled()
  })

  it('refuses to save the employee source with no employee selected', async () => {
    const user = userEvent.setup()
    api.getEmailTriageSettings.mockResolvedValue(
      makeResponse({
        settings: makeSettings({ ai_model_mode: 'employee_default', ai_employee_id: null }),
      })
    )

    render(<StepBModelPanel />)

    await waitFor(() => expect(screen.getByLabelText('Run Step B')).toBeInTheDocument())
    await user.click(screen.getByRole('button', { name: 'Save Step B model' }))

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Choose an AI employee, or pick a different model source.'
    )
    expect(api.updateEmailTriageSettings).not.toHaveBeenCalled()
  })

  it('says so when the deployment gate keeps Step B off whatever is saved', async () => {
    api.getEmailTriageSettings.mockResolvedValue(
      makeResponse({
        runtime: {
          env_email_triage_enabled: true,
          env_ai_step_enabled: false,
          env_rspamd_enabled: true,
        },
      })
    )

    render(<StepBModelPanel />)

    expect(await screen.findByText(/EMAIL_TRIAGE_AI_STEP_ENABLED off/)).toBeInTheDocument()
  })

  it('surfaces a failed load instead of presenting empty controls as the saved state', async () => {
    api.getEmailTriageSettings.mockRejectedValue(new Error('Core is unreachable'))

    render(<StepBModelPanel />)

    expect(await screen.findByRole('alert')).toHaveTextContent('Core is unreachable')
    expect(screen.queryByRole('button', { name: 'Save Step B model' })).not.toBeInTheDocument()
  })
})
