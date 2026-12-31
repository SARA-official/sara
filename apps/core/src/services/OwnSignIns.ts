import { sql } from 'kysely'

import { getDatabase } from '../config/database'
import type { AuthUser } from '../middleware/auth'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { signInFunctionsMissing, signInSessions } from './SignInSessions'

/** `automatic`: programs that signed in with this account, not a browser of a person. */
export type SignInChoice = 'one' | 'other_devices' | 'automatic'

export interface OwnSignIns {
  /** False until the database functions are installed (V20261229224500). */
  available: boolean
  devices: Array<{ id: string; current: boolean; user_agent: string | null; last_active_at: string }>
  automatic: { count: number; last_active_at: string } | null
}

/** The account that signed in. A guest never sees or ends the sign-ins of the user he acts for. */
function asOneself<T>(user: AuthUser, work: () => Promise<T>): Promise<T> {
  return runWithDatabaseTenantContext(
    { tenantId: user.tenant_id, userId: user.guest?.accountId ?? user.id, tenantRole: user.tenant_role }, work)
}

export async function listOwnSignIns(user: AuthUser): Promise<OwnSignIns> {
  try {
    const { rows } = await asOneself(user, () => sql<{
      session_id: string | null; is_current: boolean; user_agent: string | null; last_active_at: Date; session_count: string
    }>`SELECT * FROM public.auth_own_sessions_v1(${user.session_id ?? null}::uuid)`.execute(getDatabase()))
    const automatic = rows.find((row) => row.session_id === null)
    return {
      // Without a session of its own (a service token) there is nothing the list could belong to.
      available: rows.length > 0,
      devices: rows.flatMap((row) => row.session_id === null ? [] : [{
        id: row.session_id, current: row.is_current, user_agent: row.user_agent, last_active_at: new Date(row.last_active_at).toISOString(),
      }]),
      automatic: automatic
        ? { count: Number(automatic.session_count), last_active_at: new Date(automatic.last_active_at).toISOString() } : null,
    }
  } catch (error) {
    if (signInFunctionsMissing(error)) return { available: false, devices: [], automatic: null }
    throw error
  }
}

/** Ends sign-ins as Auth does: their tokens stop working and cannot be renewed. Null: not installed yet. */
export async function endOwnSignIns(user: AuthUser, which: SignInChoice, sessionId?: string): Promise<number | null> {
  try {
    const { rows } = await asOneself(user, () => sql<{ ended: string }>`
      SELECT public.auth_own_sessions_end_v1(${user.session_id ?? null}::uuid, ${which}, ${sessionId ?? null}::uuid) AS ended`
      .execute(getDatabase()))
    signInSessions.forget()
    return Number(rows[0]?.ended ?? 0)
  } catch (error) {
    if (signInFunctionsMissing(error)) return null
    throw error
  }
}
