import { fireEvent, render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { Proposal } from '@/lib/api/proposals'
import { ProposalCard } from './ProposalCard'
import { ProposalDetailDialog } from './ProposalDetailDialog'

vi.mock('@/lib/api/proposals', () => ({
  acceptProposal: vi.fn(),
  rejectProposal: vi.fn(),
  executeProposal: vi.fn(),
  cancelProposal: vi.fn(),
  editProposal: vi.fn(),
  addProposalFeedback: vi.fn(),
}))

function makeProposal({
  status = 'accepted',
  florence = false,
  sourceMismatch,
}: {
  status?: Proposal['status']
  florence?: boolean
  sourceMismatch?: 'id' | 'tenant' | 'user' | 'type' | 'missing'
} = {}): Proposal {
  const sourceId = 'email-123'
  const source = {
    source_feature: 'mails',
    source_route: '/feed',
    source_entity_type: sourceMismatch === 'type' ? 'contact' : 'email_message',
    source_type: 'email_message',
    source_entity_id: sourceMismatch === 'id' ? 'other-email' : sourceId,
    source_id: sourceId,
    tenant_id: sourceMismatch === 'tenant' ? 'other-tenant' : 'tenant-123',
    user_id: sourceMismatch === 'user' ? '' : 'user-123',
    hat_id: 'hat-123',
  }
  return {
    id: 'proposal-123',
    interaction_id: 'interaction-123',
    agent_id: 'agent-123',
    contact_id: null,
    project_id: null,
    hat_id: 'hat-123',
    type: florence ? 'next_action' : 'action_plan',
    status,
    title: 'Follow up on email',
    summary: null,
    original_text: 'Follow up with the sender next week.',
    final_text: null,
    actions: florence
      ? [
          {
            tool: 'task.create',
            intent: 'tasks.create',
            requires_approval: true,
            payload_preview: { title: 'Follow up with sender', due_date: '2026-10-06T10:00:00Z' },
          },
        ]
      : [],
    plan: florence && sourceMismatch !== 'missing' ? { source } : {},
    source_automation_run_id: null,
    auto_execute: false,
    was_edited: false,
    feedback_notes: null,
    cost_tokens: 0,
    performance_metrics: florence
      ? {
          source_feature: 'mails',
          source_route: '/feed',
          source_entity_type: 'email_message',
          source_entity_id: sourceId,
        }
      : {},
    accepted_at: status === 'accepted' ? '2026-09-29T10:00:00.000Z' : null,
    executed_at: null,
    tenant_id: 'tenant-123',
    created_at: '2026-09-29T09:00:00.000Z',
    updated_at: '2026-09-29T10:00:00.000Z',
  }
}

describe('Florence email follow-up proposal UI', () => {
  it('shows accepted state and removes both Execute actions for Florence follow-ups', async () => {
    const user = userEvent.setup()
    render(<ProposalCard proposal={makeProposal({ florence: true })} />)

    expect(screen.getByRole('status')).toHaveTextContent('Accepted — no second Execute needed.')
    expect(screen.queryByRole('button', { name: 'Execute' })).not.toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'More proposal actions' }))
    expect(screen.queryByRole('menuitem', { name: 'Execute' })).not.toBeInTheDocument()
  })

  it('leaves generic accepted proposal Execute actions unchanged', async () => {
    const user = userEvent.setup()
    render(<ProposalCard proposal={makeProposal()} />)

    expect(screen.getByRole('button', { name: 'Execute' })).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'More proposal actions' }))
    expect(screen.getByRole('menuitem', { name: 'Execute' })).toBeInTheDocument()
  })

  it.each(['id', 'tenant', 'user', 'type', 'missing'] as const)(
    'keeps Execute visible if Florence source metadata is not exact (%s)',
    (sourceMismatch) => {
      render(<ProposalCard proposal={makeProposal({ florence: true, sourceMismatch })} />)
      expect(screen.getByRole('button', { name: 'Execute' })).toBeInTheDocument()
    }
  )

  it('hides Execute in Florence review and explains the accepted state without claiming a Task exists', () => {
    const onAccept = vi.fn()
    const dialogProps = {
      open: true,
      onOpenChange: vi.fn(),
      onAccept,
      onReject: vi.fn(),
      onSend: vi.fn(),
      onUpdate: vi.fn(),
    }

    const { rerender } = render(
      <ProposalDetailDialog
        proposal={makeProposal({ status: 'proposed', florence: true })}
        {...dialogProps}
      />
    )
    expect(screen.getByRole('button', { name: 'Accept' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Execute' })).not.toBeInTheDocument()

    rerender(
      <ProposalDetailDialog
        proposal={makeProposal({ status: 'accepted', florence: true })}
        {...dialogProps}
      />
    )
    expect(screen.getByText(/Accepted — no second Execute needed/)).toBeInTheDocument()
    expect(screen.queryByText(/Task created/i)).not.toBeInTheDocument()
  })
})
