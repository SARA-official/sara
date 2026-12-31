/**
 * What the user is told when an OAuth connection attempt comes back.
 *
 * Core's callback handlers always redirect to this page carrying the outcome —
 * `?success=google_connected`, `?error=microsoft_oauth_failed`, and so on (see
 * `apps/core/src/routes/integrations-google.ts` and `integrations-microsoft.ts`). Until now
 * **nothing on the page read those parameters**, so a failed connection returned the user to an
 * unchanged Connections screen with no message at all. The account looked simply absent, which is
 * indistinguishable from never having tried.
 *
 * Kept as a pure module rather than inlined in the page so the mapping is testable without
 * rendering: the thing worth pinning is which code produces which sentence.
 */

export type ConnectionCallbackOutcome = {
  tone: 'success' | 'error'
  title: string
  detail: string
}

/**
 * The codes Core actually emits today, taken from its redirect literals rather than guessed.
 * `*_credential_changed` is deliberately distinct from `*_oauth_failed`: it is not a failure of the
 * user's sign-in, it means the workspace OAuth application changed underneath the attempt, and
 * telling someone to "try again" there sends them round the same loop.
 */
const OUTCOMES: Readonly<Record<string, ConnectionCallbackOutcome>> = Object.freeze({
  google_connected: {
    tone: 'success',
    title: 'Google account connected',
    detail: 'Mail and calendar will begin syncing shortly.',
  },
  microsoft_connected: {
    tone: 'success',
    title: 'Microsoft account connected',
    detail: 'Mail and calendar will begin syncing shortly.',
  },
  google_oauth_failed: {
    tone: 'error',
    title: 'Google did not complete the connection',
    detail:
      'The sign-in was cancelled, expired, or was refused before it finished. Nothing was changed — you can start the connection again.',
  },
  microsoft_oauth_failed: {
    tone: 'error',
    title: 'Microsoft did not complete the connection',
    detail:
      'The sign-in was cancelled, expired, or was refused before it finished. Nothing was changed — you can start the connection again.',
  },
  google_oauth_credential_changed: {
    tone: 'error',
    title: 'The Google OAuth application changed during sign-in',
    detail:
      'The workspace credentials were updated while you were connecting, so the attempt was stopped rather than completed against the wrong application. Retrying will use the new credentials.',
  },
  microsoft_oauth_credential_changed: {
    tone: 'error',
    title: 'The Microsoft OAuth application changed during sign-in',
    detail:
      'The workspace credentials were updated while you were connecting, so the attempt was stopped rather than completed against the wrong application. Retrying will use the new credentials.',
  },
  microsoft_oauth_client_secret_invalid: {
    tone: 'error',
    title: 'Microsoft client secret invalid or expired — rotate it in Settings > Integrations',
    detail: '',
  },
  google_oauth_client_secret_invalid: {
    tone: 'error',
    title: 'Google client secret invalid or expired — rotate it in Settings > Integrations',
    detail: '',
  },  // F-A6: the OAuth callback is served from the Demo host, so a connection started on another host
  // (app.getsara.pro) arrives without its binding cookie. Say so instead of showing the raw code.
  invalid_oauth_state: {
    tone: 'error',
    title: 'The connection must be started on demo.getsara.pro',
    detail:
      'This sign-in was started on a different address than the one the provider returns to, so it could not be completed. Nothing was changed — open demo.getsara.pro, go to Connections and connect the account there.',
  },
})

/**
 * Reads the outcome for a callback.
 *
 * An unrecognised code is reported verbatim rather than swallowed or rewritten into a generic
 * apology — the same rule the email gate applies to unknown reason codes. A code
 * nobody has a sentence for is still information, and hiding it is how a new failure mode stays
 * invisible.
 */
export function readConnectionCallbackOutcome(params: {
  success?: string | null
  error?: string | null
  errorCode?: string | null
}): ConnectionCallbackOutcome | null {
  const code = resolveConnectionCallbackCode(params)
  if (!code) return null

  const known = OUTCOMES[code]
  if (known) return known

  const isError = Boolean(params.error)
  return {
    tone: isError ? 'error' : 'success',
    title: isError ? 'The connection did not complete' : 'Connection updated',
    detail: `The provider reported "${code}". This code is not one the app has a description for — please report it if it keeps happening.`,
  }
}

export function resolveConnectionCallbackCode(params: {
  success?: string | null
  error?: string | null
  errorCode?: string | null
}): string | null {
  const primaryError = (params.error || '').trim()
  const typedErrorCode = (params.errorCode || '').trim()
  const typedError =
    (primaryError === 'microsoft_oauth_failed' &&
      typedErrorCode === 'microsoft_oauth_client_secret_invalid') ||
    (primaryError === 'google_oauth_failed' &&
      typedErrorCode === 'google_oauth_client_secret_invalid')
      ? typedErrorCode
      : ''
  const code = typedError || primaryError || (params.success || '').trim()
  return code || null
}
