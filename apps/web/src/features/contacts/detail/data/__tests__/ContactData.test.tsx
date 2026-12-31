import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactElement } from 'react'
import { fireEvent, render as renderView, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'
import type { ContactDocumentsPage, ContactRelationshipsPage } from '@/lib/api/contacts-relations'
import { ContactData } from '../ContactData'
import { ContactDocuments, chainCount } from '../ContactDocuments'

function render(view: ReactElement) {
  const client = new QueryClient()
  return renderView(view, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  })
}

vi.mock('@/lib/api/contacts-relations', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/contacts-relations')>()),
  getContactSourceLinks: async () => ({ scope, items: [], next_cursor: null }),
}))

const mocks = vi.hoisted(() => ({
  useFavourite: vi.fn(),
  useRelationships: vi.fn(),
  useDocuments: vi.fn(),
  useLinkedNotes: vi.fn(),
  useEmailDocuments: vi.fn(),
}))

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => 'en',
  // The mail window states its date with the user's locale and zone.
  useFormatter: () => ({ dateTime: (value: Date) => value.toISOString().slice(0, 10) }),
}))
vi.mock('../../../editors/AvatarEditor', () => ({
  privateAvatarUrl: (value: string | null | undefined) =>
    value && value.startsWith('/avatar/contact/') ? value : null,
}))
vi.mock('@/lib/queries/contacts', () => ({
  useContactsV2Favourite: mocks.useFavourite,
  ContactsScopeChangedError: class ContactsScopeChangedError extends Error {},
}))
vi.mock('@/lib/queries/contacts-relations', () => ({
  sameRevision: <T,>(pages: T[]) => pages,
  useContactRelationships: mocks.useRelationships,
  useContactDocuments: mocks.useDocuments,
}))
// The Reachable card has its own test; here it only needs its reads not to run.
vi.mock('@/lib/queries/contacts-channels', () => ({
  useContactChannels: () => ({ data: undefined, isError: false }),
  invalidateContactChannels: vi.fn(),
}))
vi.mock('@/lib/queries/contacts-activity', () => ({
  useContactLinkedNotes: mocks.useLinkedNotes,
  useContactEmailDocuments: mocks.useEmailDocuments,
}))

const contactId = '00000000-0000-4000-8000-000000000001'
const scope = {
  tenant_id: '00000000-0000-4000-8000-000000000002',
  principal_id: '00000000-0000-4000-8000-000000000003',
  permission_revision: 'revision-1',
}
const read = {
  schema_version: 'sara.contacts.v2',
  request_id: 'request-1',
  scope: {
    ...scope,
    workspace_id: null,
    perspective: 'personal',
    account_ids: [],
    applied_filters: {},
  },
  availability: { state: 'ready', reason_code: null, binding_wave: null },
  coverage: {
    quality: 'partial',
    reason_codes: ['source_links_unbound'],
    sources: [],
    from: null,
    to: null,
  },
  freshness: {
    state: 'current',
    generated_at: null,
    source_watermark: null,
    projection_version: null,
  },
  data: {
    id: contactId,
    record_kind: 'contact',
    record_version: 1,
    first_name: 'Ada',
    last_name: 'Lovelace',
    display_name: 'Ada Lovelace',
    title_before: null,
    title_after: null,
    nickname: null,
    gender: null,
    avatar_url: null,
    notes: 'A legacy note',
    preferred_language: 'en',
    formality: 'unknown',
    channels: [
      {
        id: 'channel-1',
        type: 'email',
        value: 'ada@example.com',
        normalized_value: 'ada@example.com',
        label: 'Work',
        primary: true,
        source: 'legacy_contacts_json',
        verified: null,
        ambiguous: false,
      },
    ],
    postal_addresses: ['A very long street address that must remain readable, Vienna'],
    sources: [],
    source_quality: 'unknown',
    labels: [
      {
        id: 'label-1',
        name: 'Research',
        color_key: 'blue',
        sort_order: 0,
        archived_at: null,
        version: 1,
      },
    ],
    tags: { interests: ['Mathematics'] },
    relationship_summaries: [],
    waiting: { quality: 'unknown', value: null, counts: null, reason_code: 'not_measured' },
    lifecycle: { state: 'active', deleted_at: null, deleted_by: null, purge_at: null },
    capability: {
      read: true,
      write: true,
      manage: false,
      reason_code: null,
      binding_state: 'ready',
      action_types: [],
    },
    created_at: '2026-09-17T00:00:00Z',
    updated_at: '2026-09-17T00:00:00Z',
  },
  server_now: '2026-09-18T00:00:00Z',
} satisfies ContactsV2DetailRead

