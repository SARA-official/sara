import { NextIntlClientProvider } from 'next-intl'
import type { ReactElement } from 'react'
import enSettings from '@/../messages/en/settings.json'
import { fireEvent, render as rtlRender, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  getEvaluationHandoffSummary,
  materializeReviewWork,
  processEvaluationHandoffs,
} from '@/lib/api/review-center-admin'
import { ReviewSourceDiscovery } from './ReviewSourceDiscovery'

vi.mock('@/lib/api/review-center-admin', () => ({
  getEvaluationHandoffSummary: vi.fn(),
  materializeReviewWork: vi.fn(),
  processEvaluationHandoffs: vi.fn(),
}))

const emptyHandoffSummary = {
  schema: 'sara.review-center.evaluation-handoff-summary.v1' as const,
  counts: {
    total: 0,
    pending: 0,
    processing: 0,
    materialized: 0,
    blocked: 0,
    error: 0,
  },
  issues: [],
}

describe('ReviewSourceDiscovery', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(getEvaluationHandoffSummary).mockResolvedValue(emptyHandoffSummary)
  })

  it('materializes bounded review work on demand and reports reconciled counts', async () => {
    vi.mocked(materializeReviewWork).mockResolvedValue({
      discoveredCount: 3,
      registeredCount: 1,
      alreadyPresentCount: 1,
      failedCount: 1,
      failures: [
        {
          sourceRef: 'tool-broker-artifact:00000000-0000-0000-0000-000000000001',
          code: 'SOURCE_UNAVAILABLE',
          message: 'One canonical source is temporarily unavailable.',
        },
      ],
      limitations: ['Only current representative evidence is discoverable.'],
    })

    render(<ReviewSourceDiscovery scope="platform" tenantId="tenant-1" />)

    expect(materializeReviewWork).not.toHaveBeenCalled()
    expect(screen.getByText(/validated M13 representative-suite artifacts/i)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Find review work' })).toBeDisabled()
    fireEvent.change(screen.getByLabelText('Operator note'), {
      target: { value: 'Register the validated review evidence.' },
    })

    fireEvent.click(screen.getByRole('button', { name: 'Find review work' }))

    await waitFor(() => {
      expect(materializeReviewWork).toHaveBeenCalledWith({
        tenantId: 'tenant-1',
        limit: 25,
        reason: 'Register the validated review evidence.',
      })
    })
    expect(await screen.findByText('Discovered')).toBeInTheDocument()
    expect(screen.getByText('Registered')).toBeInTheDocument()
    expect(screen.getByText('Already present')).toBeInTheDocument()
    expect(screen.getByText('Failed')).toBeInTheDocument()
    expect(screen.getByText('One canonical source is temporarily unavailable.')).toBeInTheDocument()
    expect(screen.queryByText('Review prepared source evidence')).not.toBeInTheDocument()
  })

  it('does not treat an empty discovery result as evidence coverage', async () => {
    vi.mocked(materializeReviewWork).mockResolvedValue({
      discoveredCount: 0,
      registeredCount: 0,
      alreadyPresentCount: 0,
      failedCount: 0,
      failures: [],
      limitations: [],
    })

    render(<ReviewSourceDiscovery scope="tenant" />)
    fireEvent.click(screen.getByRole('button', { name: 'Find review work' }))

    expect(
      await screen.findByText(/does not prove that the workspace has complete evidence coverage/i)
    ).toBeInTheDocument()
  })

  it('shows human-readable handoff status and retries incomplete delivery', async () => {
    const incomplete = {
      ...emptyHandoffSummary,
      counts: { ...emptyHandoffSummary.counts, total: 1, error: 1 },
      issues: [
        {
          sourceLabel: 'Atomic Unit representative review',
          status: 'error' as const,
          message: 'The evaluation result could not be updated and can be retried.',
          updatedAt: '2026-07-15T12:00:00.000Z',
          retryable: true,
        },
      ],
    }
    vi.mocked(getEvaluationHandoffSummary).mockResolvedValue(incomplete)
    vi.mocked(processEvaluationHandoffs).mockResolvedValue({
      processedCount: 1,
      materializedCount: 1,
      blockedCount: 0,
      errorCount: 0,
      summary: {
        ...emptyHandoffSummary,
        counts: { ...emptyHandoffSummary.counts, total: 1, materialized: 1 },
      },
    })

    render(<ReviewSourceDiscovery scope="platform" tenantId="tenant-1" />)

    expect(await screen.findByText('Atomic Unit representative review')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('Operator note'), {
      target: { value: 'Retry the incomplete evaluation delivery.' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Retry incomplete handoffs' }))

    await waitFor(() => {
      expect(processEvaluationHandoffs).toHaveBeenCalledWith({
        tenantId: 'tenant-1',
        limit: 10,
        reason: 'Retry the incomplete evaluation delivery.',
      })
    })
    const status = await screen.findByLabelText('Evaluation handoff status')
    expect(status).toHaveTextContent(/1 delivered/i)
    expect(status).toHaveTextContent(/0 incomplete/i)
  })
})

function render(ui: ReactElement) {
  return rtlRender(ui, {
    wrapper: ({ children }) => (
      <NextIntlClientProvider locale="en" messages={{ settings: enSettings }}>
        {children}
      </NextIntlClientProvider>
    ),
  })
}
