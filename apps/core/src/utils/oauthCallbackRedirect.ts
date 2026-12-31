import { safeAppRedirect } from './publicUrls'

interface OAuthCallbackStateWithRedirect {
  redirect?: string
}

export type OAuthCallbackEntryResolution<TState> =
  | { action: 'continue'; stateData: TState; callbackRedirect: string }
  | { action: 'redirect'; redirect: string }

function normalizeOAuthError(value: string, fallback: string): string {
  return (
    value
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/gu, '_')
      .replace(/^_+|_+$/gu, '')
      .slice(0, 80) || fallback
  )
}

export function withOAuthCallbackError(
  target: string,
  error: string,
  errorCode?: string
): string {
  const redirect = new URL(target)
  redirect.searchParams.delete('success')
  redirect.searchParams.delete('error_code')
  redirect.searchParams.set('error', normalizeOAuthError(error, 'oauth_failed'))
  if (errorCode) {
    redirect.searchParams.set('error_code', normalizeOAuthError(errorCode, 'oauth_failed'))
  }
  return redirect.toString()
}

export function resolveOAuthCallbackEntry<TState extends OAuthCallbackStateWithRedirect>(input: {
  stateToken?: string
  code?: string
  providerError?: string
  fallbackSuccess: string
  fallbackError: string
  failureError: string
  consumeState: (state: string) => TState | null
}): OAuthCallbackEntryResolution<TState> {
  if (!input.stateToken) {
    return {
      action: 'redirect',
      redirect: withOAuthCallbackError(
        input.fallbackError,
        input.providerError || input.failureError
      ),
    }
  }

  const stateData = input.consumeState(input.stateToken)
  if (!stateData) {
    return {
      action: 'redirect',
      redirect: withOAuthCallbackError(input.fallbackError, 'invalid_oauth_state'),
    }
  }

  const callbackRedirect = safeAppRedirect(stateData.redirect, input.fallbackSuccess)
  if (input.providerError) {
    return {
      action: 'redirect',
      redirect: withOAuthCallbackError(callbackRedirect, input.providerError),
    }
  }
  if (!input.code) {
    return {
      action: 'redirect',
      redirect: withOAuthCallbackError(callbackRedirect, input.failureError),
    }
  }

  return { action: 'continue', stateData, callbackRedirect }
}
