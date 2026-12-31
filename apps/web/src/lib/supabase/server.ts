/**
 * Supabase Client for Server Components and API Routes
 *
 * Uses @supabase/ssr for Next.js App Router compatibility
 */

import { createServerClient as createSupabaseServerClient } from '@supabase/ssr'
import { cookies, headers } from 'next/headers'
import { Database } from './types'

function trimTrailingSlash(value: string): string {
  return value.endsWith('/') ? value.slice(0, -1) : value
}

function buildOriginFromHeaders(headerStore: Awaited<ReturnType<typeof headers>>): string | null {
  const forwardedHost = headerStore.get('x-forwarded-host')
  const host = forwardedHost || headerStore.get('host')
  if (!host) return null

  const forwardedProto = headerStore.get('x-forwarded-proto')
  const proto = forwardedProto === 'https' ? 'https' : forwardedProto === 'http' ? 'http' : 'http'
  return `${proto}://${host}`
}

function isWebDevPortHost(hostOrOrigin: string): boolean {
  try {
    const value = hostOrOrigin.includes('://') ? new URL(hostOrOrigin).host : hostOrOrigin
    return value.endsWith(':3000')
  } catch {
    return false
  }
}

function replacePort(host: string, port: string): string {
  const [hostname] = host.split(':')
  return `${hostname}:${port}`
}

async function resolveSupabaseServerUrl(): Promise<string> {
  const envUrl = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim()
  const headerStore = await headers()
  const origin = buildOriginFromHeaders(headerStore)

  if (origin && isWebDevPortHost(origin)) {
    const url = new URL(origin)
    url.host = replacePort(url.host, '54321')
    return url.toString().replace(/\/$/, '')
  }

  if (envUrl) {
    try {
      const parsed = new URL(envUrl)
      const isSecureRequest = origin?.startsWith('https://') ?? false
      if (isSecureRequest && parsed.protocol === 'http:' && origin) {
        return trimTrailingSlash(origin)
      }
      return trimTrailingSlash(envUrl)
    } catch {
      // Fall back to origin/default.
    }
  }

  if (origin) {
    return trimTrailingSlash(origin)
  }

  return 'http://localhost:54321'
}

/**
 * Server Supabase client with auth context from cookies
 *
 * Use this in Server Components and API routes when you need the user's auth context.
 * This respects RLS policies.
 */
export async function createClient() {
  const cookieStore = await cookies()
  const supabaseUrl = await resolveSupabaseServerUrl()
  // Auth notes the caller at every renewal. Without this, the person's device would be listed as "node".
  const userAgent = (await headers()).get('user-agent')

  return createSupabaseServerClient<Database>(
    supabaseUrl,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      ...(userAgent ? { global: { headers: { 'User-Agent': userAgent } } } : {}),
      cookies: {
        get(name: string) {
          return cookieStore.get(name)?.value
        },
        set(name: string, value: string, options: any) {
          try {
            cookieStore.set({ name, value, ...options })
          } catch {
            // Server components can't set cookies
          }
        },
        remove(name: string, options: any) {
          try {
            cookieStore.set({ name, value: '', ...options })
          } catch {
            // Server components can't delete cookies
          }
        },
      },
    }
  )
}

/**
 * Helper to get current user in Server Components
 *
 * @returns User object or null if not authenticated
 */
export async function getCurrentUser() {
  const supabase = await createClient()
  const {
    data: { user },
    error,
  } = await supabase.auth.getUser()

  if (error) {
    console.error('Error getting current user:', error)
    return null
  }

  return user
}

/**
 * Helper to check if user is authenticated in Server Components
 *
 * @returns true if user is authenticated, false otherwise
 */
export async function isAuthenticated() {
  const user = await getCurrentUser()
  return !!user
}

/**
 * Helper to get tenant ID from user
 *
 * @returns Tenant ID or null if not found
 */
export async function getTenantId() {
  const user = await getCurrentUser()
  const candidates = [
    user?.user_metadata?.tenant_id,
    (user as any)?.app_metadata?.tenant_id,
    (user as any)?.raw_user_meta_data?.tenant_id,
    (user as any)?.raw_app_meta_data?.tenant_id,
  ]

  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim().length > 0) {
      return candidate
    }
  }

  return null
}
