import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { act, render, screen, waitFor } from '@testing-library/react'
import type { User } from '@supabase/supabase-js'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import {
  CurrentUserProfileContext,
  currentUserProfileQueryKeys,
  publishCurrentUserProfile,
  useCurrentUserAvatarUrl,
  useCurrentUserProfileQuery,
  type CurrentUserProfile,
} from './current-user-profile'

const state = vi.hoisted(() => ({ authFetch: vi.fn() }))

vi.mock('./auth-utils', () => ({ authFetch: state.authFetch }))
vi.mock('./api-config', () => ({ getApiBaseUrl: () => '' }))
vi.mock('./supabase/auth-context', () => ({
  getTenantId: (user: User | null) => {
    const tenantId = user?.user_metadata?.tenant_id
    if (typeof tenantId !== 'string' || !tenantId) throw new Error('tenant missing')
    return tenantId
  },
}))

const USER_ONE_ID = '11111111-1111-4111-8111-111111111111'
const USER_TWO_ID = '22222222-2222-4222-8222-222222222222'

function user(id: string, tenantId: string): User {
  return { id, user_metadata: { tenant_id: tenantId }, app_metadata: {} } as unknown as User
}

function ProfileOwner({ currentUser }: { currentUser: User }) {
  const profile = useCurrentUserProfileQuery(currentUser).data ?? null
  return (
    <CurrentUserProfileContext.Provider value={profile}>
      <AvatarProbe currentUser={currentUser} />
    </CurrentUserProfileContext.Provider>
  )
}

function AvatarProbe({ currentUser }: { currentUser: User }) {
  const avatarUrl = useCurrentUserAvatarUrl(currentUser)
  return <output data-testid="avatar-url">{avatarUrl ?? 'fallback'}</output>
}

class ControlledImage {
  static decodes: Array<{ src: string; resolve: () => void }> = []

  decoding = 'auto'
  src = ''

  decode(): Promise<void> {
    return new Promise((resolve) => {
      ControlledImage.decodes.push({ src: this.src, resolve })
    })
  }
}

describe('current-user profile query and avatar readiness', () => {
  beforeEach(() => {
    state.authFetch.mockReset()
    ControlledImage.decodes = []
    vi.stubGlobal('Image', ControlledImage)
  })

  it('retains one tenant/user profile request across internal remounts', async () => {
    const currentUser = user(USER_ONE_ID, 'tenant-one')
    state.authFetch.mockResolvedValue(
      new Response(JSON.stringify({ data: { first_name: 'Sara' } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    )
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    const view = render(
      <QueryClientProvider client={queryClient}>
        <ProfileOwner currentUser={currentUser} />
      </QueryClientProvider>
    )

    await waitFor(() => expect(state.authFetch).toHaveBeenCalledTimes(1))
    expect(
      queryClient.getQueryData(
        currentUserProfileQueryKeys.subject({ tenantId: 'tenant-one', userId: USER_ONE_ID })
      )
    ).toEqual({ first_name: 'Sara' })

    view.unmount()
    render(
      <QueryClientProvider client={queryClient}>
        <ProfileOwner currentUser={currentUser} />
      </QueryClientProvider>
    )
    await waitFor(() => expect(state.authFetch).toHaveBeenCalledTimes(1))
  })

  it('partitions retained rows by tenant and user, and writes only the active subject', async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } })
    state.authFetch
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: { first_name: 'Tenant one' } }), { status: 200 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: { first_name: 'Tenant two' } }), { status: 200 })
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ data: { first_name: 'User two' } }), { status: 200 })
      )
    const firstUser = user(USER_ONE_ID, 'tenant-one')
    const view = render(
      <QueryClientProvider client={queryClient}>
        <ProfileOwner currentUser={firstUser} />
      </QueryClientProvider>
    )
    await waitFor(() => expect(state.authFetch).toHaveBeenCalledTimes(1))

    view.rerender(
      <QueryClientProvider client={queryClient}>
        <ProfileOwner currentUser={user(USER_ONE_ID, 'tenant-two')} />
      </QueryClientProvider>
    )
    await waitFor(() => expect(state.authFetch).toHaveBeenCalledTimes(2))

    act(() => publishCurrentUserProfile({ first_name: 'Updated tenant two' }))
    expect(
      queryClient.getQueryData(
        currentUserProfileQueryKeys.subject({ tenantId: 'tenant-one', userId: USER_ONE_ID })
      )
    ).toEqual({ first_name: 'Tenant one' })
    expect(
      queryClient.getQueryData(
        currentUserProfileQueryKeys.subject({ tenantId: 'tenant-two', userId: USER_ONE_ID })
      )
    ).toEqual({ first_name: 'Updated tenant two' })

    view.rerender(
      <QueryClientProvider client={queryClient}>
        <ProfileOwner currentUser={user(USER_TWO_ID, 'tenant-two')} />
      </QueryClientProvider>
    )
    await waitFor(() => expect(state.authFetch).toHaveBeenCalledTimes(3))
  })

  it('shows fallback until decode and invalidates readiness by tenant and avatar version', async () => {
    const profile = (version: number): CurrentUserProfile => ({
      avatar_url: `/avatar/user/${USER_ONE_ID}?v=${version}`,
    })
    const tenantOneUser = user(USER_ONE_ID, 'tenant-avatar-one')
    const view = render(
      <CurrentUserProfileContext.Provider value={profile(101)}>
        <AvatarProbe currentUser={tenantOneUser} />
      </CurrentUserProfileContext.Provider>
    )

    expect(screen.getByTestId('avatar-url')).toHaveTextContent('fallback')
    await waitFor(() => expect(ControlledImage.decodes).toHaveLength(1))
    expect(ControlledImage.decodes[0]?.src).toBe(`/avatar/user/${USER_ONE_ID}?v=101`)
    await act(async () => ControlledImage.decodes[0]?.resolve())
    expect(screen.getByTestId('avatar-url')).toHaveTextContent(`/avatar/user/${USER_ONE_ID}?v=101`)

    view.rerender(
      <CurrentUserProfileContext.Provider value={profile(102)}>
        <AvatarProbe currentUser={tenantOneUser} />
      </CurrentUserProfileContext.Provider>
    )
    expect(screen.getByTestId('avatar-url')).toHaveTextContent('fallback')
    await waitFor(() => expect(ControlledImage.decodes).toHaveLength(2))
    await act(async () => ControlledImage.decodes[1]?.resolve())
    expect(screen.getByTestId('avatar-url')).toHaveTextContent(`/avatar/user/${USER_ONE_ID}?v=102`)

    view.rerender(
      <CurrentUserProfileContext.Provider value={profile(102)}>
        <AvatarProbe currentUser={user(USER_ONE_ID, 'tenant-avatar-two')} />
      </CurrentUserProfileContext.Provider>
    )
    expect(screen.getByTestId('avatar-url')).toHaveTextContent('fallback')
    await waitFor(() => expect(ControlledImage.decodes).toHaveLength(3))
  })
})
