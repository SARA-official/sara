import 'server-only'

import { cookies } from 'next/headers'
import { createClient as createSupabaseServerClient } from './supabase/server'

function trimTrailingSlash(value: string): string {
  return value.endsWith('/') ? value.slice(0, -1) : value
}

// Every server-side caller appends its own `/api/...` path. Some environments configure
// NEXT_PUBLIC_API_URL with that segment already included (Demo: `https://<host>/api`), which
// produced `/api/api/...` -> 404 and made every server-rendered detail page answer notFound().
// Normalise to the Core ORIGIN here so both spellings of the variable work.
function stripApiSuffix(value: string): string {
  const trimmed = trimTrailingSlash(value)
  return trimmed.endsWith('/api') ? trimmed.slice(0, -'/api'.length) : trimmed
}

export function getCoreApiBaseUrl(): string {
  // Use the same private Core origin as the API proxy, avoiding a public HTTPS
  // round trip for each authenticated server-rendered read.
  const envUrl = process.env.SARA_CORE_API_URL?.trim() || process.env.NEXT_PUBLIC_API_URL?.trim()
  return envUrl ? stripApiSuffix(envUrl) : 'http://localhost:3001'
}

export async function getLiveCoreBuildCommit(baseUrl: string): Promise<string | null> {
  try {
    const response = await fetch(`${baseUrl}/health`, { cache: 'no-store' })
    if (!response.ok) return null

    const health = await response.json()
    const sha = health?.build?.build_commit
    return health?.status === 'ok' && typeof sha === 'string' && /^[0-9a-f]{40}$/.test(sha)
      ? sha
      : null
  } catch {
    return null
  }
}

export async function getServerAuthHeaders(): Promise<Record<string, string>> {
  const headers: Record<string, string> = {}

  try {
    const cookieStore = await cookies()
    const cookieHeader = cookieStore
      .getAll()
      .map(({ name, value }) => `${name}=${value}`)
      .join('; ')

    if (cookieHeader) {
      headers.cookie = cookieHeader
    }
  } catch {
    // Test environments may not provide request-scoped cookies().
  }

  try {
    const supabase = await createSupabaseServerClient()
    const {
      data: { session },
    } = await supabase.auth.getSession()

    if (session?.access_token) {
      headers.authorization = `Bearer ${session.access_token}`
    }
  } catch {
    // Ignore when request-scoped auth context is unavailable.
  }

  return headers
}

export async function resolveDefaultTenantId(
  baseUrl: string,
  authHeaders: HeadersInit,
  fetcher: typeof fetch = fetch
): Promise<string | null> {
  const tenantResponse = await fetcher(`${baseUrl}/api/tenant/current`, {
    headers: authHeaders,
    cache: 'no-store',
  })

  if (!tenantResponse.ok) {
    console.error('Failed to fetch current tenant')
    return null
  }

  const tenant = await tenantResponse.json()
  const tenantId = tenant?.id

  if (typeof tenantId !== 'string' || tenantId.length === 0) {
    console.error('No current tenant found')
    return null
  }

  return tenantId
}
