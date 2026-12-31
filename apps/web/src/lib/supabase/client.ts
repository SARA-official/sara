/**
 * Supabase Client for Browser Components
 *
 * Uses @supabase/ssr for Next.js App Router compatibility with PKCE flow
 */

import { createBrowserClient } from '@supabase/ssr';
import { authLock } from './auth-lock';
import { Database } from './types';
import { getSupabaseUrl } from '../api-config';

const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

if (!supabaseAnonKey) {
  throw new Error('Missing NEXT_PUBLIC_SUPABASE_ANON_KEY environment variable.');
}

function resolveSupabaseUrl(): string {
  const envUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;

  if (typeof window === 'undefined') {
    return envUrl || '';
  }

  return getSupabaseUrl() || envUrl || '';
}

/**
 * Get Supabase client - Singleton pattern to prevent multiple instances
 *
 * Uses window global to survive Next.js hot module replacement in development.
 * This prevents the "Multiple GoTrueClient instances detected" warning.
 *
 * IMPORTANT: Both client and server MUST use @supabase/ssr for PKCE flow to work.
 */
export const getSupabaseClient = () => {
  const supabaseUrl = resolveSupabaseUrl();
  if (!supabaseUrl) {
    throw new Error(
      'Missing Supabase URL. Set NEXT_PUBLIC_SUPABASE_URL or configure proxy-based URL routing.'
    );
  }

  if (typeof window !== 'undefined') {
    if (!(window as any).__supabaseClient) {
      console.log('🔵 [Supabase] Creating NEW browser client instance with @supabase/ssr');

      // @supabase/ssr createBrowserClient uses cookies by default
      // No manual storage configuration needed - it handles this automatically
      // Keep the in-tab auth queue used to avoid initialization AbortErrors.
      // authLock also clears acquisition timers after successful acquisition.
      (window as any).__supabaseClient = createBrowserClient<Database>(
        supabaseUrl,
        supabaseAnonKey,
        { auth: { lock: authLock } }
      );

      console.log('✅ [Supabase] Client initialized successfully');
    }
    return (window as any).__supabaseClient;
  }

  // Server-side: should use server.ts instead
  throw new Error('Supabase browser client should not be used on server. Use server.ts instead.');
};

// Export function reference (NOT call) - prevents multiple instances during HMR
export const supabase = getSupabaseClient;

// Legacy export for backward compatibility
export const createClient = supabase;
