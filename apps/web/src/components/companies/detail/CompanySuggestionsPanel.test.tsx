import { render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { getCompanyProposals } from '@/lib/api/proposals'
import { CompanySuggestionsPanel } from './CompanySuggestionsPanel'
import messages from '../../../../messages/en/crm.json'

vi.mock('@/lib/api/proposals', () => ({ getCompanyProposals: vi.fn() }))

function proposal(id: string, projectId: string) {
  return {
    id,
    interaction_id: 'interaction-1',
    agent_id: 'agent-1',
    contact_id: null,
    project_id: projectId,
    company_id: null,
    hat_id: 'hat-1',
    type: 'next_action' as const,
    status: 'proposed' as const,
    title: `Suggestion ${id}`,
    summary: 'Prepared from canonical project context.',
    original_text: '',
    final_text: null,
    actions: [],
    plan: {},
    source_automation_run_id: null,
    auto_execute: false,
    was_edited: false,
    feedback_notes: null,
    cost_tokens: 0,
    performance_metrics: null,
    accepted_at: null,
    decided_by_user_profile_id: null,
    decided_by_name: null,
    decided_at: null,
    executed_at: null,
    tenant_id: 'tenant-1',
    created_at: '2026-10-02T10:00:00Z',
    updated_at: '2026-10-02T10:00:00Z',
  }
}

function renderPanel(panel: React.ReactNode) {
  return render(
    <NextIntlClientProvider locale="en" messages={{ crm: messages }}>
      {panel}
    </NextIntlClientProvider>
  )
}

function companyResult(items: ReturnType<typeof proposal>[]) {
  return {
    items: items.map((item) => ({ ...item, company_link_sources: ['project' as const] })),
    total: items.length,
    scope: {
      kind: 'direct_project_contact_relationships' as const,
      company_id: 'company-1',
      sources: ['direct' as const, 'project' as const, 'contact' as const],
      direct_company_supported: true as const,
    },
  }
}

describe('CompanySuggestionsPanel', () => {
  beforeEach(() => vi.mocked(getCompanyProposals).mockReset())

  it('loads the complete canonical company proposal collection once', async () => {
    vi.mocked(getCompanyProposals).mockResolvedValueOnce(
      companyResult([proposal('one', 'project-1'), proposal('two', 'project-2')])
    )

    renderPanel(
      <CompanySuggestionsPanel
        companyId="company-1"
        projects={[
          { id: 'project-1', name: 'Website relaunch' },
          { id: 'project-2', name: 'Studio move' },
        ]}
        title="Suggestions"
      />
    )

    expect(await screen.findByText('Suggestion one')).toBeInTheDocument()
    expect(screen.getByText('Suggestion two')).toBeInTheDocument()
    expect(getCompanyProposals).toHaveBeenCalledOnce()
    expect(getCompanyProposals).toHaveBeenCalledWith('company-1')
  })

  it('shows a verified empty state after checking project and contact relationships', async () => {
    vi.mocked(getCompanyProposals).mockResolvedValueOnce(companyResult([]))
    renderPanel(<CompanySuggestionsPanel companyId="company-1" projects={[]} title="Suggestions" />)
    expect(await screen.findByText('No proposals are linked to this company.')).toBeInTheDocument()
    expect(getCompanyProposals).toHaveBeenCalledWith('company-1')
    expect(screen.queryByRole('link', { name: /global proposals/i })).not.toBeInTheDocument()
  })

  it('shows the recorded decision actor and time for decided proposals', async () => {
    vi.mocked(getCompanyProposals).mockResolvedValueOnce(
      companyResult([
        {
          ...proposal('decided', 'project-1'),
          status: 'accepted' as const,
          decided_by_user_profile_id: 'profile-1',
          decided_by_name: 'Alex Example',
          decided_at: '2026-10-08T08:45:00Z',
        },
        {
          ...proposal('legacy-decision', 'project-1'),
          status: 'rejected' as const,
        },
      ])
    )

    renderPanel(<CompanySuggestionsPanel companyId="company-1" projects={[]} title="Decisions" />)

    expect(await screen.findByText(/Decided by Alex Example/)).toBeInTheDocument()
    expect(screen.getByText('Unknown actor')).toBeInTheDocument()
  })
})
