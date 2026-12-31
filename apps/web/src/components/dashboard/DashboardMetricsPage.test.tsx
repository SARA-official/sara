import { fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { useQuery } from '@tanstack/react-query'
import { DashboardMetricsPage } from './DashboardMetricsPage'

vi.mock('@tanstack/react-query', () => ({ useQuery: vi.fn() }))
const capability = vi.hoisted(() => ({
  isPlatformAdmin: false,
  isChecking: false,
  error: null as Error | null,
  retry: vi.fn(),
}))

vi.mock('@/lib/hooks/usePlatformAdminCapability', () => ({
  usePlatformAdminCapability: () => capability,
}))
vi.mock('./CommunicationTransparencyCard', () => ({
  CommunicationTransparencyCard: () => <div>Communication</div>,
}))
vi.mock('./RecentActivityCard', () => ({
  RecentActivityCard: () => <div>RecentActivity</div>,
}))

beforeEach(() => {
  capability.isPlatformAdmin = false
  capability.isChecking = false
  capability.error = null
  capability.retry.mockReset()
})

function mockQueries() {
  vi.mocked(useQuery).mockImplementation((options: { queryKey: readonly unknown[] }) => {
    if (options.queryKey[0] === 'dashboard-runtime-overview') {
      return {
        data: {
          heartbeat: null,
          heartbeatAccess: 'authorization_limited',
          team: null,
          agenticPreflight: null,
          autonomyRunCount: 0,
          recentAutonomyRuns: [],
          toolCapabilities: null,
          integrations: null,
        },
        error: null,
        isLoading: false,
        isFetching: false,
        refetch: vi.fn(),
      } as never
    }
    return {
      data: null,
      error: null,
      isLoading: true,
      isFetching: false,
      refetch: vi.fn(),
    } as never
  })
}

describe('DashboardMetricsPage tenant diagnostics', () => {
  it('renders authorization-limited heartbeat state instead of stopped', () => {
    mockQueries()

    render(<DashboardMetricsPage />)

    expect(screen.getByText('Access limited')).toBeInTheDocument()
    expect(screen.getByText(/Platform diagnostic access is required/)).toBeInTheDocument()
    expect(screen.queryByText('Stopped')).not.toBeInTheDocument()
  })

  it('keeps a server capability failure unknown and retryable', () => {
    capability.error = new Error('Capability service unavailable')
    mockQueries()

    render(<DashboardMetricsPage />)

    expect(screen.getByText('Diagnostic access unknown')).toBeInTheDocument()
    expect(screen.getByText(/No heartbeat state has been inferred/)).toBeInTheDocument()
    expect(screen.queryByText('Access limited')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry access check' }))
    expect(capability.retry).toHaveBeenCalledOnce()
  })
})
