import { act, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { useEffect } from 'react'
import type { AuthChangeEvent, Session, User } from '@supabase/supabase-js'

import { AuthProvider, useAuth } from './auth-context'

const auth = vi.hoisted(() => ({
  getSession: vi.fn().mockResolvedValue({ data: { session: null }, error: null }),
  onAuthStateChange: vi.fn(),
  signInWithPassword: vi.fn(),
  signOut: vi.fn(),
}))

vi.mock('./client', () => ({ supabase: () => ({ auth }) }))

function AuthProbe() {
  const state = useAuth()
  return (
    <>
      <output data-testid="session">{state.session?.access_token ?? 'none'}</output>
      <output data-testid="user">{state.user?.id ?? 'none'}</output>
      <button type="button" onClick={() => void state.signIn('sara@example.com', 'password')}>
        Sign in
      </button>
      <button type="button" onClick={() => void state.signOut().catch(() => undefined)}>
        Sign out
      </button>
    </>
  )
}

describe('AuthProvider', () => {
  it('keeps same-user focus events stable while updating tokens and honoring user changes', async () => {
    let listener!: (event: AuthChangeEvent, session: Session | null) => void
    auth.onAuthStateChange.mockImplementation((callback) => {
      listener = callback
      return { data: { subscription: { unsubscribe: vi.fn() } } }
    })
    const identities = vi.fn()
    function IdentityProbe() {
      const { user, session } = useAuth()
      useEffect(() => {
        identities(user)
      }, [user])
      return <output data-testid="focus-token">{session?.access_token ?? 'none'}</output>
    }
    const sessionFor = (id: string, token: string) =>
      ({ user: { id }, access_token: token }) as Session
    render(
      <AuthProvider>
        <IdentityProbe />
      </AuthProvider>
    )
    await act(async () => {})
    const initial = sessionFor('user-1', 'initial-token')
    await act(async () => listener('SIGNED_IN', initial))
    identities.mockClear()

    for (let index = 0; index < 10; index++) {
      await act(async () => listener('SIGNED_IN', sessionFor('user-1', `focus-${index}`)))
    }
    await act(async () => listener('TOKEN_REFRESHED', sessionFor('user-1', 'refreshed-token')))
    expect(identities).not.toHaveBeenCalled()
    expect(screen.getByTestId('focus-token')).toHaveTextContent('refreshed-token')

    const updated = {
      ...initial,
      user: { ...initial.user, user_metadata: { name: 'Updated' } } as User,
    }
    await act(async () => listener('USER_UPDATED', updated))
    expect(identities).toHaveBeenLastCalledWith(updated.user)
    const nextUser = sessionFor('user-2', 'next-user-token')
    await act(async () => listener('SIGNED_IN', nextUser))
    expect(identities).toHaveBeenLastCalledWith(nextUser.user)
    await act(async () => listener('SIGNED_OUT', null))
    expect(identities).toHaveBeenLastCalledWith(null)
    expect(screen.getByTestId('focus-token')).toHaveTextContent('none')
  })

  it('starts the initial session read before rendering authenticated children', async () => {
    auth.getSession.mockResolvedValue({ data: { session: null } })
    auth.onAuthStateChange.mockReturnValue({
      data: { subscription: { unsubscribe: vi.fn() } },
    })
    let callsWhenChildRendered = 0

    function Child() {
      callsWhenChildRendered = auth.getSession.mock.calls.length
      return null
    }

    await act(async () => {
      render(
        <AuthProvider>
          <Child />
        </AuthProvider>
      )
    })

    expect(callsWhenChildRendered).toBeGreaterThan(0)
  })

  it('publishes the returned session before a delayed auth listener fires', async () => {
    let listener: ((event: string, session: unknown) => void) | undefined
    auth.getSession.mockResolvedValue({ data: { session: null } })
    auth.onAuthStateChange.mockImplementation((callback) => {
      listener = callback
      return { data: { subscription: { unsubscribe: vi.fn() } } }
    })
    const session = { access_token: 'candidate-token', user: { id: 'northstar-user' } }
    auth.signInWithPassword.mockResolvedValue({
      data: { user: session.user, session },
      error: null,
    })

    render(
      <AuthProvider>
        <AuthProbe />
      </AuthProvider>
    )
    await waitFor(() => expect(screen.getByTestId('session')).toHaveTextContent('none'))

    await act(async () => screen.getByRole('button', { name: 'Sign in' }).click())

    expect(listener).toBeTypeOf('function')
    expect(screen.getByTestId('session')).toHaveTextContent('candidate-token')
    expect(screen.getByTestId('user')).toHaveTextContent('northstar-user')
  })

  it('signs out this browser only, and notes for its other tabs that somebody asked for it', async () => {
    auth.getSession.mockResolvedValue({ data: { session: null } })
    auth.onAuthStateChange.mockReturnValue({ data: { subscription: { unsubscribe: vi.fn() } } })
    render(<AuthProvider><AuthProbe /></AuthProvider>)
    const press = () => act(async () => screen.getByRole('button', { name: 'Sign out' }).click())

    auth.signOut.mockResolvedValueOnce({ error: new Error('offline') })
    await press()
    expect(localStorage.getItem('sara.signed-out-here')).toBeNull()

    auth.signOut.mockResolvedValueOnce({ error: null })
    await press()
    expect(auth.signOut).toHaveBeenLastCalledWith({ scope: 'local' })
    expect(localStorage.getItem('sara.signed-out-here')).not.toBeNull()
    localStorage.clear()
  })
})
