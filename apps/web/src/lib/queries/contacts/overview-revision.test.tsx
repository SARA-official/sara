import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { contactsV2Keys, useContactsV2Overview } from './index'

const mocks = vi.hoisted(() => ({ overview: vi.fn() }))

vi.mock('@/lib/api/contacts', async () => {
  const actual = await vi.importActual<typeof import('@/lib/api/contacts')>('@/lib/api/contacts')
  return { ...actual, getContactsV2Overview: mocks.overview }
})

const identity = { userId: 'user', activeTenantId: 'tenant' }
const id = '00000000-0000-4000-8000-000000000001'

function overview(revision: string, principal = 'user') {
  return {
    scope: {
      tenant_id: 'tenant',
      principal_id: principal,
      workspace_id: null,
      permission_revision: revision,
      account_ids: [],
    },
    data: { marker: revision },
  }
}

function mount() {
  const client = new QueryClient()
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  )
  return { client, ...renderHook(() => useContactsV2Overview(identity, id), { wrapper }) }
}

beforeEach(() => mocks.overview.mockReset())

describe('contact overview under a moved scope revision', () => {
  it('replaces the read instead of reporting changed permissions after an edit of the contact', async () => {
    // Core derives the revision from the contact's last change, so a label change moves it.
    mocks.overview.mockResolvedValueOnce(overview('before-label'))
    mocks.overview.mockResolvedValue(overview('after-label'))
    const { client, result } = mount()
    await waitFor(() => expect(result.current.read.data).toBeTruthy())
    const before = result.current.probe.data!
    await client.invalidateQueries({ queryKey: contactsV2Keys.overview(before as never, id) })
    await waitFor(() =>
      expect(result.current.read.data?.scope.permission_revision).toBe('after-label')
    )
    expect(result.current.read.error).toBeNull()
    expect(result.current.probe.data?.scope.permission_revision).toBe('after-label')
  })

  it('still refuses an answer for another principal', async () => {
    mocks.overview.mockResolvedValueOnce(overview('one'))
    mocks.overview.mockResolvedValue(overview('one', 'someone-else'))
    const { client, result } = mount()
    // React Query reports only fields that were read before they change.
    void result.current.read.error
    await waitFor(() => expect(result.current.read.data).toBeTruthy())
    await client.invalidateQueries({
      queryKey: contactsV2Keys.overview(result.current.probe.data as never, id),
    })
    await waitFor(() => expect(result.current.read.error).toBeTruthy())
  })
})
