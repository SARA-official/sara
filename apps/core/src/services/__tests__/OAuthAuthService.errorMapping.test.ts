import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('../providerEgress', () => ({
  providerFetch: vi.fn(),
}))

import { GoogleAuthService } from '../GoogleAuthService'
import {
  MICROSOFT_OAUTH_CLIENT_SECRET_INVALID_CODE,
  MICROSOFT_OAUTH_CLIENT_SECRET_INVALID_MESSAGE,
  MicrosoftAuthService,
} from '../MicrosoftAuthService'
import { providerFetch } from '../providerEgress'

const mockProviderFetch = vi.mocked(providerFetch)
const safeCredentials = {
  clientId: 'test-client-id',
  clientSecret: 'test-only-secret-sentinel',
  redirectUri: 'https://example.test/oauth/callback',
}

function googleService(): GoogleAuthService {
  return new GoogleAuthService(safeCredentials)
}

function googleOAuthClient(service: GoogleAuthService): {
  getToken: (...args: unknown[]) => Promise<unknown>
  setCredentials: (...args: unknown[]) => void
  refreshAccessToken: (...args: unknown[]) => Promise<unknown>
} {
  return (service as unknown as { oauth2Client: ReturnType<GoogleAuthService['constructor']> })
    .oauth2Client as unknown as {
    getToken: (...args: unknown[]) => Promise<unknown>
    setCredentials: (...args: unknown[]) => void
    refreshAccessToken: (...args: unknown[]) => Promise<unknown>
  }
}

function googleInvalidClientError(): Error & {
  response: { status: number; data: Record<string, unknown> }
  config: { data: string }
} {
  return Object.assign(new Error('Google token request failed'), {
    response: {
      status: 401,
      data: {
        error: 'invalid_client',
        error_description:
          'client_secret=test-only-secret-sentinel access_token=provider-token-sentinel',
      },
    },
    config: { data: 'client_secret=test-only-secret-sentinel' },
  })
}

describe('OAuth auth service token error mapping', () => {
  const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)

  beforeEach(() => {
    vi.clearAllMocks()
  })

  afterEach(() => {
    vi.resetAllMocks()
  })

  it.each([
    { error: 'invalid_client', error_codes: [7000000] },
    { error: 'unauthorized_client', error_codes: [7000215] },
    { error: 'invalid_client', error_codes: [7000222] },
  ])('maps Microsoft exchange credential failures for safe provider details %#', async (body) => {
    mockProviderFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ...body,
          error_description:
            'client_secret=test-only-secret-sentinel access_token=provider-token-sentinel',
        }),
        { status: 401 }
      )
    )

    const service = new MicrosoftAuthService({
      ...safeCredentials,
      tenantId: 'common',
    })

    await expect(service.exchangeCodeForTokens('authorization-code')).rejects.toMatchObject({
      code: MICROSOFT_OAUTH_CLIENT_SECRET_INVALID_CODE,
      userMessage: MICROSOFT_OAUTH_CLIENT_SECRET_INVALID_MESSAGE,
    })

    const logged = JSON.stringify(consoleError.mock.calls)
    expect(logged).toContain(body.error)
    expect(logged).toContain(String(body.error_codes[0]))
    expect(logged).not.toContain('test-only-secret-sentinel')
    expect(logged).not.toContain('provider-token-sentinel')
    expect(logged).not.toContain('error_description')
  })

  it('maps Microsoft refresh failures and logs only sanitized error fields', async () => {
    mockProviderFetch.mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: 'invalid_client',
          error_codes: ['7000215', 1234, 'not-a-provider-code'],
          error_description:
            'client_secret=test-only-secret-sentinel access_token=provider-token-sentinel',
        }),
        { status: 401 }
      )
    )

    const service = new MicrosoftAuthService({ ...safeCredentials, tenantId: 'common' })

    await expect(service.refreshAccessToken('refresh-token-sentinel')).rejects.toMatchObject({
      code: MICROSOFT_OAUTH_CLIENT_SECRET_INVALID_CODE,
      userMessage: MICROSOFT_OAUTH_CLIENT_SECRET_INVALID_MESSAGE,
    })

    const logged = JSON.stringify(consoleError.mock.calls)
    expect(logged).toContain('invalid_client')
    expect(logged).toContain('7000215')
    expect(logged).not.toContain('refresh-token-sentinel')
    expect(logged).not.toContain('test-only-secret-sentinel')
    expect(logged).not.toContain('provider-token-sentinel')
    expect(logged).not.toContain('not-a-provider-code')
    expect(logged).not.toContain('1234')
  })

  it.each(['exchange', 'refresh'] as const)(
    'maps Google invalid_client during %s and excludes provider response details from logs',
    async (operation) => {
      const service = googleService()
      const client = googleOAuthClient(service)
      const failure = googleInvalidClientError()

      if (operation === 'exchange') {
        vi.spyOn(client, 'getToken').mockRejectedValueOnce(failure)
        await expect(service.exchangeCodeForTokens('authorization-code')).rejects.toMatchObject({
          code: 'google_oauth_client_secret_invalid',
          userMessage:
            'Google client secret invalid or expired — rotate it in Settings > Integrations',
        })
      } else {
        vi.spyOn(client, 'refreshAccessToken').mockRejectedValueOnce(failure)
        await expect(service.refreshAccessToken('refresh-token-sentinel')).rejects.toMatchObject({
          code: 'google_oauth_client_secret_invalid',
          userMessage:
            'Google client secret invalid or expired — rotate it in Settings > Integrations',
        })
      }

      const logged = JSON.stringify(consoleError.mock.calls)
      expect(logged).toContain('invalid_client')
      expect(logged).toContain('401')
      expect(logged).not.toContain('test-only-secret-sentinel')
      expect(logged).not.toContain('provider-token-sentinel')
      expect(logged).not.toContain('refresh-token-sentinel')
      expect(logged).not.toContain('error_description')
    }
  )
})
