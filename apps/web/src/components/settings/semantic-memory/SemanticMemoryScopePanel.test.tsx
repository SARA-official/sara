import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'
import enSettings from '@/../messages/en/settings.json'
import enKnowledge from '@/../messages/en/knowledge.json'
import deSettings from '@/../messages/de/settings.json'
import deKnowledge from '@/../messages/de/knowledge.json'
import { act, fireEvent, render as rtlRender, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

import type { SemanticMemoryEffectiveSettingsResponse } from '@/lib/api/settings-semantic-memory'
import { SemanticMemoryScopePanel } from './SemanticMemoryScopePanel'

const settings: SemanticMemoryEffectiveSettingsResponse = {
  schema: 'sara.semantic-memory-effective-settings.v1',
  key: 'semantic_memory.sources.v1',
  definition_version: 1,
  source: 'product_default',
  revision: null,
  editable: false,
  effective_settings: {
    schema: 'sara.semantic-memory-source-settings.v1',
    enabled: true,
    scope: {
      effectiveKind: 'tenant',
      preparedKinds: ['workspace', 'user', 'user_workspace'],
    },
    chat: { enabled: true, postTerminalProcessing: true, nextTurnWaitMs: 2_000 },
    email: {
      enabled: false,
      defaultHistoryStartAt: null,
      includeThreadContext: true,
      includeAttachments: true,
      defaultProcessingPolicy: 'remote_allowed',
      defaultExcludedContainers: ['spam', 'trash', 'junk'],
    },
    processing: {
      autoReprocessOnMaterialProfileChange: true,
      retryFailedRetryable: true,
    },
  },
  runtime_activation: { state: 'inactive', reason_code: 'release_gate_not_passed' },
  scope_modes: [
    {
      kind: 'tenant',
      status: 'effective',
      label: 'Tenant-wide',
      mutation_available: false,
      reason_code: 'tenant_scope_effective',
    },
    {
      kind: 'workspace',
      status: 'prepared_inactive',
      label: 'Workspace',
      mutation_available: false,
      reason_code: 'scope_mode_not_activated',
    },
    {
      kind: 'user',
      status: 'prepared_inactive',
      label: 'User',
      mutation_available: false,
      reason_code: 'scope_mode_not_activated',
    },
    {
      kind: 'user_workspace',
      status: 'prepared_inactive',
      label: 'User within workspace',
      mutation_available: false,
      reason_code: 'scope_mode_not_activated',
    },
  ],
}

describe('SemanticMemoryScopePanel', () => {
  it.each(['en','de'] as const)('translates source codes and counts in %s without showing raw codes', (locale) => {
    const messages=(locale==='de'?deSettings:enSettings).semanticMemoryPresentation
    const code='EMAIL_EXTRACTION_NO_ELIGIBLE_STATEMENT'
    render(<SemanticMemoryScopePanel initialSettings={{...settings,runtime_activation:{
      state:'active',reason_code:'settings_applied',limitations:[code],
      limitation_details:[{code,count:4,source_family:'email_message'}],
    }}} />,locale)
    fireEvent.click(screen.getByRole('button',{name:messages.processingDetails}))
    const expected=messages.sourceReasonCount.replace('{count}','4')
      .replace('{source}',messages.sourceFamilyLabels.email_message).replace('{reason}',messages.sourceReasons[code])
    expect(screen.getByText(expected)).toBeVisible()
    expect(screen.queryByText(code)).not.toBeInTheDocument()
  })

  it('shows the reported runtime state without inventing an active release', () => {
    render(<SemanticMemoryScopePanel initialSettings={settings} />)

    expect(screen.getByText('Tenant-wide')).toBeInTheDocument()
    expect(screen.getAllByText('Prepared, not active')).toHaveLength(3)
    expect(screen.getByText('Not applied yet')).toBeVisible()
    expect(screen.getByText('Chat source')).toBeVisible()
    expect(screen.getByText('Email source')).toBeVisible()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.queryByText(/Save/i)).not.toBeInTheDocument()
  })

  it('waits 300 ms for a skeleton and retries a failed read without inline error text', async () => {
    vi.useFakeTimers()
    try {
      let rejectFirst!: (error: Error) => void
      const first = new Promise<SemanticMemoryEffectiveSettingsResponse>((_resolve, reject) => {
        rejectFirst = reject
      })
      const loadSettings = vi
        .fn<[], Promise<SemanticMemoryEffectiveSettingsResponse>>()
        .mockReturnValueOnce(first)
        .mockResolvedValueOnce(settings)
      const { container } = render(<SemanticMemoryScopePanel loadSettings={loadSettings} />)

      expect(container.querySelector('[data-testid="semantic-memory-skeleton"]')).toBeNull()
      await act(async () => {
        vi.advanceTimersByTime(299)
      })
      expect(container.querySelector('[data-testid="semantic-memory-skeleton"]')).toBeNull()
      await act(async () => {
        vi.advanceTimersByTime(1)
      })
      expect(container.querySelector('[data-testid="semantic-memory-skeleton"]')).not.toBeNull()
      await act(async () => {
        rejectFirst(new Error('Read failed'))
      })
      expect(screen.queryByText('Read failed')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
      await act(async () => {
        vi.advanceTimersByTime(3_000)
      })
      expect(screen.getByText('Tenant-wide')).toBeVisible()
      expect(loadSettings).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps saved settings visible while a failed refresh retries silently', async () => {
    vi.useFakeTimers()
    try {
      const loadSettings = vi
        .fn<[], Promise<SemanticMemoryEffectiveSettingsResponse>>()
        .mockRejectedValueOnce(new Error('Refresh failed'))
        .mockResolvedValueOnce(settings)
      render(<SemanticMemoryScopePanel initialSettings={settings} loadSettings={loadSettings} />)
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'Refresh' }))
      })
      expect(screen.getByText('Tenant-wide')).toBeVisible()
      expect(screen.queryByText('Refresh failed')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument()
      await act(async () => {
        vi.advanceTimersByTime(3_000)
      })
      expect(screen.getByText('Tenant-wide')).toBeVisible()
      expect(loadSettings).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('shows admitted-work progress with non-admission reasons separate in the details', () => {
    render(
      <SemanticMemoryScopePanel
        initialSettings={{
          ...settings,
          runtime_activation: {
            state: 'active',
            reason_code: 'settings_applied',
            last_unit_at: '2026-10-30T13:00:00.000Z',
            catch_up: {
              since: '2026-10-01T00:00:00.000Z',
              total: 79,
              completed: 60,
              failed: 2,
              admission_excluded_count: 7,
              gate_counts: {
                not_applicable: 5,
                pending: 1,
                drop: 3,
                quarantine: 0,
                review_fallback: 0,
                bulk: 17,
                keep: 74,
              },
            },
          },
        }}
      />
    )
    expect(screen.getByText('Active')).toBeVisible()
    expect(screen.getByText(/Latest email knowledge:/)).toBeVisible()
    expect(screen.getByRole('progressbar', { name: 'Catch-up' })).toHaveAttribute('aria-valuemax', '79')
    fireEvent.click(screen.getByRole('button', { name: 'Knowledge intake details' }))
    expect(screen.getAllByText('60 of 79 emails processed').length).toBeGreaterThan(0)
    expect(screen.getByText('17 emails: classified as bulk mail')).toBeVisible()
    expect(screen.getByText('3 emails: excluded by email review')).toBeVisible()
    expect(
      screen.getByText(
        '7 emails: excluded by saved admission rules (for example, folder or source account)'
      )
    ).toBeVisible()
    expect(screen.getAllByText(/Not effective yet/)).toHaveLength(3)
  })

  it('saves an optimistic full replacement and shows the runtime state returned by Core', async () => {
    const editableSettings: SemanticMemoryEffectiveSettingsResponse = {
      ...settings,
      editable: true,
      scope_modes: settings.scope_modes.map((mode, index) =>
        index === 0 ? { ...mode, mutation_available: true } : mode
      ) as SemanticMemoryEffectiveSettingsResponse['scope_modes'],
    }
    const savedSettings: SemanticMemoryEffectiveSettingsResponse = {
      ...editableSettings,
      source: 'tenant_override',
      revision: 1,
      runtime_activation: { state: 'active', reason_code: 'settings_applied' },
      effective_settings: {
        ...editableSettings.effective_settings,
        email: { ...editableSettings.effective_settings.email, enabled: true },
      },
    }
    const saveSettings = vi.fn(async () => savedSettings)
    render(
      <SemanticMemoryScopePanel initialSettings={editableSettings} saveSettings={saveSettings} />
    )

    expect(screen.getByText('Requested source settings')).toBeVisible()
    fireEvent.click(screen.getByLabelText('Email source'))
    fireEvent.click(screen.getByRole('button', { name: 'Save requested settings' }))

    await waitFor(() => expect(saveSettings).toHaveBeenCalledTimes(1))
    expect(saveSettings).toHaveBeenCalledWith({
      expectedRevision: 0,
      value: expect.objectContaining({
        email: expect.objectContaining({ enabled: true }),
      }),
      idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
    })
    expect(await screen.findByText('Requested source settings saved.')).toBeVisible()
    expect(screen.getByText('Active')).toBeVisible()
  })

  it('saves the requested tenant state when requested and effective settings differ', async () => {
    const requestedSettings = {
      ...settings.effective_settings,
      chat: { ...settings.effective_settings.chat, nextTurnWaitMs: 7_500 },
      email: { ...settings.effective_settings.email, enabled: false },
    }
    const editableSettings: SemanticMemoryEffectiveSettingsResponse = {
      ...settings,
      editable: true,
      source: 'tenant_override',
      revision: 4,
      effective_settings: {
        ...settings.effective_settings,
        email: { ...settings.effective_settings.email, enabled: true },
      },
      requested_settings: requestedSettings,
      scope_modes: settings.scope_modes.map((mode, index) =>
        index === 0 ? { ...mode, mutation_available: true } : mode
      ) as SemanticMemoryEffectiveSettingsResponse['scope_modes'],
    }
    const saveSettings = vi.fn(async () => editableSettings)
    render(
      <SemanticMemoryScopePanel initialSettings={editableSettings} saveSettings={saveSettings} />
    )

    expect(screen.getByLabelText('Email source')).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByLabelText('Next-turn freshness wait (ms)')).toHaveValue(7_500)
    fireEvent.click(screen.getByRole('button', { name: 'Save requested settings' }))

    await waitFor(() => expect(saveSettings).toHaveBeenCalledTimes(1))
    expect(saveSettings).toHaveBeenCalledWith({
      expectedRevision: 4,
      value: requestedSettings,
      idempotencyKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
    })
  })
})

function render(ui: ReactElement, locale: 'en'|'de' = 'en') {
  return rtlRender(
    <NextIntlClientProvider locale={locale} messages={{ settings: locale==='de'?deSettings:enSettings, knowledge: locale==='de'?deKnowledge:enKnowledge }}>
      {ui}
    </NextIntlClientProvider>
  )
}
