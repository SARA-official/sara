import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { resolveOAuthCallbackEntry, withOAuthCallbackError } from './oauthCallbackRedirect'
import { describePublicUrlEnvironment, resolveOAuthRedirectUri } from './publicUrls'
import { MicrosoftAuthService } from '../services/MicrosoftAuthService'

const { providerFetchMock } = vi.hoisted(() => ({ providerFetchMock: vi.fn() }))
vi.mock('../services/providerEgress', () => ({ providerFetch: providerFetchMock }))

const fallbackSuccess = 'https://app.hosted-sara.example/account/connections?success=google_connected'
const fallbackError = 'https://app.hosted-sara.example/account/connections?error=google_oauth_failed'

describe('OAuth callback redirects', () => {
  beforeAll(() => { vi.stubEnv('PUBLIC_URL', 'https://app.hosted-sara.example') })
  afterAll(() => { vi.unstubAllEnvs() })

  it('consumes valid denial state and returns to its safe destination with the provider error', () => {
    const consumeState = vi.fn().mockReturnValue({
      redirect:
        'https://app.hosted-sara.example/operations/imports?provider=google&success=google_connected',
    })

    const result = resolveOAuthCallbackEntry({
      stateToken: 'signed-state',
      providerError: 'access_denied',
      fallbackSuccess,
      fallbackError,
      failureError: 'google_oauth_failed',
      consumeState,
    })

    expect(consumeState).toHaveBeenCalledWith('signed-state')
    expect(result.action).toBe('redirect')
    const redirect = new URL(result.action === 'redirect' ? result.redirect : '')
    expect(redirect.pathname).toBe('/operations/imports')
    expect(redirect.searchParams.get('provider')).toBe('google')
    expect(redirect.searchParams.get('error')).toBe('access_denied')
    expect(redirect.searchParams.has('success')).toBe(false)
  })

  it('uses Account Connections for missing or invalid state', () => {
    const consumeState = vi.fn().mockReturnValue(null)
    const missing = resolveOAuthCallbackEntry({
      providerError: 'access_denied',
      fallbackSuccess,
      fallbackError,
      failureError: 'google_oauth_failed',
      consumeState,
    })
    const invalid = resolveOAuthCallbackEntry({
      stateToken: 'invalid-state',
      providerError: 'access_denied',
      fallbackSuccess,
      fallbackError,
      failureError: 'google_oauth_failed',
      consumeState,
    })

    expect(consumeState).toHaveBeenCalledTimes(1)
    expect(new URL(missing.action === 'redirect' ? missing.redirect : '').pathname).toBe(
      '/account/connections'
    )
    const invalidRedirect = new URL(invalid.action === 'redirect' ? invalid.redirect : '')
    expect(invalidRedirect.pathname).toBe('/account/connections')
    expect(invalidRedirect.searchParams.get('error')).toBe('invalid_oauth_state')
  })

  it('rejects an unsafe state destination and removes stale success state', () => {
    const result = resolveOAuthCallbackEntry({
      stateToken: 'signed-state',
      providerError: 'consent-required',
      fallbackSuccess,
      fallbackError,
      failureError: 'google_oauth_failed',
      consumeState: () => ({ redirect: 'https://attacker.example/callback?success=1' }),
    })

    const redirect = new URL(result.action === 'redirect' ? result.redirect : '')
    expect(redirect.origin).toBe('https://app.hosted-sara.example')
    expect(redirect.pathname).toBe('/account/connections')
    expect(redirect.searchParams.get('error')).toBe('consent-required')
    expect(redirect.searchParams.has('success')).toBe(false)
  })

  it('continues only when valid state and an authorization code are both present', () => {
    const stateData = { redirect: 'https://app.hosted-sara.example/account/connections', tenantId: 't1' }
    const result = resolveOAuthCallbackEntry({
      stateToken: 'signed-state',
      code: 'authorization-code',
      fallbackSuccess,
      fallbackError,
      failureError: 'google_oauth_failed',
      consumeState: () => stateData,
    })

    expect(result).toEqual({
      action: 'continue',
      stateData,
      callbackRedirect: stateData.redirect,
    })
  })

  it('normalizes error values and appends redacted callback error codes', () => {
    const redirect = new URL(
      withOAuthCallbackError(
        'https://app.hosted-sara.example/account/connections?success=connected&tab=mail',
        ' Interaction Required! ',
        'Token Exchange Failed'
      )
    )

    expect(redirect.searchParams.get('error')).toBe('interaction_required')
    expect(redirect.searchParams.get('error_code')).toBe('token_exchange_failed')
    expect(redirect.searchParams.get('tab')).toBe('mail')
    expect(redirect.searchParams.has('success')).toBe(false)
  })
})

