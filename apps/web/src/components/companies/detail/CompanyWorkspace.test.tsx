import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { describe, expect, it, vi } from 'vitest'
import messages from '../../../../messages/en/crm.json'
import { CompanyWorkspace } from './CompanyWorkspace'

// jsdom has no ResizeObserver; the workspace uses one to align its content.
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
)

vi.mock('../CompanyDetailHeader', () => ({
  CompanyDetailHeader: ({ company }: { company: { name: string } }) => (
    <header data-testid="company-header">{company.name}</header>
  ),
}))
vi.mock('../CompanyContactsList', () => ({
  CompanyContactsList: ({ contacts }: { contacts: unknown[] }) => (
    <div data-testid="company-contacts">{contacts.length} contacts</div>
  ),
}))
vi.mock('@/components/knowledge/EntityKnowledgePanel', () => ({
  EntityKnowledgePanel: () => <div data-testid="company-knowledge">Company knowledge</div>,
}))
vi.mock('@/components/knowledge/ObjectWikiBoundary', () => ({
  ObjectWikiBoundary: ({ objectType, objectId }: { objectType: string; objectId: string }) => (
    <div
      data-testid="company-wiki-boundary"
      data-object-type={objectType}
      data-object-id={objectId}
    >
      Company wiki
    </div>
  ),
}))
// Panels that fetch for themselves or need the app router are stood in for by a marker.
vi.mock('@/components/dam/RecordFilesSection', () => ({ RecordFilesSection: () => null }))
vi.mock('./CompanyCanonicalTasks', () => ({
  CompanyCanonicalTasks: ({ companyId, mode }: { companyId: string; mode: string }) => (
    <div data-testid="company-task-panes" data-company-id={companyId} data-mode={mode} />
  ),
}))
vi.mock('./useCompanyTasks', () => ({
  useCompanyTasks: (_identity: unknown, _companyId: string, tasks?: unknown[]) =>
    tasks ? { status: 'loaded', tasks, refresh: vi.fn() } : { status: 'loading' },
}))

const company = {
  id: 'company-1',
  name: 'nord-werft',
  website: 'nord-werft.example',
  industry: 'Construction services',
  size: '11-50',
  created_at: '2026-03-12T10:00:00Z',
  updated_at: '2026-10-07T10:05:00Z',
}

const projects = [
  {
    id: 'project-1',
    tenant_id: 'tenant-1',
    company_id: company.id,
    name: 'Website relaunch',
    goal: 'Publish the new website',
    description: 'Current delivery project',
    status: 'paused-by-client',
    priority: 'critical',
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-10-01T00:00:00Z',
  },
]

const emptyProfile = { addresses: [], phones: [], logo_asset_id: null, logo_asset: null }

