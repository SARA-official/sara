'use client'

import { useEffect } from 'react'
import { useRouter } from 'next/navigation'
import { useAuth } from '@/lib/supabase/auth-context'

/**
 * AuthGuard Component
 *
 * Client-side authentication guard that checks for a valid Supabase session.
 * Redirects unauthenticated users to /login.
 *
 * This wraps protected pages to ensure only authenticated users can access them.
 */

interface AuthGuardProps {
  children: React.ReactNode
  /** Optional request-authenticated server content; other callers stay silent while loading. */
  pendingContent?: React.ReactNode
}

export function AuthGuard({ children, pendingContent = null }: AuthGuardProps) {
  const router = useRouter()
  const { session, loading } = useAuth()

  useEffect(() => {
    if (!loading && !session) {
      router.replace('/login')
    }
  }, [loading, router, session])

  // Keep the surrounding AppShell mounted and silent for the normal sub-300ms session check.
  if (loading) {
    return <>{pendingContent}</>
  }

  // Don't render children if not authenticated
  if (!session) {
    return null
  }

  return <>{children}</>
}
