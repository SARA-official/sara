import { render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { NextIntlClientProvider } from 'next-intl'
import messages from '../../../messages/en/crm.json'
import { MobileBar } from '@/design-system'
import { CompaniesPage } from './CompaniesPage'

const mocks = vi.hoisted(() => ({ params: '', loading: false, total: 25 }))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  useSearchParams: () => new URLSearchParams(mocks.params),
}))
vi.mock('@/lib/supabase/auth-context', () => ({
  useAuth: () => ({ user: { id: 'user-1' }, session: {}, loading: false }),
}))
vi.mock('@/lib/api/companies', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/companies')>()),
  getCompanyTrashPage: vi.fn(async () => ({ items: [], page_info: { total: 27, total_pages: 1 } })),
}))
vi.mock('@/features/tasks/data/use-task-assignee-options', () => ({
  useTaskAssigneeOptions: () => ({ data: [], isLoading: false, isError: false }),
}))
vi.mock('@/lib/queries/companies', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/queries/companies')>()),
  useCompaniesListIdentity: () => ({ userId: 'user-1', tenantId: 'tenant-1' }),
  useCompanyListLabels: () => ({ read: { error: null }, options: [] }),
  useCompaniesListMail: () => ({ data: undefined, denied: false }),
  useCompaniesList: () => ({
    read: {
      isLoading: mocks.loading,
      error: null,
      hasNextPage: true,
      isFetching: false,
      isFetchNextPageError: false,
      fetchNextPage: vi.fn(),
      refetch: vi.fn(),
    },
    facetsRead: { error: null },
    facets: undefined,
    denied: false,
    scopeChanged: false,
    pages: mocks.loading
      ? undefined
      : [{ items: [{ id: 'c1', name: 'Northwind Studio' }], page_info: { total: mocks.total } }],
  }),
}))
vi.mock('./CompaniesTable', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./CompaniesTable')>()),
  CompaniesTable: () => <div />,
}))
vi.mock('./AddCompanyDialog', () => ({ AddCompanyDialog: () => null }))

function renderPage() {
  return render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <NextIntlClientProvider locale="en" messages={{ crm: messages }}>
        <MobileBar copy={{ barLabel: 'bar' }} title="Companies" />
        <CompaniesPage />
      </NextIntlClientProvider>
    </QueryClientProvider>
  )
}

// The heading of the phone bar, read as its text: it must hold the title, the spoken comma and the number.
const barHeading = () => document.querySelector('[data-sara-bar-count]')?.closest('h1')?.textContent

describe('CompaniesPage count', () => {
  beforeEach(() => {
    mocks.params = ''
    mocks.loading = false
    mocks.total = 25
  })

  it('has no strip at the bottom and says the total behind the phone bar title', async () => {
    const { container } = renderPage()
    await waitFor(() => expect(barHeading()).toBe('Companies, 25'))
    expect(container.querySelector('footer')).toBeNull()
  })

  it('shows nothing behind the phone title while the total is unknown', () => {
    mocks.loading = true
    renderPage()
    expect(screen.getByRole('heading', { name: 'Companies' })).toBeInTheDocument()
    expect(document.querySelector('[data-sara-bar-count]')).toBeEmptyDOMElement()
  })

  it('leaves the number to the line under the bar in the trash', async () => {
    mocks.params = 'view=trash'
    renderPage()
    // The line under the bar and the desktop title say it.
    expect((await screen.findAllByText('27')).length).toBeGreaterThan(0)
    expect(screen.getByRole('heading', { name: 'Companies' })).toBeInTheDocument()
    expect(document.querySelector('[data-sara-bar-count]')).toBeEmptyDOMElement()
  })

  it('says the true total of the filtered list, not the rows that are loaded', async () => {
    mocks.params = 'search=north'
    mocks.total = 3
    renderPage()
    await waitFor(() => expect(barHeading()).toBe('Companies, 3'))
  })
})
