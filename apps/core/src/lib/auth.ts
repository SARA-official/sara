/**
 * Supabase Authentication Utilities
 *
 * Provides Supabase client initialization and helper functions
 * for backend authentication operations
 */

import { createClient, SupabaseClient } from '@supabase/supabase-js'
import { env } from '../config/env'

/**
 * Get Supabase client for service role operations
 * This bypasses RLS and has full access to the database
 * Use only for server-side operations like admin tasks
 */
export function getSupabaseServiceClient(): SupabaseClient {
  const supabaseUrl = env.SUPABASE_URL || process.env.SUPABASE_URL
  const supabaseServiceKey = env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY

  if (!supabaseUrl || !supabaseServiceKey) {
    throw new Error('Supabase URL and Service Role Key are required for service client')
  }

  return createClient(supabaseUrl, supabaseServiceKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  })
}

/**
 * Get Supabase client for user operations
 * Uses anon key and respects RLS policies
 */
export function getSupabaseClient(accessToken?: string): SupabaseClient {
  const supabaseUrl = env.SUPABASE_URL || process.env.SUPABASE_URL
  const supabaseAnonKey = env.SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY

  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error('Supabase URL and Anon Key are required for client')
  }

  return createClient(
    supabaseUrl,
    supabaseAnonKey,
    accessToken
      ? {
          global: {
            headers: {
              Authorization: `Bearer ${accessToken}`,
            },
          },
        }
      : undefined
  )
}

/**
 * Sets the password as the signed-in person. Auth keeps the sign-in of this token and ends all others;
 * the administrator's way would end this one too. Returns the error code of Auth, or null.
 */
export async function changeOwnPassword(accessToken: string, password: string): Promise<string | null> {
  const response = await fetch(new URL('/auth/v1/user', env.SUPABASE_URL || process.env.SUPABASE_URL), {
    method: 'PUT',
    headers: {
      apikey: env.SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY || '',
      authorization: `Bearer ${accessToken}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ password }),
  })
  if (response.ok) return null
  const answer = await response.json().catch(() => null) as { error_code?: unknown } | null
  return typeof answer?.error_code === 'string' ? answer.error_code : `http_${response.status}`
}

/**
 * Verify admin service key is present
 * @throws Error if service role key is not configured
 */
export function requireServiceRole(): void {
  const hasServiceKey = !!(env.SUPABASE_SERVICE_ROLE_KEY || process.env.SUPABASE_SERVICE_ROLE_KEY)

  if (!hasServiceKey) {
    throw new Error(
      'SUPABASE_SERVICE_ROLE_KEY is required for this operation. ' +
        'This operation requires admin privileges.'
    )
  }
}

/**
 * Get JWT secret for token verification
 * Uses SUPABASE_URL as secret if JWT_SECRET not set (Supabase default)
 */
export function getJWTSecret(): string | Uint8Array {
  return env.JWT_SECRET || env.SUPABASE_URL || ''
}
