import { fireEvent, render as testingRender, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'
import enSettings from '@/../messages/en/settings.json'
import { EffectiveUploadLimitsCard } from './EffectiveUploadLimitsCard'
import type { EffectiveChatUploadLimits } from './api'

function render(ui: ReactNode) {
  return testingRender(ui, {
    wrapper: ({ children }) => (
      <NextIntlClientProvider locale="en" messages={{ settings: enSettings }}>
        {children}
      </NextIntlClientProvider>
    ),
  })
}

const MiB = 1024 * 1024
const policy: EffectiveChatUploadLimits = {
  schemaVersion: 1,
  effective: {
    maxFilesPerMessage: 12,
    maxAggregateBytes: 200 * MiB,
    maxFileBytes: 10 * MiB,
  },
  fields: {
    maxFilesPerMessage: {
      value: 12,
      source: 'tenant_override',
      tenantOverride: 12,
      platformDefault: 40,
      platformMaximum: 50,
      hardCeiling: 50,
    },
    maxAggregateBytes: {
      value: 200 * MiB,
      source: 'platform_default',
      tenantOverride: null,
      platformDefault: 200 * MiB,
      platformMaximum: 250 * MiB,
      hardCeiling: 250 * MiB,
    },
    maxFileBytes: {
      value: 10 * MiB,
      source: 'tenant_override',
      tenantOverride: 10 * MiB,
      platformDefault: 20 * MiB,
      platformMaximum: 30 * MiB,
      hardCeiling: 30 * MiB,
    },
  },
  tenantOverrides: {
    maxFilesPerMessage: 12,
    maxAggregateBytes: null,
    maxFileBytes: 10 * MiB,
  },
  tenantRevision: 4,
  platformDefaults: {
    maxFilesPerMessage: 40,
    maxAggregateBytes: 200 * MiB,
    maxFileBytes: 20 * MiB,
  },
  platformMaximums: {
    maxFilesPerMessage: 50,
    maxAggregateBytes: 250 * MiB,
    maxFileBytes: 30 * MiB,
  },
  platformRevision: 2,
  hardCeilings: {
    maxFilesPerMessage: 50,
    maxAggregateBytes: 250 * MiB,
    maxFileBytes: 30 * MiB,
  },
  editable: false,
}

describe('EffectiveUploadLimitsCard', () => {
  it('shows effective values, inheritance source and maxima without mutation controls', () => {
    render(<EffectiveUploadLimitsCard initialPolicy={policy} />)

    expect(screen.getByText('12')).toBeInTheDocument()
    expect(screen.getByText('10 MiB')).toBeInTheDocument()
    expect(screen.getAllByText(/Workspace override/)).toHaveLength(2)
    expect(screen.getByText(/Platform default/)).toBeInTheDocument()
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
    expect(screen.queryByText(/Save/i)).not.toBeInTheDocument()
  })

  it('refreshes through the isolated read API dependency', async () => {
    const loadPolicy = vi.fn(async () => policy)
    render(<EffectiveUploadLimitsCard initialPolicy={policy} loadPolicy={loadPolicy} />)

    fireEvent.click(screen.getByRole('button', { name: 'Refresh upload limits' }))
    await waitFor(() => expect(loadPolicy).toHaveBeenCalledTimes(1))
  })
})
