import { describe, expect, it } from 'vitest'

import { readConnectionCallbackOutcome } from './integration-callback-outcome'

/**
 * The defect was silence: Core redirected here with `?error=google_oauth_failed`
 * and the page ignored it, so a failed connection was indistinguishable from never having tried.
 */
describe('readConnectionCallbackOutcome', () => {
  it('says nothing when there is nothing to say', () => {
    expect(readConnectionCallbackOutcome({})).toBeNull()
    expect(readConnectionCallbackOutcome({ error: '', success: '' })).toBeNull()
    expect(readConnectionCallbackOutcome({ error: '   ' })).toBeNull()
  })

  it('reports each failure code Core actually emits', () => {
    for (const code of ['google_oauth_failed', 'microsoft_oauth_failed']) {
      const outcome = readConnectionCallbackOutcome({ error: code })
      expect(outcome?.tone).toBe('error')
      // The user must be told the attempt changed nothing, or "try again" reads as a risk.
      expect(outcome?.detail).toContain('Nothing was changed')
    }
  })

  it('distinguishes a changed OAuth application from a refused sign-in', () => {
    // Telling someone to "try again" when the workspace credentials moved sends them round the
    // same loop, so this code gets its own sentence rather than the generic failure one.
    const changed = readConnectionCallbackOutcome({ error: 'google_oauth_credential_changed' })
    const failed = readConnectionCallbackOutcome({ error: 'google_oauth_failed' })
    expect(changed?.title).not.toBe(failed?.title)
    expect(changed?.detail).toContain('credentials were updated')
  })

  it('shows secret-rotation guidance only for the typed OAuth client errors', () => {
    const microsoft = readConnectionCallbackOutcome({
      error: 'microsoft_oauth_failed',
      errorCode: 'microsoft_oauth_client_secret_invalid',
    })
    const google = readConnectionCallbackOutcome({
      error: 'google_oauth_failed',
      errorCode: 'google_oauth_client_secret_invalid',
    })

    expect(microsoft?.title).toBe(
      'Microsoft client secret invalid or expired — rotate it in Settings > Integrations'
    )
    expect(microsoft?.detail).toBe('')
    expect(google?.title).toBe(
      'Google client secret invalid or expired — rotate it in Settings > Integrations'
    )
    expect(google?.detail).toBe('')
  })

  it('does not apply client-secret guidance for the other provider', () => {
    const microsoft = readConnectionCallbackOutcome({
      error: 'microsoft_oauth_failed',
      errorCode: 'google_oauth_client_secret_invalid',
    })
    const google = readConnectionCallbackOutcome({
      error: 'google_oauth_failed',
      errorCode: 'microsoft_oauth_client_secret_invalid',
    })

    expect(microsoft?.title).toBe('Microsoft did not complete the connection')
    expect(google?.title).toBe('Google did not complete the connection')
    expect(microsoft?.title).not.toContain('client secret invalid')
    expect(google?.title).not.toContain('client secret invalid')
  })

  it('does not render an unrecognized error_code from the provider', () => {
    const providerError = 'client_secret_test_value_access_token_provider_token'
    const outcome = readConnectionCallbackOutcome({
      error: 'microsoft_oauth_failed',
      errorCode: providerError,
    })

    expect(outcome?.title).toBe('Microsoft did not complete the connection')
    expect(outcome?.title).not.toContain(providerError)
    expect(outcome?.detail).not.toContain(providerError)
  })

  it('reports success codes', () => {
    const outcome = readConnectionCallbackOutcome({ success: 'google_connected' })
    expect(outcome?.tone).toBe('success')
    expect(outcome?.title).toContain('connected')
  })

  it('surfaces an unknown code verbatim instead of swallowing it', () => {
    // Same rule as the email gate's unknown reason codes: a code nobody has a
    // sentence for is still information, and hiding it is how a new failure mode stays invisible.
    const outcome = readConnectionCallbackOutcome({ error: 'some_new_provider_code' })
    expect(outcome?.tone).toBe('error')
    expect(outcome?.detail).toContain('some_new_provider_code')
  })

  it('prefers the error when a callback somehow carries both', () => {
    const outcome = readConnectionCallbackOutcome({
      success: 'google_connected',
      error: 'google_oauth_failed',
    })
    expect(outcome?.tone).toBe('error')
  })

  it('explains invalid_oauth_state instead of echoing the raw code (F-A6)', () => {
    const outcome = readConnectionCallbackOutcome({ error: 'invalid_oauth_state' })
    expect(outcome?.tone).toBe('error')
    expect(outcome?.title).toBe('Sign-in is no longer valid')
    // The banner must fit every installation, so it names no address.
    expect(`${outcome?.title} ${outcome?.detail}`).not.toMatch(/https?:|\.[a-z]{2,}\b/u)
    expect(outcome?.detail).toContain('Nothing was changed')
    expect(outcome?.detail).not.toContain('invalid_oauth_state')
  })
})
