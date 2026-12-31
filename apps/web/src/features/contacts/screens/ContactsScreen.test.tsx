import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { MobileBar } from '@/design-system'
import { ContactsScreen } from './ContactsScreen'

const mocks = vi.hoisted(() => ({
  replace: vi.fn(),
  push: vi.fn(),
  count: { relation: 'exact', value: 1 } as { relation: string; value: number | null },
  trash: undefined as unknown,
  createSelection: vi.fn(),
  createBulkJob: vi.fn(),
  advanceBulkJob: vi.fn(),
  getBulkJob: vi.fn(),
  exportRequest: vi.fn(),
  updatePreferences: vi.fn(),
  invalidate: vi.fn(),
  runBulk: vi.fn(),
  download: vi.fn(),
  outcomes: vi.fn(),
  reorder: vi.fn(),
  invalidateDetail: vi.fn(),
  capabilities: {
    operations: {
      label_add: { available: true, reason_code: null },
      label_remove: { available: true, reason_code: null },
      favourite_set: { available: true, reason_code: null },
      trash: { available: false, reason_code: 'schema_pending' },
      restore: { available: false, reason_code: 'schema_pending' },
    },
    schema: 'pending',
  } as Record<string, unknown>,
  preferences: {
    quiet_after_days: 90,
    view_mode: 'list',
    column_set: ['name'],
    sort_key: null,
    group_key: null,
    page_size: null,
    rail_state: null,
    record_version: 1,
    choices: 'schema_pending',
  } as Record<string, unknown>,
  search: '',
}))

vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: mocks.replace, push: mocks.push }),
}))
vi.mock('next-intl', () => ({
  useTranslations: () =>
    Object.assign(
      (key: string, values?: Record<string, unknown>) =>
        values ? `${key}:${JSON.stringify(values)}` : key,
      { has: () => true }
    ),
}))
vi.mock('@/lib/supabase/auth-context', () => ({ useAuth: () => ({ user: { id: 'user-1' } }) }))
vi.mock('@/lib/active-workspace', () => ({ getActiveWorkspaceId: () => 'tenant-1' }))
vi.mock('@/lib/api/contacts', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/contacts')>('@/lib/api/contacts')
  return {
    ...actual,
    createContactsV2Selection: mocks.createSelection,
    createContactsV2BulkJob: mocks.createBulkJob,
    advanceContactsV2BulkJob: mocks.advanceBulkJob,
    getContactsV2BulkJob: mocks.getBulkJob,
    requestContactsV2Export: mocks.exportRequest,
    updateContactsV2Preferences: mocks.updatePreferences,
    getContactsV2BulkOutcomes: mocks.outcomes,
    reorderContactsV2Labels: mocks.reorder,
    getContactsUnmatched: vi
      .fn()
      .mockResolvedValue({ items: [], total: 2, page: 1, page_size: 25 }),
    getContactsDuplicateGroups: vi
      .fn()
      .mockResolvedValue({ items: [], total: 1, page: 1, page_size: 25 }),
  }
})
vi.mock('@/lib/queries/contacts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/queries/contacts')>()),
  ContactsScopeChangedError: class ContactsScopeChangedError extends Error {},
  contactsRetry: () => false,
  contactsRetryDelay: () => 0,
  useContactsV2List: () => {
    const data = {
      availability: { state: 'ready' },
      coverage: { quality: 'complete' },
      freshness: { state: 'current' },
      scope: { principal_id: 'user-1', tenant_id: 'tenant-1', account_ids: [] },
      data: {
        count: mocks.count,
        items: [
          {
            id: 'c1',
            display_name: 'Ada Lovelace',
            initials: 'AL',
            primary_channel: null,
            company_name: null,
            waiting: { value: null, quality: 'unknown' },
          },
        ],
        adjustments: [],
        page_info: { mode: 'page', page: 1, has_more: false, next_cursor: null },
      },
      groups: [],
      facets: { rail: [] },
    }
    return {
      read: { data, error: null, refetch: vi.fn() },
      data,
      mailError: null,
      retry: vi.fn(),
      denied: false,
      scopeChanged: false,
    }
  },
  useContactsV2Labels: () => ({
    data: [{ id: 'l1', name: 'VIP', color_key: 'blue', archived_at: null, version: 1 }],
    error: null,
    isPending: false,
    refetch: vi.fn(),
  }),
  useContactsV2Preferences: () => ({
    data: mocks.preferences,
    error: null,
    isPending: false,
    refetch: vi.fn(),
  }),
  useContactsV2BulkCapabilities: () => ({ data: mocks.capabilities }),
  invalidateContactsV2: mocks.invalidateDetail,
  useContactsV2FacetSearch: () => ({ probe: { data: undefined }, read: { data: undefined } }),
  useContactsV2Trash: () => ({
    probe: { data: undefined, refetch: vi.fn() },
    read: { data: mocks.trash },
  }),
  restoreContactsV2TrashItem: vi.fn(),
  invalidateContactsV2Personal: mocks.invalidate,
}))
vi.mock('@/design-system', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/design-system')>()),
  Button: ({
    children,
    'aria-label': label,
    onClick,
    disabled,
  }: React.ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button aria-label={label} onClick={onClick} disabled={disabled}>
      {children}
    </button>
  ),
  SortMenu: () => null,
  Sheet: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SheetContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SheetTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  WorkspaceLayout: ({
    children,
    header,
    bottomBar,
  }: {
    children: React.ReactNode
    header: React.ReactNode
    bottomBar?: React.ReactNode
  }) => (
    <div>
      {header}
      {children}
      {bottomBar ? <footer>{bottomBar}</footer> : null}
    </div>
  ),
  Input: (props: React.InputHTMLAttributes<HTMLInputElement>) => <input {...props} />,
  Checkbox: (props: React.InputHTMLAttributes<HTMLInputElement>) => (
    <input type="checkbox" {...props} />
  ),
  Progress: () => <div role="progressbar" />,
  SaraIcon: () => null,
  Popover: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  Field: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}))
