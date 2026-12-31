import type { User } from '@supabase/supabase-js'
import { z } from 'zod'
import { getSupabaseServiceClient } from '../../lib/auth'
import { OperationError } from '../../utils/errors'

// Only the service role can write app metadata, so these markers cannot come from an account itself.
export const ownerMarker = 'foss_welcome_owner_operation'
export const activatedOwnerMarker = 'foss_welcome_owner_activated'
export const installationMetadataKey = 'sara_foss_setup_installation_id'

export const fossPasswordSchema = z.string().min(12).regex(/[A-Z]/).regex(/[a-z]/).regex(/[0-9]/).regex(/[^A-Za-z0-9]/)

export function isFossWelcomeInstallation(): boolean {
  return process.env.SARA_DEPLOYMENT_MODE === 'foss' &&
    !['demo', 'production', 'prod'].includes(process.env.SARA_RUNTIME_ENVIRONMENT ?? '')
}

export function identityUnavailable() {
  return new OperationError('The account service is unavailable for setup.', 'FOSS_SETUP_OWNER_UNAVAILABLE', 503)
}

/** Walks every page, because Auth has no lookup by email. */
export async function findAuthIdentity(matches: (user: User) => boolean): Promise<User | undefined> {
  const admin = getSupabaseServiceClient().auth.admin
  const perPage = 50
  for (let page = 1; ; page++) {
    const { data, error } = await admin.listUsers({ page, perPage })
    if (error) throw identityUnavailable()
    const match = data.users.find(matches)
    if (match || data.users.length < perPage) return match
  }
}

export function hasEmail(email: string) {
  return (user: User) => user.email?.toLowerCase() === email
}

export function isBanned(user: User) {
  const until: unknown = 'banned_until' in user ? user.banned_until : undefined
  return typeof until === 'string' && Date.parse(until) > Date.now()
}

/** The first account, once setup has given it its password and opened it. */
export function isActivatedOwner(user: User) {
  const operationId: unknown = user.app_metadata?.[ownerMarker]
  return typeof operationId === 'string' && user.app_metadata?.[activatedOwnerMarker] === operationId
}
