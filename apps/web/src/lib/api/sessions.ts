/**
 * Sessions API Client
 *
 * Provides methods for managing user sessions.
 */

import { getAuthHeaders } from '../auth-utils';
import { getApiBaseUrl } from '../api-config';

export interface UserSession {
  id: string;
  user_id: string;
  token: string;
  device_type?: string;
  device_name?: string;
  browser?: string;
  browser_version?: string;
  os?: string;
  ip_address?: string;
  location?: string;
  is_active: boolean;
  last_activity_at: string;
  created_at: string;
}

/**
 * Get all active sessions for the current user
 */
export async function getSessions(): Promise<UserSession[]> {
  const response = await fetch(`${getApiBaseUrl()}/api/user/sessions`, {
    headers: await getAuthHeaders(),
  });

  if (!response.ok) {
    throw new Error(`Failed to fetch sessions: ${response.statusText}`);
  }

  const data = await response.json();
  return data.data || [];
}

/**
 * Revoke a specific session
 */
export async function revokeSession(sessionId: string): Promise<void> {
  const response = await fetch(`${getApiBaseUrl()}/api/user/sessions/${sessionId}`, {
    method: 'DELETE',
    headers: await getAuthHeaders(),
  });

  if (!response.ok && response.status !== 204) {
    throw new Error(`Failed to revoke session: ${response.statusText}`);
  }
}

/**
 * Revoke all sessions except the current one
 */
export async function revokeAllOtherSessions(): Promise<void> {
  const sessions = await getSessions();
  const currentSessionToken = await getCurrentSessionToken();

  for (const session of sessions) {
    // Skip the current session
    if (session.token === currentSessionToken) {
      continue;
    }

    await revokeSession(session.id);
  }
}

/**
 * Get the current session token
 * Helper function to identify the current session
 */
async function getCurrentSessionToken(): Promise<string> {
  // The current session token is embedded in localStorage
  const storageKey = process.env.NEXT_PUBLIC_SUPABASE_URL ? 'sb-access-token' : 'sb-localhost-access-token';
  const token = localStorage.getItem(storageKey);

  if (!token) {
    throw new Error('No active session found');
  }

  return token;
}
