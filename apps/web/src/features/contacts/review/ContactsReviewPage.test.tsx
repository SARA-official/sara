import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import type { ReactNode } from 'react'
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { catalogue } from '@/features/contacts/__tests__/catalogue'
import {
  ContactsV2HttpError,
  confirmContactsImport,
  decideContactsDuplicate,
  startContactsImport,
  updateContactsImportMapping,
} from '@/lib/api/contacts'
import {
  acceptContactsHatCandidates,
  confirmContactsMergeReview,
  decideContactsUnmatchedReview,
  previewContactsMergeReview,
  rejectContactsHatCandidates,
  renameContactsHatCandidate,
  type ContactsMergePreviewRead,
} from '@/lib/api/contacts-review'
import { invalidateContactsReview } from '@/lib/queries/contacts'
import {
  useContactSearchLoader,
  useContactSummaries,
  useDuplicateReview,
  useHatCandidateReview,
  useImportJob,
  useUnmatchedReview,
} from './review-queries'
import { ContactsReviewPage } from './ContactsReviewPage'
import type { RowOutcome } from './ImportReview'

// The canonical slider and search list measure themselves; jsdom has no ResizeObserver.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
beforeAll(() => vi.stubGlobal('ResizeObserver', ResizeObserverStub))

const enCrm = catalogue('crm')

const navigation = vi.hoisted(() => ({ search: '', replace: vi.fn() }))
vi.mock('next/navigation', () => ({
  useRouter: () => ({ replace: navigation.replace, push: vi.fn() }),
  useSearchParams: () => new URLSearchParams(navigation.search),
}))
vi.mock('@/lib/api/contacts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/contacts')>()),
  decideContactsDuplicate: vi.fn(async () => ({})),
  startContactsImport: vi.fn(async () => ({ job_id: 'job-1', mapping: { email: 'email' } })),
  updateContactsImportMapping: vi.fn(async (_id: string, mapping: Record<string, string>) => ({
    mapping,
  })),
  previewContactsImport: vi.fn(async () => ({})),
  confirmContactsImport: vi.fn(async () => ({})),
}))
vi.mock('@/lib/api/contacts-review', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/contacts-review')>()),
  decideContactsUnmatchedReview: vi.fn(async () => ({ candidate: {}, contact_id: left })),
  acceptContactsHatCandidates: vi.fn(),
  rejectContactsHatCandidates: vi.fn(async () => ({ count: 1 })),
  renameContactsHatCandidate: vi.fn(async () => ({})),
  previewContactsMergeReview: vi.fn(),
  confirmContactsMergeReview: vi.fn(async () => ({
    merged_into_contact_id: left,
    status: 'complete',
  })),
}))
vi.mock('@/lib/api/contact-email-import', () => ({
  generateContactEmailImportCandidates: vi.fn(),
}))
vi.mock('@/lib/queries/contacts', () => ({
  invalidateContactsReview: vi.fn(async () => undefined),
}))
vi.mock('./review-queries', () => ({
  UNMATCHED_PAGE_SIZE: 50,
  DUPLICATES_PAGE_SIZE: 25,
  importJobKey: (id: string) => ['contacts-review', 'import-job', id],
  useReviewCounts: () => ({
    unmatched: 1,
    duplicates: 1,
    duplicatesOpen: { relation: 'exact', open: 1, total: 1 },
    hatCandidates: 22,
    hatCandidatesFailed: false,
  }),
  HAT_CANDIDATE_PAGE_SIZE: 25,
  useHatCandidateReview: vi.fn(),
  useUnmatchedReview: vi.fn(),
  useDuplicateReview: vi.fn(),
  useEmailImportSummary: () => ({ data: undefined, isError: false }),
  useContactSummaries: vi.fn(),
  useContactSearchLoader: vi.fn(),
  useImportJob: vi.fn(),
  invalidateReviewNames: vi.fn(async () => undefined),
}))

/** Opens a canonical select and returns its options. */
async function openSelect(name: string) {
  fireEvent.keyDown(screen.getByRole('combobox', { name }), { key: 'ArrowDown' })
  return screen.findAllByRole('option')
}
async function pickOption(name: string, option: string) {
  const options = await openSelect(name)
  fireEvent.click(options.find((item) => item.textContent === option)!)
}

