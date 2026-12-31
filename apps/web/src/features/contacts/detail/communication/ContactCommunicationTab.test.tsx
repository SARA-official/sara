import { render } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'

vi.mock('next-intl', () => ({
  useTranslations: () => (key: string, values?: Record<string, unknown>) =>
    values ? `${key} ${JSON.stringify(values)}` : key,
}))

const hooks = vi.hoisted(() => ({ addresses: vi.fn(), props: null as null | Record<string, any> }))
vi.mock('@/lib/queries/contacts-communication', () => ({
  useCommunicationAddressOptions: hooks.addresses,
}))
vi.mock('@/lib/queries/contacts-relations', () => ({
  useMailboxAccountLabels: () => ({ data: [] }),
}))
vi.mock('./ContactCommunication', () => ({
  ContactCommunication: (props: Record<string, any>) => {
    hooks.props = props
    return null
  },
}))

import { ContactCommunicationTab } from './ContactCommunicationTab'

const read = {
  coverage: { quality: 'complete' },
  data: {
    id: '00000000-0000-4000-8000-000000000001',
    display_name: 'Jane Example',
    source_quality: 'complete',
    channels: [{ type: 'email', normalized_value: 'jane@example.test' }],
  },
} as unknown as ContactsV2DetailRead

function renderTab() {
  render(<ContactCommunicationTab read={read} identity={{ userId: 'u', activeTenantId: 't' }} />)
  return hooks.props!
}

describe('Communication tab address choices', () => {
  beforeEach(() => {
    hooks.props = null
  })

  it('offers the registered addresses with no note once every address has a contact_point', () => {
    hooks.addresses.mockReturnValue({
      isPending: false,
      isError: false,
      data: { options: [{ id: 'p1', label: 'jane@example.test' }], unfilterable: 0 },
    })
    const props = renderTab()
    expect(props.addresses).toEqual([{ id: 'p1', label: 'jane@example.test' }])
    expect(props.addressesNote).toBeUndefined()
    expect(props.addressesAside).toBeUndefined()
  })

  it('names how many addresses cannot be picked yet, beside the choices or instead of them', () => {
    hooks.addresses.mockReturnValue({
      isPending: false,
      isError: false,
      data: { options: [{ id: 'p1', label: 'jane@example.test' }], unfilterable: 2 },
    })
    expect(renderTab().addressesAside).toBe('comm.addressesSomeNotRegistered {"count":2}')
    hooks.addresses.mockReturnValue({
      isPending: false,
      isError: false,
      data: { options: [], unfilterable: 1 },
    })
    expect(renderTab().addressesNote).toBe('comm.addressesNotRegistered {"count":1}')
    hooks.addresses.mockReturnValue({
      isPending: false,
      isError: false,
      data: { options: [], unfilterable: 0 },
    })
    expect(renderTab().addressesNote).toBe('comm.addressesMismatch')
  })
})