const relationships: ContactRelationshipsPage = {
  items: [
    {
      relation_id: 'rel-1',
      source_system: 'company',
      authority: 'explicit',
      direction: 'outgoing',
      target_ref: {
        type: 'company',
        id: '00000000-0000-4000-8000-00000000000a',
        href: '/companies/00000000-0000-4000-8000-00000000000a',
      },
      target_name: 'Analytical Engines',
      role: 'Author',
      weight: null,
      influence: null,
      notes: null,
      valid_from: null,
      valid_to: null,
      is_current: true,
      is_primary: true,
      confidence: null,
      evidence_refs: [],
      capabilities: [],
    },
  ],
  count: 1,
  next_cursor: null,
  coverage: 'complete',
  scope,
  sources: ['company'],
}

function query<T>(pages: T[] | null, extra: Record<string, unknown> = {}) {
  return {
    data: pages ? { pages } : undefined,
    error: null,
    isPending: !pages,
    hasNextPage: false,
    isFetchingNextPage: false,
    fetchNextPage: vi.fn(),
    refetch: vi.fn(),
    ...extra,
  }
}

function documentsPage(overrides: Partial<ContactDocumentsPage> = {}): ContactDocumentsPage {
  return {
    items: [],
    next_cursor: null,
    count: { value: 0, relation: 'exact' },
    coverage: 'complete',
    filter: 'all',
    scope,
    sources: [],
    ...overrides,
  }
}

const identity = { userId: 'user-1', activeTenantId: null }

const activityScope = {
  tenant_id: '00000000-0000-4000-8000-000000000002',
  principal_id: '00000000-0000-4000-8000-000000000003',
  permission_revision: 'revision-1',
}
function notesPage(items: unknown[], count: { value: number | null; relation: string }) {
  return {
    kind: 'linked_notes',
    contact_id: contactId,
    items,
    count,
    next_cursor: null,
    coverage: { quality: count.relation === 'unknown' ? 'unknown' : 'complete', reason_codes: [] },
    scope: activityScope,
    sources: ['note_links', 'notes'],
  }
}
function emailPage(overrides: Record<string, unknown> = {}) {
  return {
    kind: 'email_documents',
    contact_id: contactId,
    items: [],
    count: { value: 0, relation: 'exact' },
    next_cursor: null,
    coverage: { quality: 'complete', reason_codes: [] },
    scope: activityScope,
    sources: ['email_message', 'email_attachment'],
    inline: 'exclude',
    inline_count: 0,
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  mocks.useFavourite.mockReturnValue({ data: undefined, isError: false })
  mocks.useRelationships.mockReturnValue(query([relationships]))
  mocks.useDocuments.mockReturnValue(query([documentsPage()]))
  mocks.useLinkedNotes.mockReturnValue(query([notesPage([], { value: 0, relation: 'exact' })]))
  mocks.useEmailDocuments.mockReturnValue(query([emailPage()]))
})

