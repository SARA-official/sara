import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ContactProposalDetail } from './ContactProposalDetail'
import type { ContactsV2OverviewRead } from '@/lib/api/contacts'
import type { Proposal } from '@/lib/api/proposals'

const calls = vi.hoisted(() => ({ get: vi.fn(), accept: vi.fn(), reject: vi.fn() }))
vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, string>) =>
    values ? `${key}:${Object.values(values).join(',')}` : key,
}))
vi.mock('@/lib/api/proposals', () => ({
  getProposalById: calls.get,
  acceptProposal: calls.accept,
  rejectProposal: calls.reject,
}))

const contactId = '00000000-0000-4000-8000-000000000001'
const tenantId = '00000000-0000-4000-8000-000000000002'
const proposalId = '00000000-0000-4000-8000-000000000003'
const item = {
  id: `proposal:${proposalId}`,
  proposal_id: proposalId,
  title: 'Sourced proposal',
  code: 'proposal_proposed',
  capability: 'ready',
  actions: ['accept', 'reject'],
  source_refs: ['interaction:example'],
} as NonNullable<ContactsV2OverviewRead['data']>['ready_items'][number]
const proposal = {
  id: proposalId,
  contact_id: contactId,
  tenant_id: tenantId,
  status: 'proposed',
  title: 'Sourced proposal',
  type: 'next_action',
  original_text: 'Original source text',
  final_text: null,
  agent_id: 'agent:one',
  created_at: '2026-09-17T00:00:00Z',
  updated_at: '2026-09-18T00:00:00Z',
} as Proposal

function view(override = {}) {
  return render(
    <ContactProposalDetail
      item={item}
      contactId={contactId}
      tenantId={tenantId}
      onClose={vi.fn()}
      onChanged={vi.fn()}
      {...override}
    />
  )
}

beforeEach(() => {
  calls.get.mockReset().mockResolvedValue(proposal)
  calls.accept.mockReset()
  calls.reject.mockReset()
})

describe('ContactProposalDetail', () => {
  it('W08-A3-T01 opens the exact proposal and displays identity, content, author, version and source', async () => {
    view()
    expect(calls.get).toHaveBeenCalledWith(proposalId)
    expect(await screen.findByText('Original source text')).toBeInTheDocument()
    expect(screen.getByText('agent:one')).toBeInTheDocument()
    expect(screen.getByText('interaction:example')).toBeInTheDocument()
    expect(screen.getAllByText('2026-09-18T00:00:00Z')).toHaveLength(2)
    expect(screen.queryByRole('button', { name: /snooze|send|execute/i })).not.toBeInTheDocument()
  })

  it.each([
    ['another contact', { contact_id: 'another-contact' }],
    ['another tenant', { tenant_id: 'another-tenant' }],
    ['another proposal', { id: 'another-proposal' }],
  ])('W08-A3-T02 refuses details for %s', async (_label, mismatch) => {
    calls.get.mockResolvedValue({ ...proposal, ...mismatch })
    view()
    expect(await screen.findByText('proposalIdentityUnavailable')).toBeInTheDocument()
    expect(screen.queryByText('Original source text')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'acceptProposal' })).not.toBeInTheDocument()
  })

  it('W08-A3-T02 refuses a Ready Item with a conflicting explicit proposal ID', async () => {
    render(
      <ContactProposalDetail
        item={{ ...item, proposal_id: 'another-proposal' }}
        contactId={contactId}
        tenantId={tenantId}
        onClose={vi.fn()}
        onChanged={vi.fn()}
      />
    )
    expect(await screen.findByText('proposalIdentityUnavailable')).toBeInTheDocument()
    expect(calls.get).not.toHaveBeenCalled()
  })

  it('W08-A3-T04 confirms Accept only after the canonical API returns the expected status', async () => {
    const onChanged = vi.fn()
    calls.accept.mockResolvedValue({ ...proposal, status: 'accepted' })
    view({ onChanged })
    fireEvent.click(await screen.findByRole('button', { name: 'acceptProposal' }))
    await waitFor(() => expect(screen.getByText('accepted')).toBeInTheDocument())
    expect(calls.accept).toHaveBeenCalledWith(proposalId)
    expect(onChanged).toHaveBeenCalledOnce()
    expect(screen.queryByRole('button', { name: 'acceptProposal' })).not.toBeInTheDocument()
  })

  it('W08-A3-T02 keeps detail readable when Core supplies no decision availability', async () => {
    const unavailable = { ...item, capability: 'unavailable' as const }
    render(
      <ContactProposalDetail
        item={unavailable}
        contactId={contactId}
        tenantId={tenantId}
        onClose={vi.fn()}
        onChanged={vi.fn()}
      />
    )
    expect(await screen.findByText('Original source text')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'acceptProposal' })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'rejectProposal' })).not.toBeInTheDocument()
  })

  it('W08-A3-T04 requires a reason for Reject and never confirms a mismatched result', async () => {
    calls.reject.mockResolvedValue({ ...proposal, status: 'accepted' })
    view()
    const reject = await screen.findByRole('button', { name: 'rejectProposal' })
    expect(reject).toBeDisabled()
    fireEvent.change(screen.getByLabelText('rejectReason'), { target: { value: 'Incorrect' } })
    fireEvent.click(reject)
    await waitFor(() => expect(screen.getByText('decisionFailed')).toBeInTheDocument())
    expect(calls.reject).toHaveBeenCalledWith(proposalId, 'Incorrect')
    expect(screen.queryByText('rejected')).not.toBeInTheDocument()
  })
})