function renderWorkspace({
  withTasks = false,
  wikiEnabled,
}: { withTasks?: boolean; wikiEnabled?: boolean } = {}) {
  const client = new QueryClient()
  return render(
    <NextIntlClientProvider locale="en" messages={{ crm: messages }} timeZone="UTC">
      <CompanyWorkspace
        company={company}
        tenantId="tenant-1"
        contacts={[
          {
            id: 'contact-1',
            first_name: 'Peter',
            last_name: 'Berger',
            email: 'peter@nord-werft.example',
          },
        ]}
        contactOptions={[]}
        projects={projects}
        tasks={
          withTasks
            ? [
                {
                  id: 'task-1',
                  title: 'Approve homepage copy',
                  status: 'review',
                  priority: 'high',
                  due_date: '2026-10-12T10:00:00Z',
                  created_at: '2026-10-01T10:00:00Z',
                  project_id: 'project-1',
                  company_id: company.id,
                },
                {
                  id: 'task-2',
                  title: 'Confirm project owner',
                  status: 'todo',
                  priority: 'medium',
                  due_date: null,
                  created_at: '2026-10-02T10:00:00Z',
                  project_id: 'project-1',
                  company_id: company.id,
                },
              ]
            : undefined
        }
        wikiEnabled={wikiEnabled}
        profile={emptyProfile}
      />
    </NextIntlClientProvider>,
    { wrapper: ({ children }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> }
  )
}

// The shared tabs switch on pointer down, as a mouse does it.
const openTab = (name: RegExp) =>
  fireEvent.mouseDown(screen.getByRole('tab', { name }), { button: 0 })
// A rail entry's name also carries its count, which is "?" while it is unknown.
const openSection = (name: RegExp) => fireEvent.click(screen.getByRole('button', { name }))

describe('CompanyWorkspace', () => {
  it('keeps real company totals and exact project values visible without inventing activity', () => {
    renderWorkspace()

    expect(screen.getAllByText('Website relaunch')).toHaveLength(2)
    expect(screen.getByText('Paused by client')).toBeInTheDocument()
    expect(screen.getByText('Critical')).toBeInTheDocument()
    // There is no activity source for companies, so no interaction figure is shown at all.
    expect(screen.queryByText(/interactions/i)).not.toBeInTheDocument()
  })

  it('keeps every final workspace view reachable and gives an unavailable view one honest explanation', () => {
    renderWorkspace()

    for (const name of [
      'Overview',
      'Details',
      'Plan',
      'Table',
      'Board',
      'Timeline',
      'News',
      'Suggestions',
    ]) {
      // The name may continue with the task count.
      expect(screen.getByRole('tab', { name: new RegExp(`^${name}`) })).toBeInTheDocument()
    }

    openTab(/^Plan/)
    expect(screen.getByRole('heading', { name: 'Company master plan' })).toBeInTheDocument()
    expect(screen.getByText(/cannot show complete company plans/i)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /update plan/i })).not.toBeInTheDocument()
  })

  it('hides the company wiki and keeps the legacy knowledge card when the wiki UI is switched off', () => {
    renderWorkspace({ wikiEnabled: false })

    openSection(/^Knowledge/)
    expect(screen.getByTestId('company-knowledge')).toBeInTheDocument()
    expect(screen.queryByTestId('company-wiki-boundary')).not.toBeInTheDocument()
  })

  it('keeps the existing contact and knowledge surfaces reachable', () => {
    renderWorkspace()

    openTab(/^Details/)
    expect(screen.getByRole('link', { name: /^Peter / })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Manage contacts' })).toBeInTheDocument()
    expect(screen.getByText(/· 11-50/)).toBeInTheDocument()

    // The wiki belongs to the knowledge section only; it is not mounted on the summary.
    expect(screen.queryByTestId('company-wiki-boundary')).not.toBeInTheDocument()

    openSection(/^Knowledge/)
    expect(screen.getByTestId('company-knowledge')).toBeInTheDocument()
    // Plan item AU6.company-wiki: the company wiki is added next to the legacy knowledge card,
    // which stays (it remains the primary store until AU6.consumer-migration).
    const wiki = screen.getByTestId('company-wiki-boundary')
    expect(wiki).toHaveAttribute('data-object-type', 'company')
    expect(wiki).toHaveAttribute('data-object-id', company.id)

    for (const name of ['Requests', 'One-offs', 'Routines']) {
      expect(screen.getByRole('button', { name: new RegExp(`^${name}`) })).toBeInTheDocument()
    }
    openSection(/^Requests/)
    expect(
      screen.getByText('Complete company-linked requests are not connected yet.')
    ).toBeInTheDocument()

    openSection(/^Contacts & agents/)
    expect(screen.getByTestId('company-contacts')).toHaveTextContent('1 contacts')
    expect(screen.getByRole('heading', { name: 'People & agents' })).toBeInTheDocument()
  })

  it('hands table and board to the canonical task panes and lists every task on the timeline', () => {
    renderWorkspace({ withTasks: true })

    for (const [tab, mode] of [
      [/^Table/, 'table'],
      [/^Board/, 'board'],
    ] as const) {
      openTab(tab)
      const panes = screen.getByTestId('company-task-panes')
      expect(panes).toHaveAttribute('data-company-id', company.id)
      expect(panes).toHaveAttribute('data-mode', mode)
    }

    openTab(/^Timeline/)
    expect(screen.getByRole('link', { name: /Approve homepage copy/ })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: /Confirm project owner/ })).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: /Undated work/ })).toBeInTheDocument()
    expect(screen.queryByText('No dated company work is available.')).not.toBeInTheDocument()
  })
})
