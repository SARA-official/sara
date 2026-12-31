import { env } from '../../config/env'
import { OperationError } from '../../utils/errors'

/** Setup goes on only while the actual Auth service keeps public signup closed. */
export async function assertFossSetupSignupClosed(): Promise<void> {
  const unavailable = () => new OperationError('The installation Auth configuration could not be verified.', 'FOSS_SETUP_AUTH_UNAVAILABLE', 503)
  const url = env.SUPABASE_URL || process.env.SUPABASE_URL
  const key = env.SUPABASE_ANON_KEY || process.env.SUPABASE_ANON_KEY
  if (!url || !key) throw unavailable()
  const response = await fetch(`${url.replace(/\/$/, '')}/auth/v1/settings`, {
    headers: { apikey: key }, redirect: 'error', signal: AbortSignal.timeout(10_000),
  }).catch(() => { throw unavailable() })
  if (!response.ok) throw unavailable()
  const settings = await response.json().catch(() => { throw unavailable() })
  if (!settings || typeof settings.disable_signup !== 'boolean') throw unavailable()
  if (!settings.disable_signup || settings.external?.anonymous_users === true) {
    throw new OperationError('Disable public and anonymous registration in the installation Auth service before continuing setup.',
      'FOSS_SETUP_PUBLIC_SIGNUP_OPEN', 409)
  }
}
