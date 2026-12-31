/** Fixed, Core-owned OAuth provider metadata; never derived from tenant input. */
export type ConnectorOAuthProvider = 'pipedrive' | 'hubspot'

export interface ConnectorOAuthIdentity {
  providerUserId: string
  providerCompanyId: string
  email: string | null
}

function hubspotIdentity(response: Record<string, unknown>): ConnectorOAuthIdentity {
  // HubSpot authorizes the portal (hub), rather than a Pipedrive user/company pair.
  const id = response.hub_id
  if (!((typeof id === 'number' && Number.isSafeInteger(id) && id > 0) ||
        (typeof id === 'string' && /^[1-9][0-9]*$/.test(id)))) {
    throw new Error('HubSpot OAuth response did not include a valid account identity.')
  }
  return { providerUserId: String(id), providerCompanyId: String(id), email: null }
}

export function normalizePipedriveApiDomain(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new Error('Pipedrive OAuth response did not include a valid company API domain.')
  }
  let url: URL
  try {
    url = new URL(value.trim())
  } catch {
    throw new Error('Pipedrive OAuth response did not include a valid company API domain.')
  }
  const hostname = url.hostname.toLowerCase()
  if (
    url.protocol !== 'https:' ||
    url.username ||
    url.password ||
    (url.port && url.port !== '443') ||
    url.search ||
    url.hash ||
    (url.pathname !== '/' && url.pathname !== '') ||
    hostname === 'pipedrive.com' ||
    !hostname.endsWith('.pipedrive.com')
  ) {
    throw new Error('Pipedrive OAuth response did not include a valid company API domain.')
  }
  return `https://${hostname}`
}


export const CONNECTOR_OAUTH_PROFILES = {
  pipedrive: {
    authorizeUrl: 'https://oauth.pipedrive.com/oauth/authorize',
    tokenUrl: 'https://oauth.pipedrive.com/oauth/token',
    defaultScopes: ['base', 'deals:read', 'contacts:read'],
    clientAuthentication: 'basic',
    tokenPurpose: 'pipedrive_oauth_token',
    readIdentity: (_response: Record<string, unknown>): ConnectorOAuthIdentity | undefined => undefined,
    normalizeApiDomain: normalizePipedriveApiDomain,
    readApiDomain: (response: Record<string, unknown>) => normalizePipedriveApiDomain(response.api_domain),
    readScopes: (response: Record<string, unknown>) => response.scope,
  },
  hubspot: {
    authorizeUrl: 'https://app.hubspot.com/oauth/authorize',
    tokenUrl: 'https://api.hubapi.com/oauth/v1/token',
    defaultScopes: ['crm.objects.contacts.read'],
    clientAuthentication: 'body',
    tokenPurpose: 'hubspot_oauth_token',
    readIdentity: hubspotIdentity,
    normalizeApiDomain: (value: unknown) => {
      if (value !== 'https://api.hubapi.com') throw new Error('Invalid HubSpot API domain.')
      return value
    },
    readApiDomain: (_response: Record<string, unknown>) => 'https://api.hubapi.com',
    // HubSpot also grants its implicit protocol scope, which authorizes no CRM data.
    readScopes: (response: Record<string, unknown>) => Array.isArray(response.scopes)
      ? response.scopes.filter((scope) => scope !== 'oauth') : response.scopes,
  },
} as const

export function getConnectorOAuthProfile(value: unknown) {
  if (value !== 'pipedrive' && value !== 'hubspot') throw new Error('Unsupported connector OAuth profile.')
  return CONNECTOR_OAUTH_PROFILES[value]
}

export function connectorOAuthProvider(definition: any): ConnectorOAuthProvider | null {
  const manifest = definition?.manifest_json
  if (manifest?.profile !== 'managed' || definition?.owner_scope !== 'platform' ||
      (manifest.supported_owner_scopes && !manifest.supported_owner_scopes.includes('tenant'))) return null
  const profiles = Array.isArray(manifest.auth_profiles) ? manifest.auth_profiles : []
  const registered = profiles.filter((profile: any) => profile?.kind === 'oauth2' &&
    (profile.provider_profile === 'pipedrive' || profile.provider_profile === 'hubspot'))
  return registered.length === 1 ? registered[0].provider_profile : null
}
