import { getConnectorOAuthProfile, CONNECTOR_OAUTH_PROFILES, normalizePipedriveApiDomain } from './ConnectorOAuthProfiles'
import { providerFetch } from './providerEgress'
import type { ResolvedOAuthClientConfig } from './OAuthClientConfigService'

const MAX_OAUTH_RESPONSE_BYTES = 256 * 1024
export const PIPEDRIVE_OAUTH_DEFAULT_SCOPES = CONNECTOR_OAUTH_PROFILES.pipedrive.defaultScopes

export interface PipedriveOAuthTokenSet {
  accessToken: string
  refreshToken: string
  tokenType: 'Bearer'
  scopes: string[]
  expiresAt: Date
  apiDomain: string
  providerIdentity?: PipedriveOAuthIdentity
}

export interface PipedriveOAuthIdentity {
  providerUserId: string
  providerCompanyId: string
  email: string | null
}

export { normalizePipedriveApiDomain } from './ConnectorOAuthProfiles'

function requireText(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error(`Pipedrive OAuth response is missing ${field}.`)
  }
  return value.trim()
}

function requireIdentifier(value: unknown, field: string): string {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return String(value)
  return requireText(value, field)
}

function parseScopes(value: unknown): string[] {
  const scopes = Array.isArray(value)
    ? value
    : typeof value === 'string'
      ? value.split(/[\s,]+/u)
      : []
  const normalized = Array.from(
    new Set(
      scopes
        .filter((scope): scope is string => typeof scope === 'string')
        .map((scope) => scope.trim())
        .filter(Boolean)
    )
  )
  if (normalized.length === 0) throw new Error('Pipedrive OAuth response did not grant any scopes.')
  return normalized
}

function readTokenSet(value: unknown, provider: string): PipedriveOAuthTokenSet {
  const response = value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {}
  const profile = getConnectorOAuthProfile(provider)
  const providerIdentity = profile.readIdentity(response)
  const expiresIn = Number(response.expires_in)
  if (!Number.isSafeInteger(expiresIn) || expiresIn <= 0 || expiresIn > 365 * 24 * 60 * 60) {
    throw new Error('Pipedrive OAuth response has an invalid token lifetime.')
  }
  const tokenType = requireText(response.token_type, 'token type')
  if (tokenType.toLowerCase() !== 'bearer') {
    throw new Error('Pipedrive OAuth returned an unsupported token type.')
  }
  return {
    accessToken: requireText(response.access_token, 'access token'),
    refreshToken: requireText(response.refresh_token, 'refresh token'),
    tokenType: 'Bearer',
    scopes: parseScopes(profile.readScopes(response)),
    expiresAt: new Date(Date.now() + expiresIn * 1000),
    apiDomain: profile.readApiDomain(response),
    ...(providerIdentity ? { providerIdentity } : {}),
  }
}

async function readJsonResponse(response: Response): Promise<unknown> {
  if (!response.ok) {
    // Provider error bodies can echo credentials or authorization codes; do not expose them.
    const error = new Error(`Pipedrive OAuth request failed with HTTP ${response.status}.`) as Error & { code?: string }
    try {
      const body: unknown = await response.json()
      if (body && typeof body === 'object' && 'error' in body && body.error === 'invalid_grant') error.code = 'invalid_grant'
    } catch { /* The HTTP status is sufficient for malformed error responses. */ }
    throw error
  }
  try {
    return await response.json()
  } catch {
    throw new Error('Pipedrive OAuth returned an invalid response.')
  }
}

function basicAuthorization(config: ResolvedOAuthClientConfig): string {
  return `Basic ${Buffer.from(`${config.client_id}:${config.client_secret}`).toString('base64')}`
}

export class PipedriveOAuthService {
  buildAuthorizationUrl(input: {
    config: ResolvedOAuthClientConfig
    state: string
    scopes: readonly string[]
  }): string {
    if (input.config.scope !== 'tenant') {
      throw new Error('A tenant-owned Pipedrive OAuth app is required.')
    }
    const scopes = Array.from(new Set(input.scopes.map((scope) => scope.trim()).filter(Boolean)))
    if (scopes.length === 0) throw new Error('Pipedrive OAuth requires at least one requested scope.')
    const url = new URL(getConnectorOAuthProfile(input.config.provider).authorizeUrl)
    url.searchParams.set('client_id', input.config.client_id)
    url.searchParams.set('redirect_uri', input.config.redirect_uri)
    url.searchParams.set('response_type', 'code')
    url.searchParams.set('state', input.state)
    url.searchParams.set('scope', scopes.join(' '))
    return url.toString()
  }

