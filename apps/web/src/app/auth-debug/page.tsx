'use client'

import { useEffect, useState } from 'react'
import { CodeBlock, PageHeader, PanelCard, Skeleton } from '@/design-system'
import { supabase } from '@/lib/supabase/client'

import styles from './auth-debug.module.css'

const isProduction = process.env.NODE_ENV === 'production'

export default function AuthDebugPage() {
  const [debugInfo, setDebugInfo] = useState<any>(null)
  const [loading, setLoading] = useState(true)

  useEffect(() => {
    if (isProduction) {
      setLoading(false)
      return
    }

    async function checkAuth() {
      const info: any = {
        timestamp: new Date().toISOString(),
      }

      // Check if supabase client exists
      info.supabaseClientExists = !!supabase()
      info.supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL

      if (info.supabaseClientExists) {
        const client = supabase()

        // Get session
        const {
          data: { session },
          error: sessionError,
        } = await client.auth.getSession()

        info.sessionExists = !!session
        info.sessionError = sessionError?.message

        if (session) {
          info.hasAccessToken = !!session.access_token
          info.tokenLength = session.access_token?.length || 0

          // Decode JWT
          try {
            const parts = session.access_token.split('.')
            if (parts.length === 3) {
              const payload = JSON.parse(atob(parts[1]))
              info.jwtIssuer = payload.iss
              info.jwtSubject = payload.sub
              info.jwtExpires = new Date(payload.exp * 1000).toISOString()
            }
          } catch (e) {
            info.jwtDecodeError = (e as Error).message
          }

          info.user = {
            id: session.user?.id,
            email: session.user?.email,
          }
        }

        // Try to get user
        const {
          data: { user },
          error: userError,
        } = await client.auth.getUser()
        info.getUserWorks = !!user
        info.getUserError = userError?.message
      }

      // Check cookies
      info.cookieNames = document.cookie
        .split(';')
        .map((c) => c.trim().split('=')[0])
        .filter(Boolean)

      // Check localStorage
      info.localStorageKeys = Object.keys(localStorage)

      // Test API call (needs to be inside the same scope where session is available)
      if (info.supabaseClientExists) {
        const client = supabase()
        const {
          data: { session },
        } = await client.auth.getSession()

        try {
          const response = await fetch('/api/integrations/status', {
            method: 'GET',
            headers: {
              'Content-Type': 'application/json',
              ...(session?.access_token ? { Authorization: `Bearer ${session.access_token}` } : {}),
            },
          })

          info.apiCall = {
            status: response.status,
            statusText: response.statusText,
            ok: response.ok,
          }

          const text = await response.text()
          info.apiCall.response = text.substring(0, 200)
        } catch (e) {
          info.apiCallError = (e as Error).message
        }
      }

      setDebugInfo(info)
      setLoading(false)
    }

    checkAuth()
  }, [])

  if (isProduction) {
    return (
      <div className={styles.page}>
        <PageHeader
          title="Auth Debug Unavailable"
          description="This diagnostic page is disabled in production because it exposes authentication state."
        />
      </div>
    )
  }

  return (
    <div className={styles.page}>
      <PageHeader title="Auth Debug Info" />
      <PanelCard size="lg" title="Supabase Config">
        {loading ? (
          <div role="status" aria-label="Loading debug info">
            <Skeleton size="lg" />
          </div>
        ) : (
          <CodeBlock label="Supabase Config">{JSON.stringify(debugInfo, null, 2)}</CodeBlock>
        )}
      </PanelCard>
    </div>
  )
}
