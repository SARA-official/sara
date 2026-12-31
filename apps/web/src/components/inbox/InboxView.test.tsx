import { act, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getProposalById, getProposals, type Proposal } from '@/lib/api/proposals'
import { InboxView } from './InboxView'

const router = { push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), refresh: vi.fn() }

vi.mock('next/navigation', () => ({ useRouter: () => router }))
vi.mock('@/components/mobile', () => ({ IdentityBar: () => <div>Identity</div> }))
vi.mock('./TaskCard', () => ({ TaskCard: () => <div>Task</div> }))
vi.mock('@/lib/api/proposals', () => ({
  acceptProposal: vi.fn(),
  getProposalById: vi.fn(),
  getProposals: vi.fn(),
  rejectProposal: vi.fn(),
  updateProposal: vi.fn(),
}))

beforeEach(() => {
  vi.clearAllMocks()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('InboxView terminal states', () => {
  it('keeps the empty state visible instead of erasing it with a timed redirect', async () => {
    vi.useFakeTimers()
    vi.mocked(getProposals).mockResolvedValueOnce([])

    render(<InboxView />)
    await act(async () => {
      await Promise.resolve()
      await Promise.resolve()
    })

    expect(screen.getByRole('heading', { name: 'All caught up!' })).toBeInTheDocument()
    act(() => vi.advanceTimersByTime(3_000))
    expect(screen.getByRole('heading', { name: 'All caught up!' })).toBeInTheDocument()
    expect(router.replace).not.toHaveBeenCalled()
  })

  it('retries the proposal request without reloading the route', async () => {
    vi.mocked(getProposals)
      .mockRejectedValueOnce(new Error('Inbox unavailable'))
      .mockResolvedValueOnce([])

    render(<InboxView />)
    await screen.findByText('Inbox unavailable')
    await act(async () => screen.getByRole('button', { name: 'Retry' }).click())

    expect(await screen.findByRole('heading', { name: 'All caught up!' })).toBeInTheDocument()
    expect(getProposals).toHaveBeenCalledTimes(2)
    expect(router.refresh).not.toHaveBeenCalled()
  })

  it('requests only the currently visible proposal card through the existing detail GET', async () => {
    const proposal = {
      id: 'proposal-visible',
      interaction_id: 'interaction-1',
      agent_id: 'agent-1',
      contact_id: null,
      project_id: null,
      hat_id: 'hat-1',
      type: 'action_plan',
      status: 'proposed',
      title: 'Visible proposal',
      summary: null,
      original_text: 'Visible proposal text',
      final_text: null,
      actions: [],
      plan: {},
      source_automation_run_id: null,
      auto_execute: false,
      was_edited: false,
      feedback_notes: null,
      cost_tokens: 0,
      performance_metrics: {},
      accepted_at: null,
      executed_at: null,
      tenant_id: 'tenant-1',
      created_at: '2026-10-01T00:00:00.000Z',
      updated_at: '2026-10-01T00:00:00.000Z',
    } as Proposal
    vi.mocked(getProposals).mockResolvedValueOnce([proposal])
    vi.mocked(getProposalById).mockResolvedValueOnce(proposal)

    render(<InboxView />)

    await waitFor(() => expect(getProposalById).toHaveBeenCalledWith(proposal.id))
    expect(getProposalById).toHaveBeenCalledTimes(1)
    expect(getProposals).toHaveBeenCalledTimes(1)
  })
})