  async exchangeAuthorizationCode(input: {
    config: ResolvedOAuthClientConfig
    code: string
  }): Promise<PipedriveOAuthTokenSet> {
    if (input.config.scope !== 'tenant') {
      throw new Error('A tenant-owned Pipedrive OAuth app is required.')
    }
    const code = input.code.trim()
    if (!code) throw new Error('Pipedrive OAuth authorization code is missing.')
    const body = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: input.config.redirect_uri,
    })
    if (getConnectorOAuthProfile(input.config.provider).clientAuthentication === 'body') {
      body.set('client_id', input.config.client_id)
      body.set('client_secret', input.config.client_secret)
    }
    const response = await providerFetch(
      getConnectorOAuthProfile(input.config.provider).tokenUrl,
      {
        method: 'POST',
        headers: {
          ...(getConnectorOAuthProfile(input.config.provider).clientAuthentication === 'basic' ? { authorization: basicAuthorization(input.config) } : {}),
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body,
      },
      { serverPurpose: getConnectorOAuthProfile(input.config.provider).tokenPurpose, maxBytes: MAX_OAUTH_RESPONSE_BYTES }
    )
    return readTokenSet(await readJsonResponse(response), input.config.provider)
  }

  async refreshAccessToken(input: {
    config: ResolvedOAuthClientConfig
    refreshToken: string
  }): Promise<PipedriveOAuthTokenSet> {
    if (input.config.scope !== 'tenant') {
      throw new Error('A tenant-owned Pipedrive OAuth app is required.')
    }
    const refreshToken = input.refreshToken.trim()
    if (!refreshToken) throw new Error('Pipedrive OAuth refresh token is missing.')
    const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: refreshToken })
    if (getConnectorOAuthProfile(input.config.provider).clientAuthentication === 'body') {
      body.set('client_id', input.config.client_id)
      body.set('client_secret', input.config.client_secret)
    }
    const response = await providerFetch(
      getConnectorOAuthProfile(input.config.provider).tokenUrl,
      {
        method: 'POST',
        headers: {
          ...(getConnectorOAuthProfile(input.config.provider).clientAuthentication === 'basic' ? { authorization: basicAuthorization(input.config) } : {}),
          'content-type': 'application/x-www-form-urlencoded',
          accept: 'application/json',
        },
        body,
      },
      { serverPurpose: getConnectorOAuthProfile(input.config.provider).tokenPurpose, maxBytes: MAX_OAUTH_RESPONSE_BYTES }
    )
    return readTokenSet(await readJsonResponse(response), input.config.provider)
  }

  async getCurrentUser(input: {
    apiDomain: string
    accessToken: string
  }): Promise<PipedriveOAuthIdentity> {
    const apiDomain = normalizePipedriveApiDomain(input.apiDomain)
    const accessToken = input.accessToken.trim()
    if (!accessToken) throw new Error('Pipedrive OAuth access token is missing.')
    const response = await providerFetch(
      `${apiDomain}/api/v1/users/me`,
      {
        method: 'GET',
        headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
      },
      { serverPurpose: 'pipedrive_oauth_identity', maxBytes: MAX_OAUTH_RESPONSE_BYTES }
    )
    const body = await readJsonResponse(response)
    const envelope = body && typeof body === 'object' && !Array.isArray(body)
      ? body as Record<string, unknown>
      : {}
    if (envelope.success !== true) throw new Error('Pipedrive identity verification failed.')
    const data = envelope.data && typeof envelope.data === 'object' && !Array.isArray(envelope.data)
      ? envelope.data as Record<string, unknown>
      : {}
    const companyId = data.company_id ?? data.companyId
    const email = typeof data.email === 'string' && data.email.trim() ? data.email.trim() : null
    return {
      providerUserId: requireIdentifier(data.id, 'user identity'),
      providerCompanyId: requireIdentifier(companyId, 'company identity'),
      email,
    }
  }
}

export const pipedriveOAuthService = new PipedriveOAuthService()
