/**
 * Microsoft Graph OAuth 2.0 Authentication Service
 *
 * Handles OAuth flow for Microsoft 365 integrations (Outlook Calendar, People Contacts).
 */

import { Client } from '@microsoft/microsoft-graph-client'
import 'isomorphic-fetch'
import { redactSensitiveErrorMessage, redactSensitiveForLog } from './logging/SensitiveLogRedaction'
import { providerFetch } from './providerEgress'

const MICROSOFT_OAUTH_ERRORS = new Set([
  'access_denied',
  'invalid_client',
  'invalid_grant',
  'interaction_required',
  'consent_required',
  'invalid_request',
  'invalid_scope',
  'server_error',
  'temporarily_unavailable',
  'unauthorized_client',
  'unsupported_grant_type',
])
const MICROSOFT_INVALID_CLIENT_ERROR_CODES = new Set([7000215, 7000222])

export const MICROSOFT_OAUTH_CLIENT_SECRET_INVALID_CODE = 'microsoft_oauth_client_secret_invalid'
export const MICROSOFT_OAUTH_CLIENT_SECRET_INVALID_MESSAGE =
  'Microsoft client secret invalid or expired — rotate it in Settings > Integrations'

export class MicrosoftOAuthClientSecretInvalidError extends Error {
  readonly code = MICROSOFT_OAUTH_CLIENT_SECRET_INVALID_CODE
  readonly userMessage = MICROSOFT_OAUTH_CLIENT_SECRET_INVALID_MESSAGE

  constructor(operation: 'exchange' | 'refresh') {
    super(
      operation === 'exchange'
        ? 'Failed to exchange authorization code for tokens'
        : 'Failed to refresh access token: invalid_client'
    )
    this.name = 'MicrosoftOAuthClientSecretInvalidError'
  }
}

interface MicrosoftOAuthProviderFailure {
  status: number
  error?: string
  errorCodes: number[]
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sanitizeMicrosoftOAuthError(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return MICROSOFT_OAUTH_ERRORS.has(normalized) ? normalized : undefined
}

function sanitizeMicrosoftErrorCodes(value: unknown): number[] {
  if (!Array.isArray(value)) return []

  return [
    ...new Set(
      value
        .map((code) => {
          if (
            typeof code === 'number' &&
            Number.isSafeInteger(code) &&
            /^\d{5,8}$/u.test(String(code))
          ) {
            return code
          }
          if (typeof code === 'string' && /^\d{5,8}$/u.test(code)) return Number(code)
          return undefined
        })
        .filter((code): code is number => code !== undefined)
    ),
  ].slice(0, 8)
}

async function readMicrosoftOAuthProviderFailure(
  response: Response
): Promise<MicrosoftOAuthProviderFailure> {
  let body: unknown
  try {
    body = await response.json()
  } catch {
    body = undefined
  }

  return {
    status: response.status,
    error: isJsonObject(body) ? sanitizeMicrosoftOAuthError(body.error) : undefined,
    errorCodes: isJsonObject(body) ? sanitizeMicrosoftErrorCodes(body.error_codes) : [],
  }
}

function isMicrosoftInvalidClient(failure: MicrosoftOAuthProviderFailure): boolean {
  return (
    failure.error === 'invalid_client' ||
    failure.errorCodes.some((code) => MICROSOFT_INVALID_CLIENT_ERROR_CODES.has(code))
  )
}

function logMicrosoftOAuthFailure(
  operation: 'exchange' | 'refresh',
  failure: MicrosoftOAuthProviderFailure | undefined
): void {
  const safeDetails = failure
    ? {
        status: failure.status,
        error: failure.error ?? 'unknown',
        error_codes: failure.errorCodes,
      }
    : { error: 'unknown' }
  const action = operation === 'exchange' ? 'exchanging code for tokens' : 'refreshing access token'
  console.error(`[MicrosoftAuthService] Error ${action}:`, safeDetails)
}

function isPlaceholderValue(value: string): boolean {
  const normalized = value.trim().toLowerCase()
  if (!normalized) return true
  return (
    normalized === 'your-application-id' ||
    normalized === 'your-client-secret' ||
    normalized === 'your_microsoft_client_id' ||
    normalized === 'your_microsoft_client_secret' ||
    normalized === 'changeme' ||
    normalized.includes('your-') ||
    normalized.includes('your_') ||
    normalized.includes('placeholder')
  )
}

export interface MicrosoftOAuthClientConfig {
  clientId: string
  clientSecret: string
  tenantId: string
  redirectUri: string
}

export const MICROSOFT_SCOPES = {
  CALENDAR: ['Calendars.ReadWrite', 'Calendars.ReadWrite.Shared'],
  CONTACTS: ['Contacts.ReadWrite', 'Contacts.ReadWrite.Shared'],
  MAIL: ['Mail.ReadWrite', 'Mail.Send'],
  ALL: [
    'offline_access',
    'Calendars.ReadWrite',
    'Calendars.ReadWrite.Shared',
    'Contacts.ReadWrite',
    'Contacts.ReadWrite.Shared',
    'Mail.ReadWrite',
    'Mail.Send',
    'User.Read',
  ],
} as const

export interface MicrosoftTokens {
  access_token: string
  refresh_token: string
  expiry_date: number
  scope: string
  token_type: string
}

export interface MicrosoftUserInfo {
  id: string
  displayName: string
  mail: string
  userPrincipalName: string
}

function requireStringField(
  data: Record<string, unknown>,
  field: string,
  options: { allowEmpty?: boolean } = {}
): string {
  const value = data[field]
  if (typeof value !== 'string' || (!options.allowEmpty && !value.trim())) {
    throw new Error(`Microsoft token response has an invalid ${field} field`)
  }
  return value
}

function requirePositiveNumberField(data: Record<string, unknown>, field: string): number {
  const value = data[field]
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`Microsoft token response has an invalid ${field} field`)
  }
  return value
}