const left = '00000000-0000-4000-8000-000000000101'
const right = '00000000-0000-4000-8000-000000000102'
const other = '00000000-0000-4000-8000-000000000103'

function query<T>(data: T) {
  return {
    isPending: false,
    isError: false,
    isFetching: false,
    error: null,
    data,
    refetch: vi.fn(),
  } as never
}

function renderPage(node: ReactNode = <ContactsReviewPage />) {
  const client = new QueryClient()
  return {
    client,
    ...render(
      <QueryClientProvider client={client}>
        <NextIntlClientProvider locale="en" messages={{ crm: enCrm }}>
          {node}
        </NextIntlClientProvider>
      </QueryClientProvider>
    ),
  }
}

const group = {
  id: `${left}:${right}`,
  contact_ids: [left, right] as [string, string],
  input_fingerprint: 'a'.repeat(64),
  decision_version: null,
  review_reason: null,
  confidence: 'medium' as const,
  status: 'pending' as const,
  conflicts: ['name_mismatch'],
  evidence: [{ kind: 'verified_channel', label: 'Channel', detail: 'ref', source_ref: 'ref' }],
  versions: { [left]: 2, [right]: 3 },
}

function contact(id: string, first: string, last: string) {
  return {
    id,
    first_name: first,
    last_name: last,
    title_before: null,
    title_after: null,
    nickname: null,
    linkedin_url: null,
    preferred_language: null,
    formality: null,
    gender: null,
    notes: null,
    contacts: null,
    record_version: 2,
  }
}

const mergePreview: ContactsMergePreviewRead = {
  preview_token: 'signed.token',
  expires_at: new Date(Date.now() + 600_000).toISOString(),
  target_contact: contact(left, 'Ada', 'Lovelace'),
  source_contacts: [contact(right, 'Ada', 'King')],
  versions: { [left]: 2, [right]: 3 },
  field_conflicts: [
    {
      field: 'last_name',
      values: [
        { contact_id: left, value: 'Lovelace' },
        { contact_id: right, value: 'King' },
      ],
    },
    {
      field: 'contacts.phone',
      values: [
        { contact_id: left, value: '+44 1' },
        { contact_id: right, value: '+44 2' },
      ],
    },
  ],
  channels: [],
  sources: [],
  labels: [],
  favourites: [],
  relationships: [],
  confirmed_values: [],
  reference_impact: [],
  derived_impact: { knowledge_refresh: [left, right], list_and_facet_invalidation: true },
  digest: 'digest',
}

beforeEach(() => {
  vi.clearAllMocks()
  navigation.search = ''
  vi.mocked(useContactSummaries).mockImplementation(
    (ids: readonly string[]) =>
      new Map(
        ids.map((id) => [
          id,
          {
            id,
            name: id === left ? 'Ada Lovelace' : id === right ? 'Ada King' : 'Grace Hopper',
            email: null,
            settled: true,
            unavailable: false,
          },
        ])
      )
  )
  vi.mocked(useContactSearchLoader).mockReturnValue(
    vi.fn(async () => ({
      items: [{ id: other, name: 'Grace Hopper', email: 'grace@example.test', company: null }],
      count: { value: 1, relation: 'exact' as const },
      hasMore: false,
    }))
  )
  vi.mocked(useUnmatchedReview).mockReturnValue(query({ items: [], total: 0 }))
  vi.mocked(useDuplicateReview).mockReturnValue(query({ items: [group], total: 1 }))
  vi.mocked(useImportJob).mockReturnValue(query(undefined))
  vi.mocked(useHatCandidateReview).mockReturnValue(
    query({ items: [], total: 0, page: 1, page_size: 25, status_counts: {}, hats: [] })
  )
})

beforeAll(() => {
  // jsdom has no layout; the canonical select and combobox scroll their active option.
  HTMLElement.prototype.scrollIntoView = vi.fn()
})

