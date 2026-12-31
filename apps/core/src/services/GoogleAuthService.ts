/**
 * Google OAuth 2.0 Authentication Service
 *
 * Handles OAuth flow for Google Workspace integrations (Calendar, Contacts, Gmail).
 */

import { OAuth2Client } from 'google-auth-library'
import { google } from 'googleapis'
import {
  redactSensitiveErrorMessage,
  redactSensitiveForLog,
} from './logging/SensitiveLogRedaction'

const GOOGLE_OAUTH_ERRORS = new Set([
  'access_denied',
  'invalid_client',
  'invalid_grant',
  'invalid_request',
  'invalid_scope',
  'server_error',
  'temporarily_unavailable',
  'unauthorized_client',
  'unsupported_grant_type',
])

export const GOOGLE_OAUTH_CLIENT_SECRET_INVALID_CODE = 'google_oauth_client_secret_invalid'
export const GOOGLE_OAUTH_CLIENT_SECRET_INVALID_MESSAGE =
  'Google client secret invalid or expired — rotate it in Settings > Integrations'

export class GoogleOAuthClientSecretInvalidError extends Error {
  readonly code = GOOGLE_OAUTH_CLIENT_SECRET_INVALID_CODE
  readonly userMessage = GOOGLE_OAUTH_CLIENT_SECRET_INVALID_MESSAGE

  constructor(operation: 'exchange' | 'refresh') {
    super(
      operation === 'exchange'
        ? 'Failed to exchange authorization code for tokens'
        : 'Failed to refresh access token: invalid_client'
    )
    this.name = 'GoogleOAuthClientSecretInvalidError'
  }
}

interface GoogleOAuthProviderFailure {
  status?: number
  error?: string
}

function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function sanitizeGoogleOAuthError(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const normalized = value.trim().toLowerCase()
  return GOOGLE_OAUTH_ERRORS.has(normalized) ? normalized : undefined
}

function readGoogleOAuthProviderFailure(error: unknown): GoogleOAuthProviderFailure {
  if (!isJsonObject(error)) return {}

  const response = isJsonObject(error.response) ? error.response : undefined
  const data = response && isJsonObject(response.data) ? response.data : undefined
  const nestedError = data?.error
  const errorObject = isJsonObject(nestedError) ? nestedError : undefined
  const providerError = sanitizeGoogleOAuthError(
    typeof nestedError === 'string' ? nestedError : errorObject?.code ?? errorObject?.status
  )
  const status = response?.status

  return {
    ...(typeof status === 'number' && Number.isInteger(status) ? { status } : {}),
    error: providerError,
  }
}

function logGoogleOAuthFailure(
  operation: 'exchange' | 'refresh',
  failure: GoogleOAuthProviderFailure
): void {
  const safeDetails = {
    ...(failure.status !== undefined ? { status: failure.status } : {}),
    error: failure.error ?? 'unknown',
  }
  const action = operation === 'exchange' ? 'exchanging code for tokens' : 'refreshing access token'
  console.error(`[GoogleAuthService] Error ${action}:`, safeDetails)
}

function isPlaceholderValue(value: string): boolean {
  const normalized = value.trim().toLowerCase()
  if (!normalized) return true
  return (
    normalized === 'your-google-client-id' ||
    normalized === 'your-google-client-secret' ||
    normalized === 'your_google_client_id' ||
    normalized === 'your_google_client_secret' ||
    normalized === 'changeme' ||
    normalized.includes('your-') ||
    normalized.includes('your_') ||
    normalized.includes('placeholder')
  )
}

export interface GoogleOAuthClientConfig {
  clientId: string
  clientSecret: string
  redirectUri: string
}

// OAuth scopes for different Google services
export const GOOGLE_SCOPES = {
  IDENTITY: ['openid', 'email', 'profile'],
  CALENDAR: [
    'https://www.googleapis.com/auth/calendar.events',
    'https://www.googleapis.com/auth/calendar',
  ],
  CONTACTS: [
    'https://www.googleapis.com/auth/contacts',
    'https://www.googleapis.com/auth/contacts.other.readonly',
  ],
  GMAIL: [
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/gmail.modify',
  ],
  ALL: [
    'openid',
    'email',
    'profile',
    'https://www.googleapis.com/auth/calendar.events',
    'https://www.googleapis.com/auth/calendar',
    'https://www.googleapis.com/auth/contacts',
    'https://www.googleapis.com/auth/contacts.other.readonly',
    'https://www.googleapis.com/auth/gmail.readonly',
    'https://www.googleapis.com/auth/gmail.modify',
  ],
} as const

export interface GoogleTokens {
  access_token: string
  refresh_token: string
  expiry_date: number
  scope: string
  token_type: string
  id_token?: string
}

export interface GoogleUserInfo {
  id: string
  email: string
  name: string
  picture: string
}

export class GoogleAuthService {
  private oauth2Client: OAuth2Client
  private readonly clientId: string
  private readonly clientSecret: string
  readonly redirectUri: string

