import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'

import { PlatformUploadLimitsCard } from './PlatformUploadLimitsCard'
import type { EffectiveChatUploadLimits } from '@/components/settings/upload-limits/api'

const MiB = 1024 * 1024
const policy: EffectiveChatUploadLimits = {
  schemaVersion: 1,
  effective: {
    maxFilesPerMessage: 25,
    maxAggregateBytes: 100 * MiB,
    maxFileBytes: 10 * MiB,
  },
  fields: {
    maxFilesPerMessage: {
      value: 25,
      source: 'platform_default',
      tenantOverride: null,
      platformDefault: 25,
      platformMaximum: 50,
      hardCeiling: 50,
    },
    maxAggregateBytes: {
      value: 100 * MiB,
      source: 'platform_default',
      tenantOverride: null,
      platformDefault: 100 * MiB,
      platformMaximum: 200 * MiB,
      hardCeiling: 250 * MiB,
    },
    maxFileBytes: {
      value: 10 * MiB,
      source: 'platform_default',
      tenantOverride: null,
      platformDefault: 10 * MiB,
      platformMaximum: 20 * MiB,
      hardCeiling: 30 * MiB,
    },
  },
  tenantOverrides: {
    maxFilesPerMessage: null,
    maxAggregateBytes: null,
    maxFileBytes: null,
  },
  tenantRevision: null,
  platformDefaults: {
    maxFilesPerMessage: 25,
    maxAggregateBytes: 100 * MiB,
    maxFileBytes: 10 * MiB,
  },
  platformMaximums: {
    maxFilesPerMessage: 50,
    maxAggregateBytes: 200 * MiB,
    maxFileBytes: 20 * MiB,
  },
  platformRevision: 4,
  hardCeilings: {
    maxFilesPerMessage: 50,
    maxAggregateBytes: 250 * MiB,
    maxFileBytes: 30 * MiB,
  },
  editable: false,
}

describe('PlatformUploadLimitsCard', () => {
  it('shows defaults, maxima, ceilings, and revision as distinct values', () => {
    render(<PlatformUploadLimitsCard initialPolicy={policy} />)

    expect(screen.getByText('Platform upload policy')).toBeInTheDocument()
    expect(screen.getByText('25')).toBeInTheDocument()
    expect(screen.getByText('200 MiB')).toBeInTheDocument()
    expect(screen.getByText('250 MiB')).toBeInTheDocument()
    expect(screen.getByText(/Policy revision: 4/)).toBeInTheDocument()
  })
})
