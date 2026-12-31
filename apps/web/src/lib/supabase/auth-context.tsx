'use client'

/**
 * Real Auth Context Provider
 *
 * Uses real Supabase authentication - no mocking.
 * Tenant context comes from authenticated user metadata.
 */

import { createContext, useContext, useState, useCallback, useMemo, useEffect } from 'react'
import { User, Session, AuthChangeEvent } from '@supabase/supabase-js'
import { supabase } from './client'
import { getApiBaseUrl } from '../api-config'
import { SESSION_ENDED_EVENT } from '../api/read-retry'
import { getAuthenticatedSession } from '../auth-utils'
import { setActivityPerson } from '../activity'
import { leaveRestoredPageWhenSignedOut, leaveSignedOut, noteSignOutHere } from './signed-out'

interface AuthContextType {
  user: User | null
  session: Session | null
  loading: boolean
  signIn: (email: string, password: string) => Promise<void>
  signUp: (
    email: string,
    password: string,
    input: { invitationToken: string; uiLocale?: string; metadata?: Record<string, any> }
  ) => Promise<void>
  signOut: () => Promise<void>
  resetPassword: (email: string) => Promise<void>
}

// Exported so a narrow, non-throwing reader (e.g. the calendar's query-cache scoping in
// `components/calendar/calendar-queries.ts`) can use `useContext` directly instead of `useAuth`,
// which throws outside an `AuthProvider`.
export const AuthContext = createContext<AuthContextType | undefined>(undefined)

type InitialSessionLoad = { session: Session | null; error: unknown }
// Begin browser auth lookup before AuthProvider's passive effects so auth-gated route work can overlap hydration.

const initialSessionLoad: Promise<InitialSessionLoad> | null =
  typeof window === 'undefined'
    ? null
    : (() => {
        try {
          return supabase().auth.getSession().then(
            ({ data, error }) => ({ session: error ? null : data.session, error }),
            (error: unknown) => ({ session: null, error })
          )
        } catch (error) {
          return Promise.resolve({ session: null, error })
        }
      })()

/**
 * A guest works with the data of the user he acts for, so "is this mine?" means that user. Core
 * decides for itself; this only keeps the screens in step. The session stays the guest's own.
 */
function asDataUser(user: User): User {
  const actsFor: unknown = user.app_metadata?.acts_for
  return typeof actsFor === 'string' ? { ...user, id: actsFor } : user
}

