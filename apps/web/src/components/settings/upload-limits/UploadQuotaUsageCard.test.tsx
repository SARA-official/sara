import { fireEvent, render as testingRender, screen, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'
import enSettings from '@/../messages/en/settings.json'

import { UploadQuotaUsageCard } from './UploadQuotaUsageCard'
import type { UploadQuotaUsage } from './api'

function render(ui: ReactNode) {
  return testingRender(ui, {
    wrapper: ({ children }) => (
      <NextIntlClientProvider locale="en" messages={{ settings: enSettings }}>
        {children}
      </NextIntlClientProvider>
    ),
  })
}

const GiB = 1024 * 1024 * 1024
const snapshot: UploadQuotaUsage = {
  schemaVersion: 1,
  measuredAt: '2026-07-19T00:00:00.000Z',
  usage: {
    storageLogicalBytes: GiB,
    storageObjectCount: 20,
    activeDraftBytes: 10 * 1024 * 1024,
    activeDraftCount: 2,
    reservedBytes: 5 * 1024 * 1024,
    concurrentRequests: 1,
    ingressBytes24h: 2 * GiB,
    reclaimPending: 3,
    reclaimFailed: 0,
  },
  quotas: {
    storageLogicalBytes: 100 * GiB,
    storageObjectCount: 250_000,
    activeDraftBytes: GiB,
    activeDraftCount: 200,
    dailyIngressBytes: 25 * GiB,
    concurrentRequests: 4,
  },
}

describe('UploadQuotaUsageCard', () => {
  it('distinguishes measured usage, quotas, and active reservations', () => {
    render(<UploadQuotaUsageCard initialUsage={snapshot} />)

    expect(screen.getByText('1 GiB')).toBeInTheDocument()
    expect(screen.getByText(/1% of 100 GiB/)).toBeInTheDocument()
    expect(screen.getByText(/Reserved now:/)).toHaveTextContent('5 MiB')
    expect(screen.getByText(/Drafts:/)).toHaveTextContent('2 / 200')
    expect(screen.getByText(/Reclaim failed:/)).toHaveTextContent('0')
  })

  it('refreshes through the shared tenant usage query', async () => {
    const loadUsage = vi.fn(async () => snapshot)
    render(<UploadQuotaUsageCard initialUsage={snapshot} loadUsage={loadUsage} />)

    fireEvent.click(screen.getByRole('button', { name: 'Refresh upload usage' }))
    await waitFor(() => expect(loadUsage).toHaveBeenCalledTimes(1))
  })
})
