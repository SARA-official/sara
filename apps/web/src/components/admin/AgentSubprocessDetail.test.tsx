import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { AgentSubprocessDetail } from './AgentSubprocessDetail'

const api = vi.hoisted(() => ({
  getAgentRuntimeSubprocessDetail: vi.fn(),
}))

vi.mock('@/lib/api/agent-runtime', () => api)
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}))

const detail = {
  schemaVersion: 'team_coordination_read.v1' as const,
  tenantId: 'tenant-a',
  subprocess: {
    kind: 'subprocess' as const,
    subprocessRef: 'subprocess:dispatch-target',
    ownerEmployeeId: 'employee-a',
    workRef: 'session:parent',
    state: 'completed' as const,
    resultRef: 'result:result-target',
    deliveryState: 'delivered' as const,
    deliveryBlockedReasonCode: null,
    children: [
      {
        kind: 'subprocess' as const,
        subprocessRef: 'subprocess:child-target',
        ownerEmployeeId: 'employee-a',
        workRef: 'session:child-parent',
        state: 'running' as const,
        resultRef: null,
        deliveryState: 'not_ready' as const,
        deliveryBlockedReasonCode: null,
        children: [],
      },
    ],
  },
  requesterEmployeeId: 'employee-a',
  responseOwnerEmployeeId: 'employee-a',
  reportingLine: [
    { kind: 'subprocess' as const, ref: 'subprocess:dispatch-target' },
    { kind: 'employee' as const, employeeId: 'employee-a' },
    { kind: 'response_owner' as const, employeeId: 'employee-a' },
  ],
}

function renderDetail() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={queryClient}>
      <AgentSubprocessDetail subprocessId="dispatch-target" />
    </QueryClientProvider>
  )
}

describe('AgentSubprocessDetail', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('renders persisted status, result, delivery, ownership, and bounded children read-only', async () => {
    vi.mocked(api.getAgentRuntimeSubprocessDetail).mockResolvedValue(detail)

    renderDetail()

    expect(screen.getByRole('status')).toHaveTextContent('Loading subprocess detail')
    expect(await screen.findByRole('heading', { name: 'Subprocess detail' })).toBeInTheDocument()
    expect(screen.getByText('tenant-a')).toBeInTheDocument()
    expect(screen.getAllByText('completed')).not.toHaveLength(0)
    expect(screen.getAllByText('result:result-target')).not.toHaveLength(0)
    expect(screen.getByText('subprocess:child-target')).toBeInTheDocument()
    const reportingLine = screen.getByRole('list', { name: 'Reporting line' })
    expect(
      within(reportingLine)
        .getAllByRole('listitem')
        .map((entry) => entry.textContent)
    ).toEqual([
      'Subprocess: subprocess:dispatch-target',
      'Employee: employee-a',
      'Response owner: employee-a',
    ])
    expect(screen.queryByRole('button', { name: /cancel|admit|restart/i })).not.toBeInTheDocument()
    expect(api.getAgentRuntimeSubprocessDetail).toHaveBeenCalledWith(
      'dispatch-target',
      expect.any(AbortSignal)
    )
  })

  it('renders an explicit empty reporting-line state', async () => {
    vi.mocked(api.getAgentRuntimeSubprocessDetail).mockResolvedValue({
      ...detail,
      reportingLine: [],
    })

    renderDetail()

    expect(await screen.findByRole('heading', { name: 'Subprocess detail' })).toBeInTheDocument()
    expect(screen.getByRole('status')).toHaveTextContent('No reporting line recorded.')
    expect(screen.queryByRole('list', { name: 'Reporting line' })).not.toBeInTheDocument()
  })

  it('renders a forbidden state without exposing detail data', async () => {
    vi.mocked(api.getAgentRuntimeSubprocessDetail).mockRejectedValue({
      status: 403,
      message: 'Forbidden',
    })

    renderDetail()

    expect(
      await screen.findByRole('heading', { name: 'Subprocess detail unavailable' })
    ).toBeInTheDocument()
    expect(
      screen.getByText('The authenticated account is not authorized to inspect this record.')
    ).toBeInTheDocument()
    expect(screen.queryByText('tenant-a')).not.toBeInTheDocument()
  })

  it('renders not-found and generic API failure states without falling back to empty detail', async () => {
    vi.mocked(api.getAgentRuntimeSubprocessDetail).mockRejectedValueOnce({ status: 404 })
    renderDetail()

    expect(await screen.findByRole('heading', { name: 'Subprocess not found' })).toBeInTheDocument()
    expect(
      screen.getByText('This subprocess is not visible in the active workspace.')
    ).toBeInTheDocument()

    vi.clearAllMocks()
    vi.mocked(api.getAgentRuntimeSubprocessDetail).mockRejectedValue(new Error('Core unavailable'))
    renderDetail()

    await waitFor(() => {
      expect(
        screen.getAllByRole('heading', { name: 'Subprocess detail unavailable' })
      ).toHaveLength(1)
    })
    expect(screen.getByText('Core unavailable')).toBeInTheDocument()
  })
})
