import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ContactsV2Detail, ContactsV2DetailRead } from '@/lib/api/contacts'
import type { ContactsAuthIdentity } from '@/lib/queries/contacts'
import { ContactHeader } from './ContactHeader'

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
  useFormatter: () => ({ dateTime: (value: Date) => value.toISOString() }),
}))

const mocks = vi.hoisted(() => ({
  setFavourite: vi.fn(),
  invalidatePersonal: vi.fn(),
  invalidateList: vi.fn(),
  useFavourite: vi.fn(),
  deleteContact: vi.fn(),
  restoreContact: vi.fn(),
  getDetail: vi.fn(),
  patchContact: vi.fn(),
  labelMembership: vi.fn(),
  push: vi.fn(),
}))

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: mocks.push }) }))

vi.mock('@/lib/api/contacts', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/contacts')>('@/lib/api/contacts')
  return {
    ...actual,
    setContactsV2Favourite: mocks.setFavourite,
    deleteContactsV2: mocks.deleteContact,
    restoreContactsV2: mocks.restoreContact,
    getContactsV2Detail: mocks.getDetail,
    patchContactsV2: mocks.patchContact,
    setContactsV2LabelMembership: mocks.labelMembership,
  }
})

vi.mock('@/lib/queries/contacts', () => ({
  useContactsV2Favourite: mocks.useFavourite,
  invalidateContactsV2: mocks.invalidateList,
  invalidateContactsV2Personal: mocks.invalidatePersonal,
}))

vi.mock('./ContactComposeEntry', () => ({
  ContactComposeEntry: () => <button type="button">compose-entry</button>,
}))

const detail = {
  id: '00000000-0000-4000-8000-000000000001',
  record_kind: 'contact',
  record_version: 7,
  first_name: 'A',
  last_name: 'B',
  display_name: 'Canonical Name',
  title_before: null,
  title_after: null,
  nickname: null,
  notes: null,
  preferred_language: null,
  formality: 'unknown',
  role: null,
  channels: [],
  labels: [],
  tags: {},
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
} satisfies ContactsV2Detail
const read = {
  schema_version: 'sara.contacts.v2',
  request_id: 'contact-header-test',
  scope: {
    tenant_id: '00000000-0000-4000-8000-000000000003',
    workspace_id: null,
    principal_id: '00000000-0000-4000-8000-000000000004',
    perspective: 'personal',
    account_ids: [],
    permission_revision: 'test-revision',
    applied_filters: {},
  },
  availability: { state: 'ready', reason_code: null, binding_wave: null },
  data: detail,
  coverage: { quality: 'unknown', reason_codes: [], sources: [], from: null, to: null },
  freshness: {
    state: 'current',
    generated_at: null,
    source_watermark: null,
    projection_version: null,
  },
  server_now: '2026-09-17T00:00:00Z',
} satisfies ContactsV2DetailRead

const identity: ContactsAuthIdentity = { userId: 'user-1', activeTenantId: 'tenant-1' }

function renderHeader(
  read: ContactsV2DetailRead,
  returnHref: string,
  id: ContactsAuthIdentity | null = identity
) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return render(
    <QueryClientProvider client={client}>
      <ContactHeader read={read} returnHref={returnHref} identity={id} />
    </QueryClientProvider>
  )
}

function openMore() {
  fireEvent.keyDown(screen.getByRole('button', { name: 'more' }), { key: 'Enter' })
}

