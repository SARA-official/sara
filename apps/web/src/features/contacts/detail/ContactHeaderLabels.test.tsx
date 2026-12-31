import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { NextIntlClientProvider } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { catalogue } from '@/features/contacts/__tests__/catalogue'
import { ContactHeaderLabels } from './ContactHeaderLabels'

const enCrm = catalogue('crm')

const mocks = vi.hoisted(() => ({ membership: vi.fn() }))

vi.mock('@/lib/api/contacts', () => ({
  setContactsV2LabelMembership: mocks.membership,
  ContactsV2HttpError: class ContactsV2HttpError extends Error {
    constructor(
      public readonly status: number,
      public readonly code: string | null = null
    ) {
      super(String(status))
    }
  },
}))
vi.mock('../list/ContactsRail', () => ({ LABEL_SWATCH: { slate: 'gray', amber: 'orange' } }))
vi.mock('../labels/ContactLabelsEditor', () => ({
  ContactLabelsEditor: () => <div data-testid="label-picker" />,
}))

const contactId = '00000000-0000-4000-8000-000000000001'
const LABELS = [
  { id: 'l-vip', name: 'VIP', color_key: 'amber', archived_at: null },
  { id: 'l-old', name: 'Old', color_key: 'red', archived_at: '2026-09-01T00:00:00.000Z' },
]

function mount(labels = LABELS, canWrite = true, onChanged = vi.fn()) {
  const view = render(
    <NextIntlClientProvider locale="en" messages={{ crm: enCrm }}>
      <ContactHeaderLabels
        contactId={contactId}
        labels={labels}
        identity={{ userId: 'user', activeTenantId: 'tenant' }}
        canWrite={canWrite}
        onChanged={onChanged}
      />
    </NextIntlClientProvider>
  )
  return { ...view, onChanged }
}

beforeEach(() => mocks.membership.mockReset())

describe('contact head labels', () => {
  it('shows one chip per label, an archived one marked, and the way to change them', () => {
    mount()
    const list = screen.getByRole('list', { name: 'Labels for this contact' })
    expect(list).toHaveTextContent('VIP')
    expect(list).toHaveTextContent('Old (archived)')
    expect(screen.getByRole('button', { name: "Change this contact's labels" })).toHaveTextContent(
      'Label'
    )
  })

  it('shows only the quiet "+ Label" when the contact has no labels', () => {
    mount([])
    expect(screen.queryByRole('list')).not.toBeInTheDocument()
    expect(screen.getByRole('button', { name: "Change this contact's labels" })).toBeInTheDocument()
  })

  it('opens the picker in place', async () => {
    mount()
    fireEvent.click(screen.getByRole('button', { name: "Change this contact's labels" }))
    expect(await screen.findByTestId('label-picker')).toBeInTheDocument()
  })

  it('removes a label from its chip through Core and reads the contact again', async () => {
    mocks.membership.mockResolvedValue({})
    const { onChanged } = mount()
    fireEvent.click(screen.getByRole('button', { name: 'Remove label “VIP”' }))
    await waitFor(() => expect(mocks.membership).toHaveBeenCalledWith(contactId, 'l-vip', false))
    await waitFor(() => expect(onChanged).toHaveBeenCalled())
  })

  it('says why when Core refuses the removal', async () => {
    const { ContactsV2HttpError } = await import('@/lib/api/contacts')
    mocks.membership.mockRejectedValueOnce(new ContactsV2HttpError(403))
    mount()
    fireEvent.click(screen.getByRole('button', { name: 'Remove label “VIP”' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(
      "Your role in this workspace can't change labels."
    )
  })

  it('shows the chips read-only without a writing role', () => {
    mount(LABELS, false)
    expect(screen.getByRole('list')).toHaveTextContent('VIP')
    expect(screen.queryByRole('button')).not.toBeInTheDocument()
  })

  it('renders nothing for a reader when there are no labels', () => {
    const { container } = mount([], false)
    expect(container).toBeEmptyDOMElement()
  })
})