export function AuthProvider({ children }: { children: React.ReactNode }) {
  const [user, setUser] = useState<User | null>(null)
  const [session, setSession] = useState<Session | null>(null)
  const [loading, setLoading] = useState(true)

  const applySession = useCallback(
    (event: AuthChangeEvent | 'INITIAL_LOAD', nextSession: Session | null) => {
      setSession(nextSession)
      if (nextSession) setActivityPerson(nextSession.user.id)

      if (!nextSession) {
        setUser(null)
        setLoading(false)
        return
      }

      const nextUser = asDataUser(nextSession.user)
      setUser((currentUser) => {
        // Supabase also emits SIGNED_IN on tab focus, with a fresh object for the same user.
        // Keep identity-scoped consumers stable while still publishing the current session above.
        if (
          (event === 'TOKEN_REFRESHED' || event === 'SIGNED_IN') &&
          currentUser?.id === nextUser.id
        ) {
          return currentUser
        }
        return nextUser
      })
      setLoading(false)
    },
    []
  )

  useEffect(() => {
    const client = supabase()
    let receivedAuthChange = false
    const {
      data: { subscription },
    } = client.auth.onAuthStateChange((event: AuthChangeEvent, nextSession: Session | null) => {
      receivedAuthChange = true
      applySession(event, nextSession)
      if (event === 'SIGNED_OUT') void leaveSignedOut()
    })

    const loadSessionNow = () =>
      client.auth
        .getSession()
        .then(({ data: { session: initialSession } }: { data: { session: Session | null } }) => {
          if (!receivedAuthChange) applySession('INITIAL_LOAD', initialSession)
        })
        .catch((error: unknown) => {
          if (receivedAuthChange) return
          console.error('Initial auth session load failed:', error)
          applySession('INITIAL_LOAD', null)
        })

    if (initialSessionLoad) {
      void initialSessionLoad.then(({ session: initialSession, error }) => {
        if (receivedAuthChange) return
        // The early, pre-hydration lookup can lose the auth lock to the client's own initialisation
        // (AbortError: "signal is aborted without reason"). That is not a signed-out user: ask again
        // through the normal path instead of publishing a null session.
        if (error) {
          void loadSessionNow()
          return
        }
        applySession('INITIAL_LOAD', initialSession)
      })
    } else {
      void loadSessionNow()
    }

    return () => subscription.unsubscribe()
  }, [applySession, initialSessionLoad])

  useEffect(() => {
    // Auth has the last word: it refuses to renew an ended session, and that signs this browser out.
    // A late answer to an old token then does no harm to a new sign-in.
    let asking = false
    const askAuth = () => {
      if (asking) return
      asking = true
      void getAuthenticatedSession({ forceRefresh: true }).catch(() => null)
        .finally(() => setTimeout(() => { asking = false }, 5_000))
    }
    window.addEventListener(SESSION_ENDED_EVENT, askAuth)
    window.addEventListener('pageshow', leaveRestoredPageWhenSignedOut)
    return () => {
      window.removeEventListener(SESSION_ENDED_EVENT, askAuth)
      window.removeEventListener('pageshow', leaveRestoredPageWhenSignedOut)
    }
  }, [])

  const signIn = useCallback(
    async (email: string, password: string) => {
      setLoading(true)
      try {
        const client = supabase()
        const { data, error } = await client.auth.signInWithPassword({
          email,
          password,
        })

        if (error) throw error

        if (!data.user || !data.session) {
          throw new Error('Login failed - no session returned')
        }

        // Supabase returns the authoritative signed-in session before its listener is guaranteed
        // to run. Publish that same session now so a caller can navigate as soon as signIn resolves;
        // the listener remains the owner of later refresh and sign-out events.
        noteSignOutHere(false)
        applySession('SIGNED_IN', data.session)
      } catch (error) {
        console.error('Sign in error:', error)
        throw error
      } finally {
        setLoading(false)
      }
    },
    [applySession]
  )

  const signUp = useCallback(
    async (
      email: string,
      password: string,
      input: { invitationToken: string; uiLocale?: string; metadata?: Record<string, any> }
    ) => {
      setLoading(true)
      try {
        const response = await fetch(`${getApiBaseUrl()}/api/auth/register`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            email,
            password,
            invitation_token: input.invitationToken,
            ui_locale: input.uiLocale,
            metadata: input.metadata || {},
          }),
        })

        const data = await response.json().catch(() => null)

        if (!response.ok) {
          throw new Error(data?.error || 'Signup failed')
        }

        if (data?.status !== 'success') {
          throw new Error('Signup failed')
        }
      } catch (error) {
        console.error('Sign up error:', error)
        throw error
      } finally {
        setLoading(false)
      }
    },
    []
  )

  /** Ends the session of this browser only. Its tabs then leave through the SIGNED_OUT event. */
  const signOut = useCallback(async () => {
    noteSignOutHere(true)
    const { error } = await supabase().auth.signOut({ scope: 'local' })
    if (error) {
      noteSignOutHere(false)
      throw error
    }
  }, [])

  const resetPassword = useCallback(async (email: string) => {
    setLoading(true)
    try {
      const client = supabase()
      const { error } = await client.auth.resetPasswordForEmail(email, {
        // Not below /auth: the gateway sends everything there to Supabase Auth.
        redirectTo: `${window.location.origin}/reset-password`,
      })

      if (error) throw error
    } catch (error) {
      console.error('Reset password error:', error)
      throw error
    } finally {
      setLoading(false)
    }
  }, [])

  const value = useMemo(
    () => ({
      user,
      session,
      loading,
      signIn,
      signUp,
      signOut,
      resetPassword,
    }),
    [user, session, loading, signIn, signUp, signOut, resetPassword]
  )

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>
}

export function useAuth() {
  const context = useContext(AuthContext)
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider')
  }
  return context
}

/**
 * Helper to get tenant ID from user metadata
 * Throws when tenant metadata is missing.
 */
export function getTenantId(user: User | null): string {
  const candidates = [
    user?.user_metadata?.tenant_id,
    user?.app_metadata?.tenant_id,
    (user as any)?.raw_user_meta_data?.tenant_id,
    (user as any)?.raw_app_meta_data?.tenant_id,
  ]

  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate
    }
  }

  throw new Error('Tenant context missing in authenticated user metadata.')
}