vi.mock('../list/ContactsFilters', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../list/ContactsFilters')>()),
  ContactsFilters: () => <div />,
}))
vi.mock('../list/ContactsRail', () => ({
  ContactsRail: () => <div />,
  unknownReasonKey: () => 'unknownMail',
  isMailView: () => false,
}))
vi.mock('../list/ContactPeek', () => ({ ContactPeek: () => <div /> }))
vi.mock('../list/ContactsTable', () => ({
  ContactsTable: ({ onSelect }: { onSelect?: (id: string, selected: boolean) => void }) => (
    <button onClick={() => onSelect?.('c1', true)}>select c1</button>
  ),
}))
vi.mock('../editors/CreateContactForm', () => ({ CreateContactForm: () => <div>create form</div> }))
vi.mock('../trash/TrashList', () => ({ TrashList: () => <div>trash</div> }))
vi.mock('../list/ContactsSelection', () => ({
  ContactsSelection: ({ total }: { total: number | null }) => <p>selection-total:{total}</p>,
  selectionIntent: (_scope: string, _pageIds: string[], selectedIds: string[]) => ({
    ids: selectedIds,
  }),
}))
vi.mock('../list/ContactsBulkActions', async () => {
  const actual = await vi.importActual<typeof import('../list/ContactsBulkActions')>(
    '../list/ContactsBulkActions'
  )
  return {
    ...actual,
    ContactsBulkActions: ({
      onApply,
      disabled,
    }: {
      onApply: () => Promise<void>
      disabled?: boolean
    }) => (
      <button disabled={disabled} onClick={() => void onApply()}>
        run bulk
      </button>
    ),
    ContactsBulkReport: ({ report }: { report: { counts: Record<string, number> | null } }) => (
      <p>bulk-report:{JSON.stringify(report.counts)}</p>
    ),
  }
})
vi.mock('../list/ContactsPreferences', () => ({
  ContactsPreferences: ({
    save,
    choices,
  }: {
    save: (value: unknown) => Promise<void>
    choices: string
  }) => (
    <button
      onClick={() =>
        void save({ quietAfterDays: 45, sort: null, group: null, pageSize: null, rail: null })
      }
    >
      save preferences {choices}
    </button>
  ),
}))
vi.mock('../list/ContactsExport', () => ({
  ContactsExport: ({
    download,
  }: {
    download: (input: { format: 'csv'; scope: 'page'; ids: string[] }) => Promise<string>
  }) => (
    <button onClick={() => void download({ format: 'csv', scope: 'page', ids: ['c1'] })}>
      export
    </button>
  ),
}))
vi.mock('../labels', () => ({
  LabelPicker: () => <div>label picker</div>,
  LabelCatalogue: () => <div>label catalogue</div>,
}))
vi.mock('../shared/FeatureSlot', () => ({ FeatureSlot: () => null }))

