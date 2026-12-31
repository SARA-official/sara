'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'
import { Button, PageHeader, StateNotice } from '@/design-system'
import styles from '@/components/hats/hats.module.css'

const LOAD_TIMEOUT_MS = 10_000

type LandingState =
  | { status: 'loading' }
  | { status: 'redirecting'; target: string }
  | { status: 'empty' }
  | { status: 'error'; message: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readHats(payload: unknown): Array<{ id: string; is_default: boolean }> {
  const candidates = Array.isArray(payload)
    ? payload
    : isRecord(payload) && Array.isArray(payload.hats)
      ? payload.hats
      : null
  if (!candidates) throw new Error('The hats response was invalid.')
  return candidates.flatMap((candidate) => {
    if (!isRecord(candidate) || typeof candidate.id !== 'string' || !candidate.id.trim()) return []
    return [{ id: candidate.id, is_default: candidate.is_default === true }]
  })
}

export default function InitiativesLandingPage() {
  const router = useRouter()
  const [state, setState] = useState<LandingState>({ status: 'loading' })
  const [loadAttempt, setLoadAttempt] = useState(0)

  useEffect(() => {
    let active = true
    const controller = new AbortController()
    let timeoutId: ReturnType<typeof setTimeout> | undefined

    const resolveHatAndRedirect = async () => {
      setState({ status: 'loading' })
      try {
        const request = (async () => {
          const headers = await getAuthHeaders()
          return fetch(`${getApiBaseUrl()}/api/hats`, {
            headers,
            cache: 'no-store',
            signal: controller.signal,
          })
        })()
        const timeout = new Promise<never>((_, reject) => {
          timeoutId = setTimeout(() => {
            controller.abort()
            reject(new Error('Loading hats timed out. Please try again.'))
          }, LOAD_TIMEOUT_MS)
        })
        const response = await Promise.race([request, timeout])
        if (!response.ok) {
          throw new Error(`Failed to load hats (${response.status})`)
        }
        const hats = readHats(await response.json())
        if (!active) return
        if (hats.length === 0) {
          setState({ status: 'empty' })
          return
        }
        const selectedHat = hats.find((hat) => hat.is_default) ?? hats[0]
        const target = `/hats/${selectedHat.id}/initiatives`
        setState({ status: 'redirecting', target })
        router.replace(target)
      } catch (err) {
        if (!active) return
        setState({
          status: 'error',
          message: err instanceof Error ? err.message : 'Failed to open initiatives',
        })
      } finally {
        if (timeoutId !== undefined) clearTimeout(timeoutId)
      }
    }

    void resolveHatAndRedirect()
    return () => {
      active = false
      controller.abort()
      if (timeoutId !== undefined) clearTimeout(timeoutId)
    }
  }, [loadAttempt, router])

  return (
    <main className={styles.page}>
      <PageHeader title="Initiatives" />
      {state.status === 'loading' ? (
        <StateNotice kind="loading" message="Loading your default hat initiatives..." />
      ) : null}
      {state.status === 'redirecting' ? (
        <>
          <StateNotice kind="loading" message="Opening your default hat initiatives..." />
          <div>
            <Button asChild variant="secondary" size="sm">
              <Link href={state.target}>Open initiatives</Link>
            </Button>
          </div>
        </>
      ) : null}
      {state.status === 'empty' ? (
        <>
          <StateNotice
            kind="empty"
            message="No hats are available yet. Create a hat before opening initiatives."
          />
          <div>
            <Button asChild size="sm">
              <Link href="/hats">Manage hats</Link>
            </Button>
          </div>
        </>
      ) : null}
      {state.status === 'error' ? (
        <StateNotice
          kind="error"
          message={state.message}
          action={{ label: 'Retry', onAction: () => setLoadAttempt((attempt) => attempt + 1) }}
        />
      ) : null}
    </main>
  )
}
