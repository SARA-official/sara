import { renderHook, waitFor } from '@testing-library/react'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ReactNode } from 'react'
import { describe, expect, it, vi } from 'vitest'
import type { ContactsV2DetailRead } from '@/lib/api/contacts'

const channels = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api/contacts-relations', () => ({ getContactChannels: channels }))

import { useCommunicationAddressOptions } from './contacts-communication'

const id = '00000000-0000-4000-8000-000000000001'

function read(emails: string[]): ContactsV2DetailRead {
  return {
    scope: {
      tenant_id: 'tenant',
      principal_id: 'user',
      workspace_id: null,
      permission_revision: 'unversioned',
      account_ids: [],
    },
    data: {
      id,
      channels: emails.map((value) => ({ type: 'email', normalized_value: value })),
    },
  } as unknown as ContactsV2DetailRead
}

function channel(value: string, pointId: string | null, extra: Record<string, unknown> = {}) {
  return {
    id: `link-${value}`,
    point_id: pointId,
    type: 'email',
    value_raw: value,
    value_norm: value,
    label: null,
    valid_to: null,
    ...extra,
  }
}

function wrapper({ children }: { children: ReactNode }) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } })
  return <QueryClientProvider client={client}>{children}</QueryClientProvider>
}

describe('communication address choices', () => {
  it('offers each current address that has a contact_point, and counts the ones that cannot be picked yet', async () => {
    channels.mockResolvedValue({
      contact_id: id,
      quality: 'complete',
      channels: [
        channel('a@example.test', 'p-a', { label: 'work' }),
        channel('b@example.test', null),
        channel('c@example.test', 'p-c', { valid_to: '2026-01-01' }),
        // Registered through another row: filterable after all.
        channel('d@example.test', null),
        channel('d@example.test', 'p-d'),
        { ...channel('+43123', 'p-phone'), type: 'phone' },
      ],
    })
    const { result } = renderHook(
      () =>
        useCommunicationAddressOptions(
          read(['a@example.test', 'b@example.test', 'c@example.test', 'd@example.test']),
          id
        ),
      { wrapper }
    )
    await waitFor(() => expect(result.current.data).toBeDefined())
    expect(result.current.data).toEqual({
      options: [
        { id: 'p-a', label: 'a@example.test (work)' },
        { id: 'p-d', label: 'd@example.test' },
      ],
      unfilterable: 1,
      quality: 'complete',
    })
  })

  it('refuses a channel read that belongs to another contact', async () => {
    channels.mockResolvedValue({
      contact_id: '00000000-0000-4000-8000-000000000999',
      quality: 'complete',
      channels: [],
    })
    const { result } = renderHook(() => useCommunicationAddressOptions(read([]), id), { wrapper })
    await waitFor(() => expect(result.current.isError).toBe(true))
  })
})