describe('ContactsScreen W04-A2 integration', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => '/exports/contacts.csv'),
    })
    mocks.createSelection.mockResolvedValue({ token: 'selection-1' })
    mocks.createBulkJob.mockResolvedValue({ id: 'job-1', status: 'pending', outcomes: [] })
    mocks.advanceBulkJob.mockResolvedValue({
      id: 'job-1',
      status: 'complete',
      operation: 'favourite_set',
      target_count: 1,
      completed_count: 1,
      outcome_counts: { applied: 0, unchanged: 0, forbidden: 1, missing: 0, failed: 0 },
      outcomes: [{ contact_id: 'c1', outcome: 'forbidden', reason_code: 'write_not_permitted' }],
      outcomes_has_more: false,
    })
    mocks.search = ''
    mocks.count = { relation: 'exact', value: 1 }
    mocks.trash = undefined
    mocks.preferences = {
      ...mocks.preferences,
      sort_key: null,
      group_key: null,
      page_size: null,
      rail_state: null,
      choices: 'schema_pending',
    }
    mocks.exportRequest.mockResolvedValue(new Blob(['csv']))
    mocks.updatePreferences.mockResolvedValue({})
    mocks.download.mockResolvedValue('/unused')
  })

  it('mounts server totals, bulk selection jobs, preferences, labels, and export', async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <ContactsScreen search={mocks.search} />
      </QueryClientProvider>
    )

    // The total stands in the header; a list loaded to its end repeats no count below (decided 29.12.2026).
    expect(screen.queryByText(/balance:/)).not.toBeInTheDocument()
    expect(await screen.findByText('label catalogue')).toBeInTheDocument()

    // Bulk actions appear with a selection and run through a server-side selection token.
    fireEvent.click(screen.getByRole('button', { name: 'select c1' }))
    fireEvent.click(await screen.findByRole('button', { name: 'run bulk' }))
    await waitFor(() =>
      expect(mocks.createSelection).toHaveBeenCalledWith(
        expect.objectContaining({ mode: 'current_page', contact_ids: ['c1'] })
      )
    )
    await waitFor(() => expect(mocks.createBulkJob).toHaveBeenCalled())

    // A forbidden outcome is reported as such, never as a success.
    expect(await screen.findByText(/bulk-report:.*"forbidden":1/)).toBeInTheDocument()

    fireEvent.click(await screen.findByRole('button', { name: 'save preferences schema_pending' }))
    await waitFor(() =>
      expect(mocks.updatePreferences).toHaveBeenCalledWith(
        expect.objectContaining({ quiet_after_days: 45, sort_key: null, page_size: null })
      )
    )
    fireEvent.click((await screen.findAllByRole('button', { name: 'export' }))[0])
    await waitFor(() => expect(mocks.createSelection).toHaveBeenCalledTimes(2))
  })

  // The heading of the phone bar, read as its text: it must hold the title, the spoken comma and the number.
  const barHeading = () => document.querySelector('[data-sara-bar-count]')?.closest('h1')?.textContent
  const headScreen = () => (
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MobileBar copy={{ barLabel: 'bar' }} title="Contacts" />
      <ContactsScreen search={mocks.search} />
    </QueryClientProvider>
  )

  it('has no strip at the bottom and says the total behind the phone bar title', async () => {
    mocks.count = { relation: 'exact', value: 112 }
    const { container } = render(headScreen())
    await waitFor(() => expect(barHeading()).toBe('Contacts, 112'))
    expect(container.querySelector('footer')).toBeNull()
  })

  it('shows nothing behind the phone title while the total is unknown', async () => {
    mocks.count = { relation: 'unknown', value: null }
    render(headScreen())
    expect(await screen.findByRole('heading', { name: 'Contacts' })).toBeInTheDocument()
    expect(document.querySelector('[data-sara-bar-count]')).toBeEmptyDOMElement()
  })

  it('leaves the number to the line under the bar in the trash', async () => {
    mocks.search = 'view=trash'
    mocks.trash = { data: { count: { relation: 'exact', value: 27 }, items: [] } }
    render(headScreen())
    // The line under the bar and the desktop title say it.
    expect((await screen.findAllByText('27')).length).toBeGreaterThan(0)
    expect(screen.getByRole('heading', { name: 'Contacts' })).toBeInTheDocument()
    expect(document.querySelector('[data-sara-bar-count]')).toBeEmptyDOMElement()
  })

  it('says the true total of the filtered list, not the rows that are loaded', async () => {
    mocks.search = 'q=ada'
    mocks.count = { relation: 'exact', value: 3 }
    render(headScreen())
    await waitFor(() => expect(barHeading()).toBe('Contacts, 3'))
  })

  it('applies stored list defaults once, to a bare visit only', async () => {
    mocks.preferences = {
      ...mocks.preferences,
      sort_key: 'volume',
      page_size: 50,
      choices: 'ready',
    }
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <ContactsScreen search={mocks.search} />
      </QueryClientProvider>
    )
    await waitFor(() =>
      expect(mocks.replace).toHaveBeenCalledWith('/contacts?sort=volume&order=desc&pageSize=50', {
        scroll: false,
      })
    )
  })

  it('keeps an explicit address over stored defaults', async () => {
    mocks.preferences = { ...mocks.preferences, sort_key: 'volume', choices: 'ready' }
    mocks.search = 'sort=company'
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <ContactsScreen search={mocks.search} />
      </QueryClientProvider>
    )
    await screen.findByText('label catalogue')
    expect(mocks.replace).not.toHaveBeenCalled()
  })

  it('clears a group filter with the other filters from the filter menu', async () => {
    const id = '00000000-0000-4000-8000-00000000c001'
    mocks.search = `company=${id}&initiative=${id}&hat=${id}&label=${id}&contactGroup=${id}&tag=vip&formality=du&activity=all`
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <ContactsScreen search={mocks.search} />
      </QueryClientProvider>
    )
    expect(mocks.replace).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: /^filter\s*8$/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'filters.clear' }))
    expect(mocks.replace).toHaveBeenCalledTimes(1)
    expect(mocks.replace).toHaveBeenCalledWith('/contacts', { scroll: false })
  })

  it('says precisely which filters of a link the list cannot apply, and offers to drop them', async () => {
    mocks.search = 'direction=inbound&dateFrom=2026-01-01'
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <ContactsScreen search={mocks.search} />
      </QueryClientProvider>
    )
    expect(
      screen.getByText(
        /unsupportedFilters:\{"filters":"unsupportedFilter.direction, unsupportedFilter.date"\}/
      )
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'unsupportedFiltersRemove' }))
    expect(mocks.replace).toHaveBeenCalledWith('/contacts', { scroll: false })
  })
})
