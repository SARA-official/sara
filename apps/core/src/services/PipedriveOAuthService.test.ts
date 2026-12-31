import { beforeEach, describe, expect, it, vi } from 'vitest'
const mocks = vi.hoisted(() => ({ fetch: vi.fn() }))
vi.mock('./providerEgress', () => ({ providerFetch: mocks.fetch }))
import { PipedriveOAuthService, normalizePipedriveApiDomain } from './PipedriveOAuthService'
import { connectorOAuthProvider, getConnectorOAuthProfile } from './ConnectorOAuthProfiles'
import type { ResolvedOAuthClientConfig } from './OAuthClientConfigService'

const service = new PipedriveOAuthService()
const config = (provider: 'pipedrive' | 'hubspot') => ({
  provider, scope: 'tenant', client_id: 'TEST-client', client_secret: 'TEST-secret',
  redirect_uri: `https://test.example/api/connectors/oauth/${provider}/callback`,
}) as ResolvedOAuthClientConfig
const pipedriveResponse = { access_token: 'TEST-access', refresh_token: 'TEST-refresh',
  token_type: 'bearer', scope: 'base deals:read contacts:read', expires_in: 3600,
  api_domain: 'https://test.pipedrive.com' }
const hubspotResponse = { access_token: 'TEST-access', refresh_token: 'TEST-refresh',
  token_type: 'bearer', scopes: ['oauth', 'crm.objects.contacts.read'], expires_in: 1800, hub_id: 123 }
beforeEach(() => vi.clearAllMocks())

describe('11.8 S1 connector OAuth profiles', () => {
  it('preserves Pipedrive authorization and Basic-auth token exchange', async () => {
    expect(service.buildAuthorizationUrl({ config: config('pipedrive'), state: 'TEST-state',
      scopes: getConnectorOAuthProfile('pipedrive').defaultScopes })).toBe(
      'https://oauth.pipedrive.com/oauth/authorize?client_id=TEST-client&redirect_uri=https%3A%2F%2Ftest.example%2Fapi%2Fconnectors%2Foauth%2Fpipedrive%2Fcallback&response_type=code&state=TEST-state&scope=base+deals%3Aread+contacts%3Aread')
    mocks.fetch.mockResolvedValue(new Response(JSON.stringify(pipedriveResponse)))
    const tokens = await service.exchangeAuthorizationCode({ config: config('pipedrive'), code: 'TEST-code' })
    expect(tokens).toMatchObject({ apiDomain: 'https://test.pipedrive.com', scopes: ['base', 'deals:read', 'contacts:read'] })
    const [url, init, options] = mocks.fetch.mock.calls[0]!
    expect(url).toBe('https://oauth.pipedrive.com/oauth/token')
    expect(init.headers.authorization).toBe(`Basic ${Buffer.from('TEST-client:TEST-secret').toString('base64')}`)
    expect(init.body.toString()).toBe('grant_type=authorization_code&code=TEST-code&redirect_uri=https%3A%2F%2Ftest.example%2Fapi%2Fconnectors%2Foauth%2Fpipedrive%2Fcallback')
    expect(options.serverPurpose).toBe('pipedrive_oauth_token')
  })

  it('uses HubSpot form credentials, scopes and hub identity without api_domain', async () => {
    mocks.fetch.mockImplementation(async () => new Response(JSON.stringify(hubspotResponse)))
    for (const grant of [
      service.exchangeAuthorizationCode({ config: config('hubspot'), code: 'TEST-code' }),
      service.refreshAccessToken({ config: config('hubspot'), refreshToken: 'TEST-refresh' }),
    ]) {
      await expect(grant).resolves.toMatchObject({ apiDomain: 'https://api.hubapi.com',
        scopes: ['crm.objects.contacts.read'], providerIdentity: { providerUserId: '123', providerCompanyId: '123' } })
    }
    for (const [url, init, options] of mocks.fetch.mock.calls) {
      expect(url).toBe('https://api.hubapi.com/oauth/v1/token')
      expect(init.body.get('client_id')).toBe('TEST-client')
      expect(init.body.get('client_secret')).toBe('TEST-secret')
      expect(init.headers.authorization).toBeUndefined()
      expect(options.serverPurpose).toBe('hubspot_oauth_token')
    }
    expect(new URL(service.buildAuthorizationUrl({ config: config('hubspot'), state: 'TEST-state',
      scopes: ['crm.objects.contacts.read'] })).origin).toBe('https://app.hubspot.com')
  })

  it('fails closed on missing HubSpot identity/scopes and unsafe Pipedrive domains', async () => {
    for (const response of [{ ...hubspotResponse, hub_id: undefined }, { ...hubspotResponse, scopes: undefined }]) {
      mocks.fetch.mockResolvedValueOnce(new Response(JSON.stringify(response)))
      await expect(service.exchangeAuthorizationCode({ config: config('hubspot'), code: 'TEST-code' })).rejects.toThrow()
    }
    for (const value of ['https://evil.example', 'https://pipedrive.com', 'https://test.pipedrive.com@evil.example', 'http://test.pipedrive.com']) {
      expect(() => normalizePipedriveApiDomain(value)).toThrow()
    }
    expect(() => getConnectorOAuthProfile('unknown')).toThrow()
    expect(connectorOAuthProvider({ owner_scope: 'tenant', manifest_json: { profile: 'managed', auth_profiles: [{ kind: 'oauth2', provider_profile: 'hubspot' }] } })).toBeNull()
    await expect(service.refreshAccessToken({ config: { ...config('hubspot'), scope: 'platform' }, refreshToken: 'TEST-refresh' })).rejects.toThrow()
  })

  it('classifies invalid_grant without exposing provider error bodies', async () => {
    mocks.fetch.mockResolvedValue(new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'TEST-sensitive' }), { status: 400 }))
    await expect(service.refreshAccessToken({ config: config('hubspot'), refreshToken: 'TEST-refresh' }))
      .rejects.toMatchObject({ code: 'invalid_grant', message: 'Pipedrive OAuth request failed with HTTP 400.' })
  })
})
