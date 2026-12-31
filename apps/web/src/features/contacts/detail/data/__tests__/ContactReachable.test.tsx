import type { ReactNode } from 'react'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'
import { ContactChannelWriteError, type ContactsChannelRead } from '@/lib/api/contacts-channels'
import { ContactReachable } from '../ContactReachable'

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string) => key,
  useLocale: () => 'en',
}))
// Radix measures its own controls; jsdom has neither observer.
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
)

const writes = vi.hoisted(() => ({
  addContactChannel: vi.fn(),
  updateContactChannel: vi.fn(),
  endContactChannel: vi.fn(),
  undoContactChannel: vi.fn(),
  addContactAddress: vi.fn(),
  updateContactAddress: vi.fn(),
  endContactAddress: vi.fn(),
  undoContactAddress: vi.fn(),
}))
const channelRead = vi.hoisted(() => ({ value: null as unknown }))
const invalidate = vi.hoisted(() => vi.fn())

vi.mock('@/lib/api/contacts-channels', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...writes,
}))
vi.mock('@/lib/queries/contacts-channels', () => ({
  useContactChannels: () => channelRead.value,
  invalidateContactChannels: invalidate,
}))

const contactId = '00000000-0000-4000-8000-000000000001'
const emailLink = '00000000-0000-4000-8000-00000000a001'
const phoneLink = '00000000-0000-4000-8000-00000000a002'
const endedLink = '00000000-0000-4000-8000-00000000a003'
const addressId = '00000000-0000-4000-8000-00000000c001'

const detail = {
  id: contactId,
  record_version: 7,
  display_name: 'Ada Lovelace',
  linkedin_url: null,
  capability: { read: true, write: true, reason_code: null, action_types: [] },
  lifecycle: { state: 'active' },
  channels: [
    {
      id: emailLink,
      type: 'email',
      value: 'ada@example.test',
      normalized_value: 'ada@example.test',
      label: 'Work',
      primary: true,
      source: 'manual',
      verified: null,
      ambiguous: false,
    },
    {
      id: phoneLink,
      type: 'phone',
      value: '+43 1 234',
      normalized_value: '+43 1 234',
      label: null,
      primary: false,
      source: 'legacy_contacts_json',
      verified: null,
      ambiguous: false,
    },
  ],
  postal_addresses: ['Baker Street 1\n1010 Vienna'],
} as unknown as NonNullable<ContactsV2DetailRead['data']>

const read = {
  scope: { tenant_id: 'tenant-1', principal_id: 'actor-1' },
  coverage: { quality: 'complete', reason_codes: [] },
  data: detail,
} as unknown as ContactsV2DetailRead

function channels(overrides: Partial<ContactsChannelRead> = {}): ContactsChannelRead {
  return {
    contact_id: contactId,
    quality: 'complete',
    reason_codes: [],
    record_version: 7,
    actions: ['channel.add', 'postal_address.add'],
    write_reason_code: null,
    channels: [
      {
        id: emailLink,
        point_id: '00000000-0000-4000-8000-00000000b001',
        type: 'email',
        value_raw: 'ada@example.test',
        value_norm: 'ada@example.test',
        label: 'Work',
        primary: true,
        verified: null,
        ambiguous: false,
        valid_from: '2026-09-01T09:00:00.000Z',
        valid_to: null,
        provenance: 'canonical',
        observations: [],
        origin: 'manual',
        actions: ['edit', 'end', 'undo'],
      },
      {
        id: phoneLink,
        point_id: '00000000-0000-4000-8000-00000000b002',
        type: 'phone',
        value_raw: '+43 1 234',
        value_norm: '+43 1 234',
        label: null,
        primary: false,
        verified: null,
        ambiguous: false,
        valid_from: '2026-09-01T09:00:00.000Z',
        valid_to: null,
        provenance: 'canonical',
        observations: [],
        origin: 'legacy_import',
        actions: ['edit', 'primary', 'end'],
      },
      {
        id: endedLink,
        point_id: '00000000-0000-4000-8000-00000000b003',
        type: 'email',
        value_raw: 'old@example.test',
        value_norm: 'old@example.test',
        label: null,
        primary: false,
        verified: null,
        ambiguous: false,
        valid_from: '2026-01-01T09:00:00.000Z',
        valid_to: '2026-09-10T09:00:00.000Z',
        provenance: 'canonical',
        observations: [],
        origin: 'legacy_import',
        actions: [],
      },
    ],
    postal_addresses: [
      {
        id: addressId,
        value_raw: 'Baker Street 1\n1010 Vienna',
        line_1: 'Baker Street 1',
        line_2: null,
        locality: 'Vienna',
        region: null,
        postal_code: '1010',
        country_code: null,
        label: 'Home',
        primary: true,
        valid_from: '2026-09-01T09:00:00.000Z',
        valid_to: null,
        provenance: 'canonical',
        origin: 'manual',
        actions: ['edit', 'end', 'undo'],
      },
    ],
    sources: [],
    field_observations: [],
    review: [],
    ...overrides,
  } as ContactsChannelRead
}