/**
 * An internal task lives here rather than in a new spec file: adding a file under apps/core/src
 * moves the TypeScript root-manifest pin, and this is the existing home for OAuth redirect
 * behaviour.
 */
describe('describePublicUrlEnvironment', () => {
  it('reports the exact misconfiguration running on dev-preview today', () => {
    const verdict = describePublicUrlEnvironment({
      runtimeEnvironment: 'dev',
      publicUrl: 'https://app.hosted-sara.example',
    })
    expect(verdict.state).toBe('mismatch')
    // The message has to say what the user will experience, not just that two strings differ.
    expect(verdict.state === 'mismatch' && verdict.message).toContain('other environment')
  })

  it('accepts each environment pointing at its own host', () => {
    expect(
      describePublicUrlEnvironment({
        runtimeEnvironment: 'dev',
        publicUrl: 'https://dev.hosted-sara.example',
      }).state
    ).toBe('ok')
    expect(
      describePublicUrlEnvironment({
        runtimeEnvironment: 'production',
        publicUrl: 'https://app.hosted-sara.example',
      }).state
    ).toBe('ok')
    expect(
      describePublicUrlEnvironment({
        runtimeEnvironment: 'demo',
        publicUrl: 'https://demo.hosted-sara.example',
      }).state
    ).toBe('ok')
  })

  it('catches production pointing at dev, not only the direction seen today', () => {
    expect(
      describePublicUrlEnvironment({
        runtimeEnvironment: 'production',
        publicUrl: 'https://dev.hosted-sara.example',
      }).state
    ).toBe('mismatch')
  })

  it('keeps demo distinct from dev redirect ownership', () => {
    expect(
      describePublicUrlEnvironment({
        runtimeEnvironment: 'demo',
        publicUrl: 'https://dev.hosted-sara.example',
      }).state
    ).toBe('mismatch')
    expect(
      describePublicUrlEnvironment({
        runtimeEnvironment: 'dev',
        publicUrl: 'https://demo.hosted-sara.example',
      }).state
    ).toBe('mismatch')
  })

  /**
   * The load-bearing distinction. "Could not look" must never be reported as "fine" — that is the
   * failure this repository has hit all week, where something that never ran was indistinguishable
   * from something that passed.
   */
  it('never folds "cannot determine" into "ok"', () => {
    const unsetEnvironment = describePublicUrlEnvironment({
      runtimeEnvironment: '',
      publicUrl: 'https://app.hosted-sara.example',
    })
    expect(unsetEnvironment.state).toBe('unknown')
    expect(unsetEnvironment.state).not.toBe('ok')

    const unsetUrl = describePublicUrlEnvironment({ runtimeEnvironment: 'dev', publicUrl: '' })
    expect(unsetUrl.state).toBe('unknown')

    const unknownHost = describePublicUrlEnvironment({
      runtimeEnvironment: 'dev',
      publicUrl: 'https://staging.example.invalid',
    })
    expect(unknownHost.state).toBe('unknown')
    expect(unknownHost.state === 'unknown' && unknownHost.message).toContain('not a known')

    const malformed = describePublicUrlEnvironment({
      runtimeEnvironment: 'dev',
      publicUrl: 'not a url',
    })
    expect(malformed.state).toBe('unknown')
  })

  it('treats prod as production, so a shorthand value is not read as dev', () => {
    expect(
      describePublicUrlEnvironment({
        runtimeEnvironment: 'prod',
        publicUrl: 'https://app.hosted-sara.example',
      }).state
    ).toBe('ok')
    expect(
      describePublicUrlEnvironment({
        runtimeEnvironment: 'prod',
        publicUrl: 'https://dev.hosted-sara.example',
      }).state
    ).toBe('mismatch')
  })
})