  constructor(config: GoogleOAuthClientConfig) {
    this.clientId = config.clientId
    this.clientSecret = config.clientSecret
    this.redirectUri = config.redirectUri

    this.oauth2Client = new OAuth2Client(this.clientId, this.clientSecret, this.redirectUri)
  }

  getConfigurationIssues(): string[] {
    const issues: string[] = []
    if (isPlaceholderValue(this.clientId)) {
      issues.push('Google client ID is missing or still set to placeholder')
    }

    if (isPlaceholderValue(this.clientSecret)) {
      issues.push('Google client secret is missing or still set to placeholder')
    }

    if (!this.redirectUri?.trim()) {
      issues.push('Google redirect URI is missing')
    }

    return issues
  }

  async getAuthUrl(state: string, scopes: readonly string[] = GOOGLE_SCOPES.ALL): Promise<string> {
    try {
      const authUrl = this.oauth2Client.generateAuthUrl({
        access_type: 'offline',
        scope: [...scopes],
        state,
        prompt: 'consent',
      })

      return authUrl
    } catch (error) {
      console.error('[GoogleAuthService] Error generating auth URL:', redactSensitiveForLog(error))
      throw new Error('Failed to generate Google authorization URL')
    }
  }

  async exchangeCodeForTokens(code: string): Promise<GoogleTokens> {
    try {
      const { tokens } = await this.oauth2Client.getToken(code)

      if (!tokens.access_token) {
        throw new Error('No access token returned from Google')
      }

      return {
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token || '',
        expiry_date: tokens.expiry_date || Date.now() + 3600 * 1000,
        scope: tokens.scope || '',
        token_type: tokens.token_type || 'Bearer',
        id_token: tokens.id_token || undefined,
      }
    } catch (error) {
      const providerFailure = readGoogleOAuthProviderFailure(error)
      logGoogleOAuthFailure('exchange', providerFailure)
      if (providerFailure.error === 'invalid_client') {
        throw new GoogleOAuthClientSecretInvalidError('exchange')
      }
      throw new Error('Failed to exchange authorization code for tokens')
    }
  }

  async refreshAccessToken(
    refreshToken: string
  ): Promise<{ access_token: string; expiry_date: number }> {
    try {
      this.oauth2Client.setCredentials({ refresh_token: refreshToken })
      const { credentials } = await this.oauth2Client.refreshAccessToken()

      if (!credentials.access_token) {
        throw new Error('No access token returned from refresh')
      }

      return {
        access_token: credentials.access_token,
        expiry_date: credentials.expiry_date || Date.now() + 3600 * 1000,
      }
    } catch (error) {
      const providerFailure = readGoogleOAuthProviderFailure(error)
      logGoogleOAuthFailure('refresh', providerFailure)
      if (providerFailure.error === 'invalid_client') {
        throw new GoogleOAuthClientSecretInvalidError('refresh')
      }
      const detail = redactSensitiveErrorMessage(error)
      throw Object.assign(new Error(`Failed to refresh access token: ${detail}`), { code: providerFailure?.error })
    }
  }

  async revokeToken(accessToken: string): Promise<void> {
    try {
      await this.oauth2Client.revokeToken(accessToken)
    } catch (error) {
      console.error('[GoogleAuthService] Error revoking token:', redactSensitiveForLog(error))
    }
  }

  async getUserInfo(accessToken: string): Promise<GoogleUserInfo> {
    try {
      const oauth2 = google.oauth2({ version: 'v2', auth: this.oauth2Client })
      this.oauth2Client.setCredentials({ access_token: accessToken })

      const { data } = await oauth2.userinfo.get()
      if (!data.id || !data.email) {
        throw new Error('Invalid user info response')
      }

      return {
        id: data.id,
        email: data.email,
        name: data.name || '',
        picture: data.picture || '',
      }
    } catch (error) {
      console.error('[GoogleAuthService] Error fetching user info:', redactSensitiveForLog(error))
      throw new Error('Failed to fetch user info')
    }
  }

  async getUserInfoFromIdToken(idToken: string): Promise<GoogleUserInfo> {
    try {
      const ticket = await this.oauth2Client.verifyIdToken({
        idToken,
        audience: this.clientId || undefined,
      })
      const payload = ticket.getPayload()
      if (!payload?.sub || !payload?.email) {
        throw new Error('Invalid ID token payload')
      }

      return {
        id: payload.sub,
        email: payload.email,
        name: payload.name || '',
        picture: payload.picture || '',
      }
    } catch (error) {
      console.error('[GoogleAuthService] Error decoding ID token:', redactSensitiveForLog(error))
      throw new Error('Failed to parse ID token')
    }
  }

  async validateToken(accessToken: string): Promise<boolean> {
    try {
      await this.getUserInfo(accessToken)
      return true
    } catch {
      return false
    }
  }

  isConfigured(): boolean {
    return this.getConfigurationIssues().length === 0
  }
}

export function createGoogleAuthService(config: GoogleOAuthClientConfig): GoogleAuthService {
  return new GoogleAuthService(config)
}