function renderCard(state: { data?: ContactsChannelRead; isError?: boolean } = {}) {
  channelRead.value = {
    data: 'data' in state ? state.data : channels(),
    isError: state.isError ?? false,
  }
  const onChanged = vi.fn()
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  const wrap = (child: ReactNode) => (
    <QueryClientProvider client={client}>{child}</QueryClientProvider>
  )
  render(wrap(<ContactReachable read={read} detail={detail} onChanged={onChanged} />))
  return { onChanged }
}

function menuFor(value: string) {
  return screen.getAllByRole('button', { name: 'channels.menu.label' })[
    ['ada@example.test', '+43 1 234', 'Baker Street 1\n1010 Vienna'].indexOf(value)
  ]!
}

async function openAction(value: string, action: string) {
  const trigger = menuFor(value)
  fireEvent.keyDown(trigger, { key: 'ArrowDown' })
  fireEvent.click(await screen.findByRole('menuitem', { name: action }))
}

beforeEach(() => {
  vi.clearAllMocks()
  invalidate.mockResolvedValue(undefined)
  for (const write of Object.values(writes))
    write.mockResolvedValue({
      contact_id: contactId,
      record_version: 8,
      id: emailLink,
      state: 'added',
    })
})

describe('C-4 channel and address editing on the Data tab', () => {
  it('offers exactly the actions Core offers, and none where it offers none', async () => {
    renderCard()
    expect(screen.getByRole('button', { name: 'channels.add' })).toBeTruthy()
    expect(screen.getAllByRole('button', { name: 'channels.menu.label' })).toHaveLength(3)
    fireEvent.keyDown(menuFor('+43 1 234'), { key: 'ArrowDown' })
    const items = (await screen.findAllByRole('menuitem')).map((item) => item.textContent)
    expect(items).toEqual(['channels.menu.edit', 'channels.menu.primary', 'channels.menu.end'])
  })

  it('shows no add and no row menu where Core offers nothing, and says why', () => {
    renderCard({
      data: channels({
        actions: [],
        write_reason_code: 'contact_in_trash',
        channels: channels().channels.map((row) => ({ ...row, actions: [] })),
        postal_addresses: channels().postal_addresses.map((row) => ({ ...row, actions: [] })),
      }),
    })
    expect(screen.queryByRole('button', { name: 'channels.add' })).toBeNull()
    expect(screen.queryByRole('button', { name: 'channels.menu.label' })).toBeNull()
    expect(screen.getByText('channels.readOnly.contact_in_trash')).toBeTruthy()
  })

  it('adds an address with the contact version Core reported, then rereads instead of guessing', async () => {
    const { onChanged } = renderCard()
    fireEvent.keyDown(screen.getByRole('button', { name: 'channels.add' }), { key: 'ArrowDown' })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'channels.addType.email' }))
    const sheet = await screen.findByRole('dialog')
    fireEvent.change(within(sheet).getByLabelText('channels.form.value.email'), {
      target: { value: ' new@example.test ' },
    })
    fireEvent.change(within(sheet).getByLabelText('channels.form.label'), {
      target: { value: ' Private ' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'channels.form.save' }))
    await waitFor(() => expect(writes.addContactChannel).toHaveBeenCalled())
    expect(writes.addContactChannel).toHaveBeenCalledWith(contactId, {
      type: 'email',
      value_raw: 'new@example.test',
      label: 'Private',
      primary: false,
      expected_version: 7,
    })
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(invalidate).toHaveBeenCalled()
    expect(onChanged).toHaveBeenCalled()
  })

  it('keeps a refused form open with the reason, and offers the confirmation Core asks for', async () => {
    writes.addContactChannel.mockRejectedValueOnce(
      new ContactChannelWriteError(409, 'ADDRESS_SUPPRESSED', 'gone for good')
    )
    renderCard()
    fireEvent.keyDown(screen.getByRole('button', { name: 'channels.add' }), { key: 'ArrowDown' })
    fireEvent.click(await screen.findByRole('menuitem', { name: 'channels.addType.email' }))
    const sheet = await screen.findByRole('dialog')
    fireEvent.change(within(sheet).getByLabelText('channels.form.value.email'), {
      target: { value: 'new@example.test' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'channels.form.save' }))
    expect(await within(sheet).findByText('channels.errors.addressSuppressed')).toBeTruthy()
    // The form is still open with its draft, and nothing was added to the list.
    expect(
      (within(sheet).getByLabelText('channels.form.value.email') as HTMLInputElement).value
    ).toBe('new@example.test')
    expect(screen.queryByText('new@example.test')).toBeNull()
    writes.addContactChannel.mockResolvedValue({
      contact_id: contactId,
      record_version: 8,
      id: emailLink,
      state: 'added',
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'channels.confirmDeleted' }))
    await waitFor(() =>
      expect(writes.addContactChannel).toHaveBeenLastCalledWith(
        contactId,
        expect.objectContaining({ confirm_deleted_address: true })
      )
    )
  })

  it('points at the contact an address belongs to, and offers a reload when the record moved on', async () => {
    writes.endContactChannel.mockRejectedValueOnce(
      new ContactChannelWriteError(409, 'stale', 'changed')
    )
    renderCard()
    await openAction('ada@example.test', 'channels.menu.end')
    const dialog = await screen.findByRole('dialog')
    expect(within(dialog).getByText('channels.end.body')).toBeTruthy()
    fireEvent.click(within(dialog).getByRole('button', { name: 'channels.end.confirm' }))
    expect(await within(dialog).findByText('channels.errors.stale')).toBeTruthy()
    expect(within(dialog).getByRole('button', { name: 'channels.reload' })).toBeTruthy()
    expect(writes.endContactChannel).toHaveBeenCalledWith(contactId, emailLink, 7)
  })

  it('ends a value through Core and never deletes it behind the user’s back', async () => {
    renderCard()
    await openAction('+43 1 234', 'channels.menu.end')
    const dialog = await screen.findByRole('dialog')
    fireEvent.click(within(dialog).getByRole('button', { name: 'channels.end.confirm' }))
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
    expect(writes.endContactChannel).toHaveBeenCalledWith(contactId, phoneLink, 7)
    expect(writes.undoContactChannel).not.toHaveBeenCalled()
  })

  it('keeps ended values visible as history with the date they ended', () => {
    renderCard()
    fireEvent.click(screen.getByRole('button', { name: /channels.history.title/ }))
    expect(screen.getByText('old@example.test')).toBeTruthy()
    expect(screen.getByText('channels.history.endedAt')).toBeTruthy()
  })

  it('opens the edit form with the primary box already ticked when the row offers it', async () => {
    renderCard()
    await openAction('+43 1 234', 'channels.menu.primary')
    const sheet = await screen.findByRole('dialog')
    expect(
      (
        within(sheet).getByLabelText('channels.form.primary.phone') as HTMLInputElement
      ).getAttribute('data-state')
    ).toBe('checked')
    fireEvent.click(within(sheet).getByRole('button', { name: 'channels.form.save' }))
    await waitFor(() =>
      expect(writes.updateContactChannel).toHaveBeenCalledWith(contactId, phoneLink, {
        primary: true,
        expected_version: 7,
      })
    )
  })

  it('corrects an address as a new row and says the old one is kept', async () => {
    renderCard()
    await openAction('Baker Street 1\n1010 Vienna', 'channels.menu.edit')
    const sheet = await screen.findByRole('dialog')
    expect(within(sheet).getByText('channels.address.correctionNote')).toBeTruthy()
    fireEvent.change(within(sheet).getByLabelText('channels.address.line1'), {
      target: { value: 'Baker Street 2' },
    })
    fireEvent.click(within(sheet).getByRole('button', { name: 'channels.form.save' }))
    await waitFor(() =>
      expect(writes.updateContactAddress).toHaveBeenCalledWith(contactId, addressId, {
        line_1: 'Baker Street 2',
        line_2: null,
        postal_code: '1010',
        locality: 'Vienna',
        region: null,
        country_code: null,
        label: 'Home',
        expected_version: 7,
      })
    )
  })

  it('says it when the channel records cannot be read, instead of hiding the actions silently', () => {
    renderCard({ data: undefined, isError: true })
    expect(screen.getByText('channels.loadFailed')).toBeTruthy()
    expect(screen.queryByRole('button', { name: 'channels.add' })).toBeNull()
    // The values the detail read carries are still shown.
    expect(screen.getByText('ada@example.test')).toBeTruthy()
  })
})
