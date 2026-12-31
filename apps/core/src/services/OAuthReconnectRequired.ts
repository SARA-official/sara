/** A rejected stored grant requires re-consent, never a retry with the same credential. */
export const OAUTH_RECONNECT_REQUIRED = 'OAUTH_RECONNECT_REQUIRED'
export const OAUTH_RECONNECT_MESSAGE = 'Neu verbinden nötig'
export const MAIL_RECONNECT_MESSAGE = 'Posteingang nicht verfügbar: Konto neu verbinden'

export class OAuthReconnectRequiredError extends Error {
  readonly code = OAUTH_RECONNECT_REQUIRED
  constructor() {
    super(MAIL_RECONNECT_MESSAGE)
    this.name = 'OAuthReconnectRequiredError'
  }
}

export function isOAuthGrantRevoked(error: unknown): boolean {
  if (error instanceof OAuthReconnectRequiredError) return true
  const candidate = error as { code?: unknown; message?: unknown } | null
  const code = typeof candidate?.code === 'string' ? candidate.code.toLowerCase() : ''
  const message = typeof candidate?.message === 'string' ? candidate.message.toLowerCase() : ''
  return ['invalid_grant', 'access_denied', 'interaction_required', 'consent_required', 'token_revoked',
    'aadsts700082', 'aadsts700084', 'aadsts50173'].some(marker =>
    code === marker || new RegExp(`\\b${marker}\\b`, 'u').test(message))
}

export function accountNeedsOAuthReconnect(account: {
  status?: unknown; last_heartbeat_error?: unknown
}): boolean {
  const error = account.last_heartbeat_error as { code?: unknown } | null
  return account.status === 'error' && error?.code === OAUTH_RECONNECT_REQUIRED
}