describe('tab deep links', () => {
  it('opens the tab named in ?tab= and keeps the tab in the URL when switching', () => {
    navigation.search = 'tab=merge'
    renderPage()
    expect(screen.getByRole('tab', { name: /Merge & fix/ })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    fireEvent.click(screen.getByRole('tab', { name: /Other addresses/ }))
    expect(navigation.replace).toHaveBeenCalledWith('/contacts/review?tab=unmatched', {
      scroll: false,
    })
  })
})

describe('duplicate review decisions', () => {
  it('shows names instead of ids, and dismisses with the exact fingerprint and version', async () => {
    navigation.search = 'tab=merge'
    const { client, rerender } = renderPage()
    expect(screen.getAllByText('Ada Lovelace').length).toBeGreaterThan(0)
    expect(screen.queryByText(new RegExp(left))).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Not a duplicate…' }))
    fireEvent.change(screen.getByLabelText('Why is this not a duplicate?'), {
      target: { value: 'Shared family mailbox' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Not a duplicate' }))
    await waitFor(() =>
      expect(decideContactsDuplicate).toHaveBeenCalledWith({
        contact_ids: [left, right],
        input_fingerprint: group.input_fingerprint,
        expected_version: null,
        action: 'dismiss',
        reason: 'Shared family mailbox',
      })
    )
    expect(invalidateContactsReview).toHaveBeenCalledWith(client)
    vi.mocked(useDuplicateReview).mockReturnValue(
      query({
        items: [{ ...group, status: 'dismissed', decision_version: 1, review_reason: 'Shared' }],
        total: 1,
      })
    )
    rerender(
      <QueryClientProvider client={client}>
        <NextIntlClientProvider locale="en" messages={{ crm: enCrm }}>
          <ContactsReviewPage />
        </NextIntlClientProvider>
      </QueryClientProvider>
    )
    fireEvent.click(screen.getByRole('button', { name: 'Review again' }))
    await waitFor(() =>
      expect(decideContactsDuplicate).toHaveBeenLastCalledWith({
        contact_ids: [left, right],
        input_fingerprint: group.input_fingerprint,
        expected_version: 1,
        action: 'reopen',
      })
    )
  })
})

describe('merge', () => {
  it('sends one surviving contact per conflicting field, in the shape Core validates', async () => {
    navigation.search = 'tab=merge'
    vi.mocked(previewContactsMergeReview).mockResolvedValue(mergePreview)
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Merge…' }))
    fireEvent.click(screen.getByRole('radio', { name: /Ada Lovelace/ }))
    await waitFor(() =>
      expect(previewContactsMergeReview).toHaveBeenCalledWith({
        target_contact_id: left,
        source_contact_ids: [right],
        expected_versions: group.versions,
      })
    )
    // The kept contact's values start selected; the user switches the phone to the other one.
    const phone = await screen.findByRole('group', { name: 'Phone' })
    fireEvent.click(within(phone).getByRole('radio', { name: /\+44 2/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Merge…' }))
    fireEvent.click(await screen.findByRole('button', { name: 'Merge' }))
    await waitFor(() =>
      expect(confirmContactsMergeReview).toHaveBeenCalledWith({
        preview: mergePreview,
        field_decisions: { last_name: left, 'contacts.phone': right },
        request_id: expect.any(String),
      })
    )
  })

  it('blocks confirm while a conflict has no chosen value', async () => {
    navigation.search = 'tab=merge'
    vi.mocked(previewContactsMergeReview).mockResolvedValue({
      ...mergePreview,
      field_conflicts: [
        {
          field: 'notes',
          values: [{ contact_id: right, value: 'Only on the other contact' }],
        },
        ...mergePreview.field_conflicts,
      ],
    })
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Merge…' }))
    fireEvent.click(screen.getByRole('radio', { name: /Ada Lovelace/ }))
    expect(await screen.findByText('One field still to decide')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Merge…' })).toBeDisabled()
  })
})

describe('unmatched addresses', () => {
  const item = {
    record_kind: 'unmatched_address',
    address_ref: `candidate:${left}`,
    address: 'ada@example.test',
    display_name: 'Lovelace, Ada',
    display_name_from_source: 'Lovelace, Ada',
    disposition: 'pending',
    status: 'pending',
    classification: null,
    contact_id: null,
    version: 0,
    matching_suggestions: [],
    source_refs: [],
    available_actions: ['create', 'link', 'classify', 'ignore'],
  }

  it('states the evidence Core counted, not a total it adds up itself', async () => {
    // The rows carry one number each; Core's totals are the ones that count, and they are what
    // the page must show (C070). Deliberately different from the row sums, so a page that adds
    // them up itself fails here.
    vi.mocked(useUnmatchedReview).mockReturnValue(
      query({
        items: [
          {
            ...item,
            evidence_count: { value: 9, relation: 'exact' },
            evidence_messages: { value: 40, relation: 'exact' },
            source_refs: [
              {
                source_type: 'email_thread',
                account_id: other,
                provider: 'google',
                thread_count: 2,
                message_count: 5,
                sync_states: ['synced'],
              },
            ],
          },
        ],
        total: 1,
      })
    )
    renderPage()
    expect(await screen.findByText(/9 conversations · 40 messages/)).toBeInTheDocument()
  })

  it('prefills the names from the sender and sends them with the create decision', async () => {
    vi.mocked(useUnmatchedReview).mockReturnValue(query({ items: [item], total: 1 }))
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Create contact' }))
    expect(screen.getByLabelText('First name for ada@example.test')).toHaveValue('Ada')
    expect(screen.getByLabelText('Last name for ada@example.test')).toHaveValue('Lovelace')
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    await waitFor(() =>
      expect(decideContactsUnmatchedReview).toHaveBeenCalledWith(
        `candidate:${left}`,
        expect.objectContaining({
          decision: 'create',
          expected_version: 0,
          first_name: 'Ada',
          last_name: 'Lovelace',
        })
      )
    )
  })

  it('links to a contact picked by name, never by a typed id', async () => {
    vi.mocked(useUnmatchedReview).mockReturnValue(query({ items: [item], total: 1 }))
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Link to contact' }))
    fireEvent.change(screen.getByPlaceholderText(enCrm.contactsV2.review2.picker.placeholder), {
      target: { value: 'Grace' },
    })
    fireEvent.click(await screen.findByRole('option', { name: /Grace Hopper/ }))
    fireEvent.click(screen.getByRole('button', { name: 'Link to Grace Hopper' }))
    await waitFor(() =>
      expect(decideContactsUnmatchedReview).toHaveBeenCalledWith(
        `candidate:${left}`,
        expect.objectContaining({ decision: 'link', contact_id: other, expected_version: 0 })
      )
    )
  })
})

describe('Core lifecycle refusals in the review', () => {
  const item = {
    record_kind: 'unmatched_address',
    address_ref: `candidate:${left}`,
    address: 'ada@example.test',
    display_name: 'Lovelace, Ada',
    display_name_from_source: 'Lovelace, Ada',
    disposition: 'pending',
    status: 'pending',
    classification: null,
    contact_id: null,
    version: 0,
    matching_suggestions: [],
    source_refs: [],
    available_actions: ['create', 'link', 'classify', 'ignore'],
  }

  it('asks before recreating a permanently deleted contact, then sends the confirmation', async () => {
    const { ContactsReviewRequestError } = await import('@/lib/api/contacts-review')
    vi.mocked(useUnmatchedReview).mockReturnValue(query({ items: [item], total: 1 }))
    vi.mocked(decideContactsUnmatchedReview)
      .mockRejectedValueOnce(
        new ContactsReviewRequestError(409, 'ADDRESS_SUPPRESSED', 'belonged to a deleted contact')
      )
      .mockResolvedValueOnce({ candidate: {} as never, contact_id: left })
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Create contact' }))
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(
      await screen.findByText(
        'ada@example.test belonged to a contact that was deleted permanently. SARA only creates a new contact for it if you confirm that.'
      )
    ).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Create a new contact anyway' }))
    await waitFor(() =>
      expect(decideContactsUnmatchedReview).toHaveBeenLastCalledWith(
        `candidate:${left}`,
        expect.objectContaining({ decision: 'create', recreate_deleted: true })
      )
    )
  })

  it('points to the trash when the address belongs to a trashed contact', async () => {
    const { ContactsReviewRequestError } = await import('@/lib/api/contacts-review')
    vi.mocked(useUnmatchedReview).mockReturnValue(query({ items: [item], total: 1 }))
    vi.mocked(decideContactsUnmatchedReview).mockRejectedValueOnce(
      new ContactsReviewRequestError(409, 'CONTACT_IN_TRASH', 'in the trash')
    )
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Create contact' }))
    fireEvent.click(screen.getByRole('button', { name: 'Create' }))
    expect(
      await screen.findByText(
        'ada@example.test belongs to a contact that is in the trash. Restore that contact instead of creating a new one.'
      )
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open the trash' })).toHaveAttribute(
      'href',
      '/contacts?view=trash'
    )
    // No recreate is offered for a contact that can still be restored.
    expect(screen.queryByRole('button', { name: 'Create a new contact anyway' })).toBeNull()
  })

  it('says a merge was refused because a contact is in the trash', async () => {
    const { ContactsReviewRequestError } = await import('@/lib/api/contacts-review')
    navigation.search = 'tab=merge'
    vi.mocked(previewContactsMergeReview).mockRejectedValue(
      new ContactsReviewRequestError(409, 'in_trash', null)
    )
    renderPage()
    fireEvent.click(screen.getByRole('button', { name: 'Merge…' }))
    fireEvent.click(screen.getByRole('radio', { name: /Ada Lovelace/ }))
    expect(
      await screen.findByText('One of these contacts is in the trash. Restore it before you merge.')
    ).toBeInTheDocument()
  })

  it('labels a shared address as unverified evidence', () => {
    navigation.search = 'tab=merge'
    vi.mocked(useDuplicateReview).mockReturnValue(
      query({
        items: [
          {
            ...group,
            evidence: [{ kind: 'shared_address', label: 'x', detail: 'ref', source_ref: 'ref' }],
          },
        ],
        total: 1,
      })
    )
    renderPage()
    expect(screen.getByText('Same address, not verified')).toBeInTheDocument()
  })

  it('names why an imported row was skipped and where the contact can be restored', async () => {
    navigation.search = 'tab=import'
    vi.mocked(useImportJob).mockReturnValue(
      query({
        id: 'job-1',
        job_id: 'job-1',
        columns: ['email'],
        mapping: { email: 'email' },
        status: 'complete',
        total: 1,
        completed: 1,
        succeeded: 0,
        failed: 0,
        row_errors: [],
        preview: [
          {
            row: 2,
            original: { email: 'ada@example.test' },
            fields: { email: 'ada@example.test' },
            duplicate_warning:
              'This address belongs to a contact in the trash; restore that contact instead',
            reason_code: 'contact_in_trash',
          },
        ],
        outcomes: [
          {
            row: 2,
            status: 'skipped',
            message: 'This address belongs to a contact in the trash; restore that contact instead',
            reason_code: 'contact_in_trash',
          },
        ],
      })
    )
    renderPage()
    fireEvent.change(screen.getByLabelText('Choose a contacts file'), {
      target: { files: [new File(['email'], 'contacts.csv', { type: 'text/csv' })] },
    })
    expect(
      await screen.findByText(
        'Skipped: this address belongs to a contact in the trash. Restore that contact instead.'
      )
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open the trash' })).toHaveAttribute(
      'href',
      '/contacts?view=trash'
    )
  })
})

describe('file import mapping', () => {
  it('maps a column to one of the fields Core accepts before previewing', async () => {
    navigation.search = 'tab=import'
    vi.mocked(useImportJob).mockReturnValue(
      query({
        id: 'job-1',
        job_id: 'job-1',
        columns: ['email', 'Given Name'],
        mapping: { email: 'email' },
        status: 'pending',
        total: 1,
        completed: 0,
        succeeded: 0,
        failed: 0,
        row_errors: [],
        outcomes: [],
        preview: [],
      })
    )
    renderPage()
    fireEvent.change(screen.getByLabelText('Choose a contacts file'), {
      target: { files: [new File(['email,Given Name'], 'contacts.csv', { type: 'text/csv' })] },
    })
    await waitFor(() => expect(useImportJob).toHaveBeenLastCalledWith('job-1'))
    await pickOption('Target for column Given Name', 'First name')
    fireEvent.click(screen.getByRole('button', { name: 'Show preview' }))
    await waitFor(() =>
      expect(updateContactsImportMapping).toHaveBeenCalledWith('job-1', {
        email: 'email',
        'Given Name': 'first_name',
      })
    )
  })
})

const importJob = {
  id: 'job-1',
  job_id: 'job-1',
  filename: 'people.csv',
  columns: ['E-mail 1', 'E-mail 2', 'Mobile', 'Company', 'Notes', 'Custom'],
  mapping: {
    'E-mail 1': 'email',
    'E-mail 2': 'email',
    Mobile: 'phone',
    Company: 'organization',
    Notes: 'notes',
    Custom: 'future_field',
  },
  status: 'pending' as const,
  total: 1,
  completed: 0,
  succeeded: 0,
  failed: 0,
  skipped: 0,
  importable: 1,
  companies: { plan_new: 0, plan_existing: 1, created: 0, linked: 0 },
  row_errors: [],
  // Typed rather than inferred: an empty literal is `never[]`, and a test that passes a real
  // outcome then fails to compile. The shape belongs to the component that reads it.
  outcomes: [] as RowOutcome[],
  preview: [
    {
      row: 2,
      original: {},
      fields: {
        email: 'ada@work.test',
        email_2: 'ada@home.test',
        phone: '+43 660 1',
        organization: 'Analytical Engines',
        notes: 'Met at the conference',
      },
      duplicate_warning: null,
      company_match: 'existing' as const,
    },
  ],
}

function openImport(job: typeof importJob = importJob) {
  navigation.search = 'tab=import'
  // The upload answers with the mapping Core guessed for this file, as Core's route does.
  vi.mocked(startContactsImport).mockResolvedValueOnce({
    job_id: 'job-1',
    mapping: job.mapping,
  } as never)
  vi.mocked(useImportJob).mockReturnValue(query(job))
  renderPage()
  fireEvent.change(screen.getByLabelText('Choose a contacts file'), {
    target: { files: [new File(['x'], 'people.csv', { type: 'text/csv' })] },
  })
}

describe('C036 import mapping keeps every field', () => {
  it('offers every field Core accepts, and lets two columns feed email', async () => {
    openImport()
    await waitFor(() => expect(useImportJob).toHaveBeenLastCalledWith('job-1'))
    const labels = (await openSelect('Target for column E-mail 1')).map((item) => item.textContent)
    for (const label of [
      'First name',
      'Last name',
      'Title before the name',
      'Title after the name',
      'Nickname',
      'Email',
      'Phone',
      'Company',
      'Department',
      'Role',
      'LinkedIn',
      'Website',
      'Notes',
    ])
      expect(labels).toContain(label)
    // Email is taken by this column and still selectable for the next one.
    fireEvent.keyDown(screen.getByRole('listbox'), { key: 'Escape' })
    const second = await openSelect('Target for column E-mail 2')
    const named = (label: string) => second.find((option) => option.textContent === label)
    expect(named('Email')).not.toHaveAttribute('aria-disabled')
    // A single-value field taken by another column is not offered twice.
    expect(named('Company')).toHaveAttribute('aria-disabled', 'true')
  })

  it('saves the whole mapping, including a field this page does not know', async () => {
    openImport()
    await waitFor(() => expect(useImportJob).toHaveBeenLastCalledWith('job-1'))
    await pickOption('Target for column Mobile', 'LinkedIn')
    fireEvent.click(screen.getByRole('button', { name: 'Show preview' }))
    await waitFor(() =>
      expect(updateContactsImportMapping).toHaveBeenCalledWith('job-1', {
        'E-mail 1': 'email',
        'E-mail 2': 'email',
        Mobile: 'linkedin_url',
        Company: 'organization',
        Notes: 'notes',
        Custom: 'future_field',
      })
    )
  })

  it('shows every mapped value of a row and what happens to its company', async () => {
    openImport()
    await waitFor(() => expect(useImportJob).toHaveBeenLastCalledWith('job-1'))
    expect(screen.getByText('ada@work.test')).toBeInTheDocument()
    expect(screen.getByText('ada@home.test')).toBeInTheDocument()
    expect(screen.getByText('Met at the conference')).toBeInTheDocument()
    expect(screen.getByText('Links the existing company')).toBeInTheDocument()
    expect(screen.getByText(/1 new company|0 new companies/)).toBeInTheDocument()
  })

  it('keeps confirming until every row is committed', async () => {
    // Core commits a bounded number of rows per call and hands the rest back as "running"; the
    // page continues with the same request id instead of leaving half an import behind.
    vi.mocked(confirmContactsImport)
      .mockResolvedValueOnce({
        ...importJob,
        status: 'running',
        total: 3,
        completed: 2,
      } as never)
      .mockResolvedValueOnce({
        ...importJob,
        status: 'complete',
        total: 3,
        completed: 3,
        succeeded: 3,
      } as never)
    openImport()
    await waitFor(() => expect(useImportJob).toHaveBeenLastCalledWith('job-1'))
    // The import button appears once this mapping has been previewed, which is also what gives
    // the confirm its request id.
    fireEvent.click(await screen.findByRole('button', { name: 'Show preview' }))
    fireEvent.click(await screen.findByRole('button', { name: /Import 1 contact/ }))
    fireEvent.click(await screen.findByRole('button', { name: 'Import' }))
    await waitFor(() => expect(confirmContactsImport).toHaveBeenCalledTimes(2))
    // Both calls carry the same request id, which is what makes the second one a continuation.
    const [firstCall, secondCall] = vi.mocked(confirmContactsImport).mock.calls
    expect(firstCall![0]).toBe('job-1')
    expect(secondCall![1]).toBe(firstCall![1])
  })

  it('names the company a committed row was linked to, with a link to it', async () => {
    openImport({
      ...importJob,
      status: 'complete' as never,
      completed: 1,
      succeeded: 1,
      companies: { plan_new: 1, plan_existing: 0, created: 1, linked: 0 },
      outcomes: [
        {
          row: 2,
          status: 'succeeded',
          contact_id: left,
          company_id: other,
          company_created: true,
        },
      ],
    })
    expect(await screen.findByText('Company created')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open company' })).toHaveAttribute(
      'href',
      `/companies/${other}`
    )
    expect(screen.getByText(/1 company created, 0 linked\./)).toBeInTheDocument()
  })

  it('opens the job a bell entry links to, without uploading anything again', async () => {
    navigation.search = 'tab=import&job=00000000-0000-4000-8000-0000000000f1'
    vi.mocked(useImportJob).mockReturnValue(
      query({ ...importJob, status: 'complete', completed: 1, succeeded: 1 })
    )
    renderPage()
    await waitFor(() =>
      expect(useImportJob).toHaveBeenLastCalledWith('00000000-0000-4000-8000-0000000000f1')
    )
    expect(startContactsImport).not.toHaveBeenCalled()
    expect(await screen.findByText('File: people.csv')).toBeInTheDocument()
    expect(screen.getAllByText('Result').length).toBeGreaterThan(0)
  })

  it('says exactly why a file could not be read', async () => {
    navigation.search = 'tab=import'
    vi.mocked(useImportJob).mockReturnValue(query(undefined))
    vi.mocked(startContactsImport).mockRejectedValueOnce(
      new ContactsV2HttpError(400, 'IMPORT_FILE_UNREADABLE', 'Unexpected quote at line 7', {
        error: { code: 'IMPORT_FILE_UNREADABLE', reason: 'csv_syntax', line: 7 },
      })
    )
    renderPage()
    fireEvent.change(screen.getByLabelText('Choose a contacts file'), {
      target: { files: [new File(['x'], 'people.csv', { type: 'text/csv' })] },
    })
    expect(
      await screen.findByText(
        "Line 7 of the CSV has a quotation mark SARA can't read. Fix that line and upload the file again."
      )
    ).toBeInTheDocument()
  })
})

const hatCandidate = {
  id: '00000000-0000-4000-8000-0000000000e1',
  hat_id: '00000000-0000-4000-8000-0000000000a1',
  hat_name: 'CEO',
  email: 'ada@example.test',
  display_name: 'ada.lovelace',
  company_name: 'Analytical Engines',
  outbound_count: 4,
  inbound_count: 1,
  status: 'pending' as const,
  updated_at: '2026-09-01T10:00:00.000Z',
  own_mailbox: true,
  contact: null,
  name_parse: null,
}

function openHats(item: unknown = hatCandidate, total = 22) {
  navigation.search = 'tab=hats'
  vi.mocked(useHatCandidateReview).mockReturnValue(
    query({
      items: item ? [item] : [],
      total,
      page: 1,
      page_size: 25,
      status_counts: { pending: total, accepted: 0, rejected: 0, merged: 0 },
      hats: [{ id: '00000000-0000-4000-8000-0000000000a1', name: 'CEO', pending: total }],
    })
  )
  renderPage()
}

describe('C035 hat candidates in the contacts review', () => {
  it('counts them exactly on the tab and lists the hat each one belongs to', () => {
    openHats()
    expect(screen.getByRole('tab', { name: /From sent mail/ })).toHaveAttribute(
      'aria-selected',
      'true'
    )
    expect(screen.getByTitle('22 open suggestions from sent mail')).toBeInTheDocument()
    expect(screen.getByText('ada@example.test')).toBeInTheDocument()
    expect(screen.getByText(/Hat: CEO/)).toBeInTheDocument()
    expect(screen.getByText(/1–1 of 22/)).toBeInTheDocument()
  })

  it('accepts through the hat owner endpoint and links to the contact it created', async () => {
    vi.mocked(acceptContactsHatCandidates).mockResolvedValueOnce({
      requested_count: 1,
      accepted_count: 1,
      blocked_count: 0,
      error_count: 0,
      accepted: [{ candidate_id: hatCandidate.id, contact_id: left }],
      blocked: [],
      errors: [],
    })
    openHats()
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }))
    await waitFor(() =>
      expect(acceptContactsHatCandidates).toHaveBeenCalledWith(hatCandidate.hat_id, [
        hatCandidate.id,
      ])
    )
    expect(
      await screen.findByText('ada@example.test now belongs to a contact.')
    ).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Open contact' })).toHaveAttribute(
      'href',
      `/contacts/${left}`
    )
  })

  it('asks for the name Core could not read, then accepts with it', async () => {
    vi.mocked(acceptContactsHatCandidates)
      .mockResolvedValueOnce({
        requested_count: 1,
        accepted_count: 0,
        blocked_count: 1,
        error_count: 0,
        accepted: [],
        blocked: [
          {
            candidate_id: hatCandidate.id,
            reason: 'low_name_confidence',
            name_parse: { first_name: 'ada', last_name: 'lovelace' },
          },
        ],
        errors: [],
      })
      .mockResolvedValueOnce({
        requested_count: 1,
        accepted_count: 1,
        blocked_count: 0,
        error_count: 0,
        accepted: [{ candidate_id: hatCandidate.id, contact_id: left }],
        blocked: [],
        errors: [],
      })
    openHats()
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }))
    const first = await screen.findByLabelText('First name for ada@example.test')
    expect(first).toHaveValue('ada')
    fireEvent.change(first, { target: { value: 'Ada' } })
    fireEvent.change(screen.getByLabelText('Last name for ada@example.test'), {
      target: { value: 'Lovelace' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save name and accept' }))
    await waitFor(() =>
      expect(renameContactsHatCandidate).toHaveBeenCalledWith(
        hatCandidate.hat_id,
        hatCandidate.id,
        { first_name: 'Ada', last_name: 'Lovelace' }
      )
    )
    expect(acceptContactsHatCandidates).toHaveBeenCalledTimes(2)
  })

  it('says when the address belongs to a trashed contact, and where to restore it', async () => {
    vi.mocked(acceptContactsHatCandidates).mockResolvedValueOnce({
      requested_count: 1,
      accepted_count: 0,
      blocked_count: 1,
      error_count: 0,
      accepted: [],
      blocked: [
        {
          candidate_id: hatCandidate.id,
          reason: 'contact_in_trash',
          email: 'ada@example.test',
          message: 'This address belongs to a contact in the trash',
        },
      ],
      errors: [],
    })
    openHats()
    fireEvent.click(screen.getByRole('button', { name: 'Accept' }))
    expect(
      await screen.findByText(
        'ada@example.test belongs to a contact that is in the trash. Restore that contact instead of creating a new one.'
      )
    ).toBeInTheDocument()
    expect(screen.getAllByRole('link', { name: 'Open the trash' }).length).toBeGreaterThan(0)
  })

  it('ignores a suggestion through the hat owner endpoint, and says it can be taken back', async () => {
    openHats()
    fireEvent.click(screen.getByRole('button', { name: 'Ignore' }))
    await waitFor(() =>
      expect(rejectContactsHatCandidates).toHaveBeenCalledWith(hatCandidate.hat_id, [
        hatCandidate.id,
      ])
    )
    expect(await screen.findByText(/won't be suggested again/)).toBeInTheDocument()
  })

  it('names the contact an acceptance would link, instead of implying a new one', () => {
    openHats({
      ...hatCandidate,
      contact: {
        id: left,
        display_name: 'Ada Lovelace',
        state: 'active' as const,
        matched_by: 'address' as const,
      },
    })
    expect(screen.getByText('Accepting links it to Ada Lovelace.')).toBeInTheDocument()
  })
})
