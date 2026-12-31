import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi, beforeAll } from 'vitest'
import { ContactLabelsEditor } from '../ContactLabelsEditor'
import { catalogue } from '@/features/contacts/__tests__/catalogue'

// The canonical slider and search list measure themselves; jsdom has no ResizeObserver.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}
beforeAll(() => vi.stubGlobal('ResizeObserver', ResizeObserverStub))

const enCrm = catalogue('crm')

const mocks = vi.hoisted(() => ({
  membership: vi.fn(),
  create: vi.fn(),
  invalidatePersonal: vi.fn(),
  catalogue: [] as Array<Record<string, unknown>>,
}))

vi.mock('@/lib/api/contacts', () => ({
  setContactsV2LabelMembership: mocks.membership,
  createContactsV2Label: mocks.create,
  ContactsV2HttpError: class ContactsV2HttpError extends Error {
    constructor(
      public readonly status: number,
      public readonly code: string | null = null
    ) {
      super(String(status))
    }
  },
}))
const CATALOGUE = [
  { id: 'l-vip', name: 'VIP', color_key: 'amber', sort_order: 0, archived_at: null, version: 1 },
  { id: 'l-press', name: 'Press', color_key: 'blue', sort_order: 1, archived_at: null, version: 1 },
  {
    id: 'l-old',
    name: 'Old',
    color_key: 'red',
    sort_order: 2,
    archived_at: '2026-09-01T00:00:00.000Z',
    version: 2,
  },
]

vi.mock('@/lib/queries/contacts', () => ({
  invalidateContactsV2Personal: mocks.invalidatePersonal,
  useContactsV2Labels: () => ({
    isPending: false,
    error: null,
    refetch: vi.fn(),
    data: mocks.catalogue,
  }),
}))

const contactId = '00000000-0000-4000-8000-000000000001'

const ASSIGNED = [
  { id: 'l-vip', name: 'VIP', color_key: 'amber', archived_at: null },
  { id: 'l-old', name: 'Old', color_key: 'red', archived_at: '2026-09-01T00:00:00.000Z' },
]

function mount(canWrite = true, onChanged = vi.fn(), assigned = ASSIGNED) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <NextIntlClientProvider locale="en" messages={{ crm: enCrm }}>
        <ContactLabelsEditor
          contactId={contactId}
          assigned={assigned}
          identity={{ userId: 'user', activeTenantId: 'tenant' }}
          canWrite={canWrite}
          onChanged={onChanged}
        />
      </NextIntlClientProvider>
    </QueryClientProvider>
  )
  return onChanged
}

beforeEach(() => {
  mocks.membership.mockReset()
  mocks.create.mockReset()
  mocks.invalidatePersonal.mockReset()
  mocks.catalogue = CATALOGUE
})

describe('C029 per-contact label assignment', () => {
  it('assigns and removes a label through Core and reads the contact again', async () => {
    mocks.membership.mockResolvedValue({})
    const onChanged = mount()
    expect(screen.getByRole('checkbox', { name: 'VIP, amber' })).toBeChecked()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Press, blue' }))
    await waitFor(() => expect(mocks.membership).toHaveBeenCalledWith(contactId, 'l-press', true))
    await waitFor(() => expect(onChanged).toHaveBeenCalled())
    fireEvent.click(screen.getByRole('checkbox', { name: 'VIP, amber' }))
    await waitFor(() =>
      expect(mocks.membership).toHaveBeenLastCalledWith(contactId, 'l-vip', false)
    )
  })

  it('keeps an archived label removable but never assigns it again', () => {
    mount()
    const archived = screen.getByRole('checkbox', { name: 'Old (archived), red' })
    expect(archived).toBeChecked()
    fireEvent.click(archived)
    expect(mocks.membership).toHaveBeenCalledWith(contactId, 'l-old', false)
  })

  it('restores the box and says why when Core refuses the change', async () => {
    const { ContactsV2HttpError } = await import('@/lib/api/contacts')
    mocks.membership.mockRejectedValueOnce(new ContactsV2HttpError(409, 'contact_in_trash'))
    mount()
    fireEvent.click(screen.getByRole('checkbox', { name: 'Press, blue' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'This contact is in the trash. Restore it before you change its labels.'
    )
    expect(screen.getByRole('checkbox', { name: 'Press, blue' })).not.toBeChecked()
  })

  it('shows the labels read-only without a writing role', () => {
    mount(false)
    expect(
      screen.getByText("You can see this contact's labels but not change them.")
    ).toBeInTheDocument()
    expect(screen.getByRole('checkbox', { name: 'VIP, amber' })).toBeDisabled()
    expect(screen.queryByRole('button', { name: 'Create new label' })).not.toBeInTheDocument()
  })

  it('creates a label in the picker and gives it to this contact at once', async () => {
    mocks.create.mockResolvedValue({
      id: 'l-new',
      name: 'Partner',
      color_key: 'green',
      sort_order: 3,
      archived_at: null,
      version: 1,
    })
    mocks.membership.mockResolvedValue({})
    const onChanged = mount()
    fireEvent.click(screen.getByRole('button', { name: 'Create new label' }))
    fireEvent.change(screen.getByLabelText('Label name'), { target: { value: ' Partner ' } })
    fireEvent.click(screen.getByRole('radio', { name: 'green' }))
    fireEvent.click(screen.getByRole('button', { name: 'Create and assign' }))
    await waitFor(() =>
      expect(mocks.create).toHaveBeenCalledWith({
        name: 'Partner',
        color_key: 'green',
        sort_order: 3,
      })
    )
    await waitFor(() => expect(mocks.membership).toHaveBeenCalledWith(contactId, 'l-new', true))
    expect(mocks.invalidatePersonal).toHaveBeenCalledWith(
      expect.anything(),
      { userId: 'user', activeTenantId: 'tenant' },
      'labels'
    )
    await waitFor(() => expect(onChanged).toHaveBeenCalled())
  })

  it('says the name is taken and offers the label that has it', async () => {
    const { ContactsV2HttpError } = await import('@/lib/api/contacts')
    mocks.create.mockRejectedValueOnce(new ContactsV2HttpError(409, 'name_conflict'))
    mocks.membership.mockResolvedValue({})
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Create new label' }))
    fireEvent.change(screen.getByLabelText('Label name'), { target: { value: 'press' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create and assign' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'A label with this name already exists. Choose another name.'
    )
    fireEvent.click(screen.getByRole('button', { name: 'Assign the existing label “Press”' }))
    await waitFor(() => expect(mocks.membership).toHaveBeenCalledWith(contactId, 'l-press', true))
  })

  it('says so when the label was created but the contact did not get it', async () => {
    const { ContactsV2HttpError } = await import('@/lib/api/contacts')
    mocks.create.mockResolvedValue({
      id: 'l-new',
      name: 'Partner',
      color_key: 'slate',
      sort_order: 3,
      archived_at: null,
      version: 1,
    })
    mocks.membership.mockRejectedValueOnce(new ContactsV2HttpError(409, 'contact_in_trash'))
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Create new label' }))
    fireEvent.change(screen.getByLabelText('Label name'), { target: { value: 'Partner' } })
    fireEvent.click(screen.getByRole('button', { name: 'Create and assign' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      'The label “Partner” was created but not given to this contact. This contact is in the trash.'
    )
  })

  it('opens on the form for the first label when the workspace has none', () => {
    mocks.catalogue = []
    mount(true, vi.fn(), [])
    expect(screen.getByLabelText('Label name')).toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Cancel' })).not.toBeInTheDocument()
  })
})