describe('ContactData', () => {
  it('keeps identity, channels, labels, tags, notes and addresses distinct and truthful', () => {
    render(
      <ContactData
        read={read}
        identity={identity}
        relationshipsHref="/contacts/x?tab=relationships"
      />
    )
    expect(screen.getByText('Research')).toBeInTheDocument()
    expect(screen.getByText('Mathematics')).toBeInTheDocument()
    expect(screen.getByText('A legacy note')).toBeInTheDocument()
    expect(screen.getByText(/A very long street address/)).toBeInTheDocument()
    // Email is text, never a mailto: link; writing goes through the composer.
    expect(screen.getByText('ada@example.com').closest('a')).toBeNull()
    // An unset address form is "not set", never an implied "Sie".
    expect(screen.getAllByText('header.formalityUnknown').length).toBeGreaterThan(0)
    // Imported channels are not bound into this read yet, and the card says so.
    expect(screen.getByText('sourcesUnbound')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Analytical Engines' })).toHaveAttribute(
      'href',
      '/companies/00000000-0000-4000-8000-00000000000a'
    )
  })

  it('states each channel gap Core names, and nothing when the channels are complete', () => {
    const withCodes = (reason_codes: string[]) => ({
      ...read,
      coverage: { ...read.coverage, reason_codes },
    })
    const { rerender } = render(
      <ContactData
        read={withCodes(['legacy_backfill_incomplete', 'source_visibility_limited'])}
        identity={identity}
        relationshipsHref="/r"
      />
    )
    expect(screen.getByText('channelsNotReconciled')).toBeInTheDocument()
    expect(screen.getByText('channelsHiddenSources')).toBeInTheDocument()
    expect(screen.queryByText('sourcesUnbound')).not.toBeInTheDocument()
    rerender(<ContactData read={withCodes([])} identity={identity} relationshipsHref="/r" />)
    expect(screen.queryByText(/^channels/)).not.toBeInTheDocument()
    rerender(
      <ContactData
        read={withCodes(['channel_source_unavailable'])}
        identity={identity}
        relationshipsHref="/r"
      />
    )
    expect(screen.getByText('channelsRecordOnly')).toBeInTheDocument()
  })

  it('lists linked notes from Core with version and owner, and a measured none', () => {
    const { rerender } = render(
      <ContactData read={read} identity={identity} relationshipsHref="/r" />
    )
    expect(mocks.useLinkedNotes).toHaveBeenLastCalledWith(read, contactId, true)
    expect(screen.getByText('linkedNotesNone')).toBeInTheDocument()
    expect(screen.queryByText(/notConnected/)).not.toBeInTheDocument()
    mocks.useLinkedNotes.mockReturnValue(
      query([
        notesPage(
          [
            {
              id: '00000000-0000-4000-8000-0000000000e1',
              title: 'Knowledge',
              status: 'active',
              pinned: false,
              version: 3,
              owner: { id: '00000000-0000-4000-8000-000000000003', name: 'Owner' },
              link_types: ['related'],
              created_at: '2026-09-01T00:00:00Z',
              updated_at: '2026-09-02T00:00:00Z',
              href: '/notes?note=00000000-0000-4000-8000-0000000000e1',
            },
          ],
          { value: 1, relation: 'exact' }
        ),
      ])
    )
    rerender(<ContactData read={read} identity={identity} relationshipsHref="/r" />)
    expect(screen.getByRole('link', { name: 'Knowledge' })).toHaveAttribute(
      'href',
      '/notes?note=00000000-0000-4000-8000-0000000000e1'
    )
    expect(screen.getByText(/noteVersion.*noteOwner/)).toBeInTheDocument()
    // Unknown is never a 0 and never "none".
    mocks.useLinkedNotes.mockReturnValue(
      query([notesPage([], { value: null, relation: 'unknown' })])
    )
    rerender(<ContactData read={read} identity={identity} relationshipsHref="/r" />)
    expect(screen.queryByText('linkedNotesNone')).not.toBeInTheDocument()
  })

  it('tells a viewer their role only reads, instead of offering writes', () => {
    const viewer = {
      ...read,
      data: {
        ...read.data,
        capability: { ...read.data.capability, write: false, reason_code: 'role_read_only' },
      },
    }
    render(
      <ContactData read={viewer} identity={identity} relationshipsHref="/r" onEdit={vi.fn()} />
    )
    expect(screen.getByText('readOnlyRole')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'edit' })).not.toBeInTheDocument()
  })

  it('treats the personal favourite as unknown while it loads, not as "no"', () => {
    render(<ContactData read={read} identity={identity} relationshipsHref="/r" />)
    expect(screen.getByText('header.favouriteLoading')).toBeInTheDocument()
    expect(screen.queryByText('no')).not.toBeInTheDocument()
  })

  it('offers edit and picture only when the screen passes them', () => {
    const onEdit = vi.fn()
    const onChangePicture = vi.fn()
    const { rerender } = render(
      <ContactData read={read} identity={identity} relationshipsHref="/r" />
    )
    expect(screen.queryByRole('button', { name: 'edit' })).not.toBeInTheDocument()
    rerender(
      <ContactData
        read={read}
        identity={identity}
        relationshipsHref="/r"
        onEdit={onEdit}
        onChangePicture={onChangePicture}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'edit' }))
    fireEvent.click(screen.getByRole('button', { name: 'changePicture' }))
    expect(onEdit).toHaveBeenCalledOnce()
    expect(onChangePicture).toHaveBeenCalledOnce()
  })

  it('does not call relationship kinds empty while the relationship read is incomplete', () => {
    mocks.useRelationships.mockReturnValue(
      query([{ ...relationships, next_cursor: 'more', coverage: 'partial' }])
    )
    render(<ContactData read={read} identity={identity} relationshipsHref="/r" />)
    expect(screen.getAllByRole('link', { name: 'seeRelationships' }).length).toBeGreaterThan(0)
    expect(screen.getByText('relationshipsPartial')).toBeInTheDocument()
  })
})