export class MicrosoftAuthService {
  private readonly clientId: string
  private readonly clientSecret: string
  private readonly tenantId: string
  readonly redirectUri: string

  constructor(config: MicrosoftOAuthClientConfig) {
    this.clientId = config.clientId
    this.clientSecret = config.clientSecret
    this.tenantId = config.tenantId
    this.redirectUri = config.redirectUri
  }

  isConfigured(): boolean {
    return this.getConfigurationIssues().length === 0
  }

  getConfigurationIssues(): string[] {
    const issues: string[] = []
    if (isPlaceholderValue(this.clientId)) {
      issues.push('Microsoft client ID is missing or still set to a placeholder value')
    }
    if (isPlaceholderValue(this.clientSecret)) {
      issues.push('Microsoft client secret is missing or still set to a placeholder value')
    }
    if (!this.redirectUri?.trim()) {
      issues.push('Microsoft redirect URI is missing')
    }
    return issues
  }

  async getAuthUrl(
    state: string,
    scopes: readonly string[] = MICROSOFT_SCOPES.ALL
  ): Promise<string> {
    try {
      const scope = scopes.join(' ')
      const authUrl = new URL(
        `https://login.microsoftonline.com/${this.tenantId}/oauth2/v2.0/authorize`
      )

      authUrl.searchParams.append('client_id', this.clientId)
      authUrl.searchParams.append('response_type', 'code')
      authUrl.searchParams.append('redirect_uri', this.redirectUri)
      authUrl.searchParams.append('scope', scope)
      authUrl.searchParams.append('state', state)
      authUrl.searchParams.append('response_mode', 'query')
      authUrl.searchParams.append('prompt', 'consent')

      return authUrl.toString()
    } catch (error) {
      console.error(
        '[MicrosoftAuthService] Error generating auth URL:',
        redactSensitiveForLog(error)
      )
      throw new Error('Failed to generate Microsoft authorization URL')
    }
  }

