import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import messages from '../../../messages/en/crm.json'
import { CompaniesPage } from './CompaniesPage'

const mocks = vi.hoisted(() => ({
  companies: vi.fn(),
  deleteCompany: vi.fn(),
  replace: vi.fn(),
  push: vi.fn(),
  params: '',
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push, replace: mocks.replace }),
  useSearchParams: () => new URLSearchParams(mocks.params),
}))
vi.mock('@/lib/api/companies', () => ({
  getCompaniesWithListProjections: mocks.companies,
  deleteCompany: mocks.deleteCompany,
  companyWebsiteHref: (website: string) => website,
}))
vi.mock('./AddCompanyDialog', () => ({ AddCompanyDialog: () => null }))

function renderPage() {
  return render(
    <NextIntlClientProvider locale="en" messages={{ crm: messages }}>
      <CompaniesPage />
    </NextIntlClientProvider>
  )
}

function projectedCompany(overrides: Record<string, unknown> = {}) {
  return {
    id: 'company-1',
    tenant_id: 'owner-tenant',
    name: 'Northwind Studio',
    industry: 'Design',
    website: 'https://northwind.example',
    size: '11-50',
    created_at: '2026-10-01T20:00:00Z',
    updated_at: '2026-10-05T20:00:00Z',
    contact_count: 4,
    contact_preview: [
      {
        id: 'contact-1',
        first_name: 'Mara',
        last_name: 'Novak',
      },
      {
        id: 'contact-2',
        first_name: 'Tomas',
        last_name: 'Winter',
      },
    ],
    project_count: 3,
    project_preview: [
      {
        id: 'project-1',
        name: 'Studio relaunch',
        status: 'active',
      },
      {
        id: 'project-2',
        name: 'Office move',
        status: 'planned',
      },
    ],
    open_task_count: 1,
    open_task_preview: [
      {
        id: 'task-1',
        title: 'Approve proposal',
        status: 'review',
      },
    ],
    ...overrides,
  }
}

describe('CompaniesPage v4 list', () => {
  beforeEach(() => {
    mocks.params = ''
    mocks.replace.mockReset()
    mocks.push.mockReset()
    mocks.companies.mockReset()
    mocks.deleteCompany.mockReset()
  })

  it('renders exact projected contacts and projects while labelling missing mailbox fields', async () => {
    mocks.companies.mockResolvedValue([projectedCompany()])
    renderPage()

    expect(await screen.findByText('Northwind Studio')).toBeInTheDocument()
    fireEvent.click(screen.getByLabelText('Show relationship data'))

    expect(screen.getAllByText('3 projects')).toHaveLength(2)
    expect(screen.getByText(/Active, Planned/)).toBeInTheDocument()
    expect(screen.queryByText('+1')).not.toBeInTheDocument()
    expect(screen.getAllByText('4 contacts')).toHaveLength(2)
    expect(screen.getByText('· Mara Novak')).toBeInTheDocument()
    expect(screen.queryByText('+2')).not.toBeInTheDocument()
    expect(screen.getByLabelText('Relationship type unavailable')).toBeInTheDocument()
    expect(screen.getByLabelText('Mailbox data unavailable')).toBeInTheDocument()
    expect(screen.getByText(/Project and contact data is live/)).toBeInTheDocument()
  })

  it('keeps unavailable smart views visible without fabricated counts and enables exact open work', async () => {
    mocks.companies.mockResolvedValue([projectedCompany()])
    renderPage()

    expect(await screen.findByText('Northwind Studio')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Favourites' })).toBeDisabled()
    const openWork = screen.getByRole('button', { name: 'Open work 1' })
    expect(openWork).toBeEnabled()
    fireEvent.click(openWork)
    expect(mocks.replace).toHaveBeenCalledWith('/companies?view=open-work&page=1', {
      scroll: false,
    })
  })

  it('treats an omitted task projection as unknown rather than as zero open work', async () => {
    mocks.companies.mockResolvedValue([projectedCompany({ open_task_count: undefined })])
    renderPage()

    expect(await screen.findByText('Northwind Studio')).toBeInTheDocument()
    const openWork = screen.getByRole('button', { name: 'Open work —' })
    expect(openWork).toHaveAttribute(
      'title',
      'Open work is unavailable for companies whose task projection was not returned.'
    )
  })

  it('shows an authenticated read failure as an error, never as an empty collection', async () => {
    mocks.companies.mockRejectedValue(new Error('Could not resolve your authenticated workspace.'))
    renderPage()

    expect(await screen.findByRole('alert')).toHaveTextContent('authenticated workspace')
    expect(mocks.companies).toHaveBeenCalledTimes(1)
    expect(screen.queryByText('No companies yet.')).not.toBeInTheDocument()
  })

  it('keeps the complete result reachable through pagination and URL state', async () => {
    mocks.companies.mockResolvedValue(
      Array.from({ length: 30 }, (_, index) =>
        projectedCompany({
          id: `company-${index}`,
          name: `Company ${String(index + 1).padStart(2, '0')}`,
          contact_count: 0,
          contact_preview: [],
          project_count: 0,
          project_preview: [],
          open_task_count: 0,
          open_task_preview: [],
        })
      )
    )
    renderPage()

    expect(await screen.findByText('Company 01')).toBeInTheDocument()
    expect(screen.queryByText('Company 26')).not.toBeInTheDocument()
    fireEvent.click(screen.getByText('Next'))
    expect(screen.getByText('Company 26')).toBeInTheDocument()
    expect(mocks.replace).toHaveBeenCalledWith('/companies?page=2', { scroll: false })
  })

  it('offers selection but marks unsupported bulk writes unavailable', async () => {
    mocks.companies.mockResolvedValue([projectedCompany()])
    renderPage()

    await screen.findByText('Northwind Studio')
    fireEvent.click(screen.getByLabelText('Select Northwind Studio'))
    expect(screen.getByText('1 selected')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /Export/ })).toBeDisabled()
    fireEvent.click(screen.getByText('Clear selection'))
    await waitFor(() => expect(screen.queryByText('1 selected')).not.toBeInTheDocument())
  })

  it('keeps row edit and delete actions keyboard accessible', async () => {
    mocks.companies.mockResolvedValue([projectedCompany()])
    renderPage()

    await screen.findByText('Northwind Studio')
    const menuButton = screen.getByLabelText('Actions for Northwind Studio')
    fireEvent.pointerDown(menuButton, { button: 0, ctrlKey: false, pointerType: 'touch' })
    fireEvent.keyDown(menuButton, { key: 'Enter' })
    expect(await screen.findByText('Edit Northwind Studio')).toBeInTheDocument()
    fireEvent.click(screen.getByText('Delete Northwind Studio'))
    expect(await screen.findByRole('dialog')).toHaveTextContent('Delete Northwind Studio?')
  })
})