describe('resolveOAuthRedirectUri', () => {
  // App and Dev share one database, so both read this one stored value.
  const stored = 'https://app.hosted-sara.example/api/integrations/microsoft/callback'

  it('sends a Dev reconnect back to Dev', () => {
    expect(resolveOAuthRedirectUri(stored, { PUBLIC_URL: 'https://dev.hosted-sara.example' })).toBe(
      'https://dev.hosted-sara.example/api/integrations/microsoft/callback'
    )
  })

  it('keeps App on App and Demo on Demo, preserving path and query', () => {
    expect(resolveOAuthRedirectUri(stored, { PUBLIC_URL: 'https://app.hosted-sara.example/' })).toBe(stored)
    expect(
      resolveOAuthRedirectUri('https://dev.hosted-sara.example/api/integrations/google/callback?x=1', {
        PUBLIC_URL: 'https://demo.hosted-sara.example',
      })
    ).toBe('https://demo.hosted-sara.example/api/integrations/google/callback?x=1')
  })

  it('falls back to APP_PUBLIC_URL and NEXT_PUBLIC_APP_URL like getPublicAppUrl', () => {
    expect(resolveOAuthRedirectUri(stored, { APP_PUBLIC_URL: 'https://dev.hosted-sara.example' })).toBe(
      'https://dev.hosted-sara.example/api/integrations/microsoft/callback'
    )
    expect(resolveOAuthRedirectUri(stored, { NEXT_PUBLIC_APP_URL: 'http://localhost:3000' })).toBe(
      'http://localhost:3000/api/integrations/microsoft/callback'
    )
  })

  it('returns the stored URI unchanged for an unset, foreign, non-https or invalid origin', () => {
    expect(resolveOAuthRedirectUri(stored, {})).toBe(stored)
    expect(resolveOAuthRedirectUri(stored, { PUBLIC_URL: 'https://evil.example.com' })).toBe(stored)
    expect(resolveOAuthRedirectUri(stored, { PUBLIC_URL: 'https://hosted-sara.example.evil.com' })).toBe(
      stored
    )
    expect(resolveOAuthRedirectUri(stored, { PUBLIC_URL: 'http://dev.hosted-sara.example' })).toBe(stored)
    expect(resolveOAuthRedirectUri(stored, { PUBLIC_URL: 'not a url' })).toBe(stored)
    // A stored URI on someone else's host is not ours to re-point.
    const foreign = 'https://oauth.customer.example/callback'
    expect(resolveOAuthRedirectUri(foreign, { PUBLIC_URL: 'https://dev.hosted-sara.example' })).toBe(
      foreign
    )
  })

  it('sends the identical derived value in the authorize URL and the code exchange', async () => {
    const previous = process.env.PUBLIC_URL
    process.env.PUBLIC_URL = 'https://dev.hosted-sara.example'
    try {
      // Built once per request in each route; both call sites pass the same derivation.
      const authorizeService = new MicrosoftAuthService({
        clientId: 'client',
        clientSecret: 'secret',
        tenantId: 'common',
        redirectUri: resolveOAuthRedirectUri(stored),
      })
      const exchangeService = new MicrosoftAuthService({
        clientId: 'client',
        clientSecret: 'secret',
        tenantId: 'common',
        redirectUri: resolveOAuthRedirectUri(stored),
      })
      const authorizeUri = new URL(
        await authorizeService.getAuthUrl('state-token')
      ).searchParams.get('redirect_uri')

      providerFetchMock.mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            access_token: 'a',
            refresh_token: 'r',
            expires_in: 3600,
            scope: '',
            token_type: 'Bearer',
          }),
          { status: 200 }
        )
      )
      await exchangeService.exchangeCodeForTokens('code')
      const body = providerFetchMock.mock.calls[0][1].body as URLSearchParams

      expect(authorizeUri).toBe('https://dev.hosted-sara.example/api/integrations/microsoft/callback')
      expect(body.get('redirect_uri')).toBe(authorizeUri)
    } finally {
      if (previous === undefined) delete process.env.PUBLIC_URL
      else process.env.PUBLIC_URL = previous
    }
  })
})