describe('ContactDocuments', () => {
  it('reads all scopes from Core and switches the scope on request', () => {
    render(<ContactDocuments read={read} />)
    expect(mocks.useDocuments).toHaveBeenLastCalledWith(read, contactId, 'all', true)
    expect(screen.getByText('docsNoneAll')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'docsScope.contact' }))
    expect(mocks.useDocuments).toHaveBeenLastCalledWith(read, contactId, 'contact', true)
  })

  it('does not call a page with a continuation empty', () => {
    mocks.useDocuments.mockReturnValue(
      query([documentsPage({ next_cursor: 'more', coverage: 'partial' })], { hasNextPage: true })
    )
    render(<ContactDocuments read={read} />)
    expect(screen.queryByText('docsNoneAll')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'docs.loadMore' })).toBeInTheDocument()
  })

  it('opens a document by its authorized DAM link', () => {
    mocks.useDocuments.mockReturnValue(
      query([
        documentsPage({
          items: [
            {
              id: '00000000-0000-4000-8000-0000000000d1',
              title: 'Document one',
              original_filename: 'one.pdf',
              mime: 'application/pdf',
              status: 'ready',
              current_version: 1,
              created_at: '2026-09-01T00:00:00Z',
              href: '/dam?asset=00000000-0000-4000-8000-0000000000d1',
              linked_scopes: [{ type: 'contact', id: contactId }],
            },
          ],
          count: { value: 1, relation: 'exact' },
        }),
      ])
    )
    render(<ContactDocuments read={read} />)
    const list = screen.getByRole('list')
    expect(within(list).getByRole('link', { name: 'Document one' })).toHaveAttribute(
      'href',
      '/dam?asset=00000000-0000-4000-8000-0000000000d1'
    )
  })

  it('adds the attachments of emails with the contact, unknown without a mailbox', () => {
    mocks.useEmailDocuments.mockReturnValue(
      query([
        emailPage({
          count: { value: null, relation: 'unknown' },
          coverage: { quality: 'unknown', reason_codes: ['no_mailbox'] },
          inline_count: null,
        }),
      ])
    )
    render(<ContactDocuments read={read} />)
    expect(mocks.useEmailDocuments).toHaveBeenLastCalledWith(read, contactId, 'exclude', true)
    expect(screen.getByText('emailDocsNote.noMailbox')).toBeInTheDocument()
    expect(screen.queryByText('emailDocsNone')).not.toBeInTheDocument()
  })

  it('lists e-mail attachments with their message and offers the inline images on request', () => {
    mocks.useEmailDocuments.mockReturnValue(
      query([
        emailPage({
          items: [
            {
              id: '00000000-0000-4000-8000-0000000000f1',
              filename: 'offer.pdf',
              mime: 'application/pdf',
              size_bytes: 2048,
              inline: false,
              dam_status: 'skipped',
              asset_href: null,
              message: {
                id: '00000000-0000-4000-8000-0000000000f2',
                subject: 'The offer',
                occurred_at: '2026-09-10T08:00:00Z',
                direction: 'inbound',
                href: '/emails?message=00000000-0000-4000-8000-0000000000f2',
              },
            },
          ],
          count: { value: 1, relation: 'lower_bound' },
          coverage: { quality: 'partial', reason_codes: ['source_sync_incomplete'] },
          inline_count: 4,
        }),
      ])
    )
    render(<ContactDocuments read={read} />)
    // Not stored in the DAM: the file name is text, the message still opens.
    expect(screen.getByText('offer.pdf').closest('a')).toBeNull()
    expect(screen.getByText(/emailDocDam\.skipped/)).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'The offer' })).toHaveAttribute(
      'href',
      '/emails?message=00000000-0000-4000-8000-0000000000f2'
    )
    expect(screen.getByText('emailDocsNote.syncIncomplete')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'emailDocsShowInline' }))
    expect(mocks.useEmailDocuments).toHaveBeenLastCalledWith(read, contactId, 'include', true)
  })

  it('prints the window next to an exact attachment count, never the number alone', () => {
    mocks.useEmailDocuments.mockReturnValue(
      query([
        emailPage({
          items: [],
          count: { value: 3, relation: 'exact' },
          coverage: {
            quality: 'complete',
            reason_codes: [],
            mail: {
              quality: 'complete_since',
              since: '2024-04-21T07:45:14.000Z',
              reason_code: null,
              accounts: [],
            },
          },
          inline_count: 0,
        }),
      ])
    )
    render(<ContactDocuments read={read} />)
    // The claim "3" is only true for a period, and the period stands with it -- beside the count
    // in the heading and again in the card's own sentence. (This file's next-intl mock renders
    // the key, not the sentence; MailWindow.test.tsx asserts the date itself.)
    expect(screen.getAllByText('sinceShort')).toHaveLength(1)
    expect(screen.getAllByText('sinceClaim')).toHaveLength(1)
  })

  it('counts a cursor chain as consumed items plus the last page count', () => {
    const page = (items: number, value: number, relation: 'exact' | 'lower_bound') =>
      documentsPage({
        items: Array.from({ length: items }, () => ({}) as ContactDocumentsPage['items'][number]),
        count: { value, relation },
      })
    expect(chainCount([])).toBeNull()
    expect(chainCount([page(25, 26, 'lower_bound')])).toEqual({
      value: 26,
      relation: 'lower_bound',
    })
    expect(chainCount([page(25, 26, 'lower_bound'), page(5, 5, 'exact')])).toEqual({
      value: 30,
      relation: 'exact',
    })
  })
})
