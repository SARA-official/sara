import { act, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getIntegrationsVisibility } from '@/lib/api/integrations'
import { IntegrationVisibilityPage } from './IntegrationVisibilityPage'

vi.mock('@/lib/api/integrations', () => ({
  getIntegrationsVisibility: vi.fn(),
  importIntegrationContacts: vi.fn(),
}))
vi.mock('@/design-system', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/design-system')>()),
  useToast: () => ({ toast: vi.fn() }),
}))
vi.mock('./CommunicationTransparencyCard', () => ({
  CommunicationTransparencyCard: () => <div>Communication</div>,
}))

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('IntegrationVisibilityPage terminal states', () => {
  it('replaces loading with a retryable timeout error', async () => {
    vi.mocked(getIntegrationsVisibility).mockRejectedValueOnce(
      new Error('Loading integration visibility timed out. Please try again.')
    )

    render(<IntegrationVisibilityPage />)

    expect(await screen.findByRole('alert')).toHaveTextContent('Integration Visibility Unavailable')
    expect(screen.getByText(/timed out/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeEnabled()
    expect(screen.queryByRole('status', { name: 'Loading integration visibility' })).not.toBeInTheDocument()
  })

  it('does not let background polling abort or strand a foreground load', async () => {
    vi.useFakeTimers()
    let resolveForeground!: (value: ReturnType<typeof visibilityFixture>) => void
    vi.mocked(getIntegrationsVisibility).mockReturnValueOnce(
      new Promise((resolve) => {
        resolveForeground = resolve
      })
    )

    render(<IntegrationVisibilityPage />)
    // Red until the sentence is text inside the status again (screen readers skip a bare aria-label).
    expect.soft(screen.queryByText('Loading integration visibility')).toBeInTheDocument()

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000)
    })
    expect(getIntegrationsVisibility).toHaveBeenCalledTimes(1)

    await act(async () => resolveForeground(visibilityFixture()))
    expect(screen.getByRole('heading', { name: 'Integration Data Visibility' })).toBeInTheDocument()
    expect(screen.queryByRole('status', { name: 'Loading integration visibility' })).not.toBeInTheDocument()
  })
})

function visibilityFixture() {
  return {
    generated_at: '2026-07-23T10:00:00.000Z',
    tenant_id: 'tenant-1',
    user_id: 'user-1',
    tables: { required: [], available: [], missing: [] },
    totals: {
      accounts: 0,
      contacts: 0,
      calendar_events: 0,
      calendar_attendees: 0,
      email_threads: 0,
      email_messages: 0,
      email_attachments: 0,
      sync_runs: 0,
      sync_item_errors: 0,
    },
    providers: [],
    accounts: [],
    recent: {
      contacts: [],
      calendar_events: [],
      emails: [],
      attachments: [],
      sync_runs: [],
      sync_item_errors: [],
    },
    query_errors: [],
  }
}