  async exchangeCodeForTokens(code: string): Promise<MicrosoftTokens> {
    let providerFailure: MicrosoftOAuthProviderFailure | undefined
    try {
      const tokenUrl = `https://login.microsoftonline.com/${this.tenantId}/oauth2/v2.0/token`
      const response = await providerFetch(
        tokenUrl,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            client_id: this.clientId,
            client_secret: this.clientSecret,
            code,
            redirect_uri: this.redirectUri,
            grant_type: 'authorization_code',
          }),
        },
        { serverPurpose: 'microsoft_oauth_token' }
      )

      if (!response.ok) {
        providerFailure = await readMicrosoftOAuthProviderFailure(response)
        throw new Error(`Token exchange failed with provider status ${response.status}`)
      }

      const data: unknown = await response.json()
      if (!isJsonObject(data)) {
        throw new Error('Microsoft token response is not a JSON object')
      }
      return {
        access_token: requireStringField(data, 'access_token'),
        refresh_token: requireStringField(data, 'refresh_token'),
        expiry_date: Date.now() + requirePositiveNumberField(data, 'expires_in') * 1000,
        scope: requireStringField(data, 'scope', { allowEmpty: true }),
        token_type: requireStringField(data, 'token_type'),
      }
    } catch {
      logMicrosoftOAuthFailure('exchange', providerFailure)
      if (providerFailure && isMicrosoftInvalidClient(providerFailure)) {
        throw new MicrosoftOAuthClientSecretInvalidError('exchange')
      }
      throw new Error('Failed to exchange authorization code for tokens')
    }
  }

  async refreshAccessToken(
    refreshToken: string
  ): Promise<{ access_token: string; expiry_date: number; refresh_token?: string }> {
    let providerFailure: MicrosoftOAuthProviderFailure | undefined
    try {
      const tokenUrl = `https://login.microsoftonline.com/${this.tenantId}/oauth2/v2.0/token`

      const response = await providerFetch(
        tokenUrl,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/x-www-form-urlencoded',
          },
          body: new URLSearchParams({
            client_id: this.clientId,
            client_secret: this.clientSecret,
            refresh_token: refreshToken,
            grant_type: 'refresh_token',
          }),
        },
        { serverPurpose: 'microsoft_oauth_token' }
      )

      if (!response.ok) {
        providerFailure = await readMicrosoftOAuthProviderFailure(response)
        throw new Error(`Token refresh failed with provider status ${response.status}`)
      }

      const data: unknown = await response.json()
      if (!isJsonObject(data)) {
        throw new Error('Microsoft token response is not a JSON object')
      }
      return {
        access_token: requireStringField(data, 'access_token'),
        expiry_date: Date.now() + requirePositiveNumberField(data, 'expires_in') * 1000,
        // Microsoft hands out a new refresh token with each refresh. The old one expires 90 days
        // after it was issued, however often it was used, so the caller must keep the new one.
        ...(typeof data.refresh_token === 'string' && data.refresh_token ? { refresh_token: data.refresh_token } : {}),
      }
    } catch (error) {
      logMicrosoftOAuthFailure('refresh', providerFailure)
      if (providerFailure && isMicrosoftInvalidClient(providerFailure)) {
        throw new MicrosoftOAuthClientSecretInvalidError('refresh')
      }
      const detail = redactSensitiveErrorMessage(error)
      throw Object.assign(new Error(`Failed to refresh access token: ${detail}`), { code: providerFailure?.error })
    }
  }

  async revokeToken(_accessToken: string): Promise<void> {
    // Microsoft does not offer an OAuth revoke endpoint for this flow.
  }

  async getUserInfo(accessToken: string): Promise<MicrosoftUserInfo> {
    try {
      const client = Client.initWithMiddleware({
        authProvider: {
          getAccessToken: async () => accessToken,
        },
      })

      const user = await client.api('/me').get()

      return {
        id: user.id,
        displayName: user.displayName,
        mail: user.mail,
        userPrincipalName: user.userPrincipalName,
      }
    } catch (error) {
      console.error('[MicrosoftAuthService] Error getting user info:', redactSensitiveForLog(error))
      throw new Error('Failed to get user info')
    }
  }

  async validateToken(accessToken: string): Promise<boolean> {
    try {
      const client = Client.initWithMiddleware({
        authProvider: {
          getAccessToken: async () => accessToken,
        },
      })

      await client.api('/me').select(['id']).get()
      return true
    } catch (error) {
      console.error('[MicrosoftAuthService] Token validation failed:', redactSensitiveForLog(error))
      return false
    }
  }

  createGraphClient(accessToken: string): Client {
    return Client.initWithMiddleware({
      authProvider: {
        getAccessToken: async () => accessToken,
      },
    })
  }
}

export function createMicrosoftAuthService(
  config: MicrosoftOAuthClientConfig
): MicrosoftAuthService {
  return new MicrosoftAuthService(config)
}