describe('ContactHeader', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.useFavourite.mockReturnValue({ data: undefined })
  })

  it('uses the canonical detail name and shows unknown formality as not set, never as Sie', () => {
    renderHeader(read, '/contacts?page=2')
    expect(screen.getByRole('heading', { name: 'Canonical Name' })).toBeInTheDocument()
    expect(screen.getByText(/header.formalityUnknown/)).toBeInTheDocument()
    expect(screen.queryByText(/header.formalitySie/)).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'header.noPhone' })).toBeDisabled()
    expect(screen.getByText('compose-entry')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'backToContacts' })).toHaveAttribute(
      'href',
      '/contacts?page=2'
    )
  })

  it('makes the list and the rail counts stale too when a label is removed in the head', async () => {
    mocks.labelMembership.mockResolvedValueOnce({})
    renderHeader(
      {
        ...read,
        data: {
          ...detail,
          labels: [
            {
              id: 'l-vip',
              name: 'VIP',
              color_key: 'amber',
              sort_order: 0,
              archived_at: null,
              version: 1,
            },
          ],
        },
      },
      '/contacts'
    )
    fireEvent.click(screen.getByRole('button', { name: 'removeFromContact' }))
    await waitFor(() =>
      expect(mocks.labelMembership).toHaveBeenCalledWith(detail.id, 'l-vip', false)
    )
    await waitFor(() =>
      expect(mocks.invalidateList).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'label',
        [detail.id]
      )
    )
    // The list's reads live under another scope revision than the detail read's keys.
    expect(mocks.invalidatePersonal).toHaveBeenCalledWith(expect.anything(), identity, 'labels')
  })

  it('shows the same role and company as the list: company role first', () => {
    renderHeader(
      {
        ...read,
        data: {
          ...detail,
          role: 'Legacy role',
          primary_company: { id: detail.id, name: 'Acme', role_title: 'CTO' },
        },
      },
      '/contacts'
    )
    expect(screen.getByText('CTO · Acme')).toBeInTheDocument()
  })

  it('switches the address form with the read version and reports a conflict', async () => {
    mocks.patchContact.mockResolvedValueOnce({ id: detail.id, record_version: 8 })
    const onChanged = vi.fn()
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    render(
      <QueryClientProvider client={client}>
        <ContactHeader
          read={read}
          returnHref="/contacts"
          identity={identity}
          onChanged={onChanged}
        />
      </QueryClientProvider>
    )
    fireEvent.keyDown(screen.getByRole('button', { name: 'formalityLabel' }), { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'header.formalityDu' }))
    await waitFor(() =>
      expect(mocks.patchContact).toHaveBeenCalledWith(detail.id, { formality: 'du' }, 7)
    )
    await waitFor(() => expect(onChanged).toHaveBeenCalled())

    const { ContactsV2HttpError } = await import('@/lib/api/contacts')
    mocks.patchContact.mockRejectedValueOnce(new ContactsV2HttpError(409))
    fireEvent.keyDown(screen.getByRole('button', { name: 'formalityLabel' }), { key: 'Enter' })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'header.formalitySie' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('formalityConflict')
  })

  it('offers a call only for an unambiguous primary phone on an active contact', () => {
    const phone = {
      id: '00000000-0000-4000-8000-000000000002',
      type: 'phone',
      value: '+43 123',
      normalized_value: '+43123',
      label: null,
      primary: true,
      source: 'manual',
      verified: true,
      ambiguous: false,
    } satisfies ContactsV2Detail['channels'][number]
    const withPhone = {
      ...read,
      data: { ...detail, channels: [phone] },
    } satisfies ContactsV2DetailRead
    renderHeader(withPhone, '/contacts')
    expect(screen.getByRole('link', { name: 'call' })).toHaveAttribute('href', 'tel:+43123')
  })

  it('disables the favourite toggle until the favourite state has loaded', () => {
    renderHeader(read, '/contacts')
    const button = screen.getByRole('button', { name: 'header.favouriteLoading' })
    expect(button).toBeDisabled()
    // Unknown is not "not a favourite": no pressed state is asserted while loading.
    expect(button).not.toHaveAttribute('aria-pressed')
  })

  it('toggles the favourite state and invalidates the favourite and list caches', async () => {
    mocks.useFavourite.mockReturnValue({ data: { is_favourite: false, record_version: 3 } })
    mocks.setFavourite.mockResolvedValue({ is_favourite: true, record_version: 4 })
    renderHeader(read, '/contacts')
    const button = screen.getByRole('button', { name: 'favouriteAdd' })
    expect(button).not.toBeDisabled()
    expect(button).toHaveAttribute('aria-pressed', 'false')

    fireEvent.click(button)

    await waitFor(() =>
      expect(mocks.setFavourite).toHaveBeenCalledWith(detail.id, {
        is_favourite: true,
        expected_version: 3,
      })
    )
    await waitFor(() =>
      expect(mocks.invalidatePersonal).toHaveBeenCalledWith(
        expect.anything(),
        identity,
        'favourite',
        detail.id
      )
    )
    expect(mocks.invalidateList).toHaveBeenCalledWith(expect.anything(), read, 'favourite', [
      detail.id,
    ])
  })

  it('shows an error and re-enables the button when the favourite write fails', async () => {
    mocks.useFavourite.mockReturnValue({ data: { is_favourite: false, record_version: 3 } })
    mocks.setFavourite.mockRejectedValue(new Error('boom'))
    renderHeader(read, '/contacts')

    fireEvent.click(screen.getByRole('button', { name: 'favouriteAdd' }))

    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent('preferences.error'))
    expect(screen.getByRole('button', { name: 'favouriteAdd' })).not.toBeDisabled()
  })

  it('disables the favourite toggle when there is no identity', () => {
    mocks.useFavourite.mockReturnValue({ data: { is_favourite: false, record_version: 3 } })
    renderHeader(read, '/contacts', null)
    expect(screen.getByRole('button', { name: 'favouriteAdd' })).toBeDisabled()
  })

  describe('lifecycle', () => {
    const deletedAt = '2026-09-18T10:00:00.000Z'
    const purgeAt = '2026-10-18T10:00:00.000Z'
    const active = {
      ...read,
      data: { ...detail, capability: { ...detail.capability, action_types: ['patch', 'delete'] } },
    } satisfies ContactsV2DetailRead
    const trashed = (restorable: boolean) =>
      ({
        ...read,
        data: {
          ...detail,
          record_version: 8,
          lifecycle: {
            state: 'trash',
            deleted_at: deletedAt,
            deleted_by: read.scope.principal_id,
            purge_at: purgeAt,
          },
          capability: {
            ...detail.capability,
            write: false,
            reason_code: restorable ? 'contact_in_trash' : 'restore_expired',
            action_types: restorable ? ['restore'] : [],
          },
        },
      }) satisfies ContactsV2DetailRead

    it('offers delete only when Core grants it', async () => {
      const first = renderHeader(read, '/contacts')
      openMore()
      expect(await screen.findByRole('menuitem', { name: 'merge' })).toBeInTheDocument()
      expect(screen.queryByRole('menuitem', { name: 'delete' })).not.toBeInTheDocument()
      first.unmount()
      renderHeader(active, '/contacts')
      openMore()
      expect(await screen.findByRole('menuitem', { name: 'delete' })).toBeEnabled()
    })

    it('deletes with the read version, shows the Core purge deadline, and returns to the list', async () => {
      mocks.deleteContact.mockResolvedValue(undefined)
      mocks.getDetail.mockResolvedValue(trashed(true))
      renderHeader(active, '/contacts?page=2')

      openMore()
      fireEvent.click(await screen.findByRole('menuitem', { name: 'delete' }))
      expect(await screen.findByText('deleteConsequence')).toBeInTheDocument()
      fireEvent.click(screen.getByRole('button', { name: 'confirm' }))

      await waitFor(() => expect(mocks.deleteContact).toHaveBeenCalledWith(detail.id, 7))
      expect(await screen.findByText('trashedUntil')).toBeInTheDocument()
      expect(mocks.getDetail).toHaveBeenCalledWith(detail.id)
      expect(mocks.invalidateList).toHaveBeenCalledWith(expect.anything(), active, 'lifecycle', [
        detail.id,
      ])
      expect(screen.getByRole('button', { name: 'undo' })).toBeEnabled()

      fireEvent.click(screen.getByRole('button', { name: 'backToContacts' }))
      expect(mocks.push).toHaveBeenCalledWith('/contacts?page=2')
    })

    it('undo restores with the post-delete version and stays on the contact', async () => {
      mocks.deleteContact.mockResolvedValue(undefined)
      mocks.getDetail.mockResolvedValue(trashed(true))
      mocks.restoreContact.mockResolvedValue({ id: detail.id, record_version: 9 })
      renderHeader(active, '/contacts')

      openMore()
      fireEvent.click(await screen.findByRole('menuitem', { name: 'delete' }))
      fireEvent.click(await screen.findByRole('button', { name: 'confirm' }))
      fireEvent.click(await screen.findByRole('button', { name: 'undo' }))

      await waitFor(() => expect(mocks.restoreContact).toHaveBeenCalledWith(detail.id, 8))
      await waitFor(() => expect(screen.queryByText('trashedUntil')).not.toBeInTheDocument())
      expect(mocks.push).not.toHaveBeenCalled()
    })

    it('keeps the dialog open with a mapped error when the delete fails', async () => {
      const { ContactsV2HttpError } = await import('@/lib/api/contacts')
      mocks.deleteContact.mockRejectedValue(new ContactsV2HttpError(409))
      renderHeader(active, '/contacts')

      openMore()
      fireEvent.click(await screen.findByRole('menuitem', { name: 'delete' }))
      fireEvent.click(await screen.findByRole('button', { name: 'confirm' }))

      expect(await screen.findByRole('alert')).toHaveTextContent('errorConflict')
      expect(mocks.getDetail).not.toHaveBeenCalled()
      fireEvent.click(screen.getByRole('button', { name: 'cancel' }))
      expect(mocks.push).not.toHaveBeenCalled()
    })

    it('replaces edit actions with a trashed banner and restores through Core', async () => {
      mocks.useFavourite.mockReturnValue({ data: { is_favourite: false, record_version: 3 } })
      mocks.restoreContact.mockResolvedValue({ id: detail.id, record_version: 9 })
      const trashedRead = trashed(true)
      renderHeader(trashedRead, '/contacts')

      expect(screen.getByRole('heading', { name: 'bannerTitle' })).toBeInTheDocument()
      expect(screen.getByText('bannerRestorable')).toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'favouriteAdd' })).not.toBeInTheDocument()
      expect(screen.queryByText('compose-entry')).not.toBeInTheDocument()
      expect(screen.queryByRole('button', { name: 'more' })).not.toBeInTheDocument()

      fireEvent.click(screen.getByRole('button', { name: 'restore' }))
      await waitFor(() => expect(mocks.restoreContact).toHaveBeenCalledWith(detail.id, 8))
      await waitFor(() =>
        expect(mocks.invalidateList).toHaveBeenCalledWith(
          expect.anything(),
          trashedRead,
          'lifecycle',
          [detail.id]
        )
      )
    })

    it('does not offer restore after the Core deadline', () => {
      renderHeader(trashed(false), '/contacts')
      expect(screen.getByText('bannerExpired')).toBeInTheDocument()
      expect(screen.getByRole('button', { name: 'restore' })).toBeDisabled()
    })
  })
})
