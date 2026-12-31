import { isDeepStrictEqual } from 'node:util'
import { modelRuntimeCache } from '../ai-runtime/ModelRuntimeCache'
import { readTogether } from '../ai-runtime/usage/ConcurrentWrites'
import type { Kysely } from 'kysely'
import { getDatabase } from '../config/database'
import type { ProviderEndpointPolicy } from './providerEgress'

interface ProviderEndpointPolicyRow {
  id: string
  tenant_id: string
  scheme: 'https:' | 'http:'
  hostname: string
  port: string
  path_prefix: string
  allow_private_network: boolean
  forward_credentials: boolean
  pinned_addresses: unknown
  expires_at: Date | string
  enabled: boolean
}

function normalizedPathPrefix(path: string): string {
  const value = path.startsWith('/') ? path : `/${path}`
  return value.endsWith('/') ? value : `${value}/`
}

export function policyRowMatchesUrl(row: ProviderEndpointPolicyRow, url: URL): boolean {
  const port = url.port || (url.protocol === 'https:' ? '443' : '80')
  return (
    row.enabled &&
    new Date(row.expires_at).getTime() > Date.now() &&
    row.scheme === url.protocol &&
    row.hostname === url.hostname.toLowerCase() &&
    row.port === port &&
    normalizedPathPrefix(url.pathname).startsWith(normalizedPathPrefix(row.path_prefix))
  )
}

function addresses(value: unknown): string[] | undefined {
  if (Array.isArray(value)) return value.map(String)
  if (typeof value === 'string') {
    const stripped = value.replace(/^\{|\}$/g, '')
    return stripped ? stripped.split(',').map((entry) => entry.trim()) : undefined
  }
  return undefined
}

/** One exception row as the owner surface reads it. Content-free: no credential is stored here. */
export interface ProviderEndpointPolicyListItem {
  id: string
  scheme: 'https:' | 'http:'
  hostname: string
  port: string
  path_prefix: string
  allow_private_network: boolean
  forward_credentials: boolean
  pinned_addresses: string[]
  expires_at: string
  enabled: boolean
  /** What enforcement does with the row right now; `resolveForTenant` ignores the other two. */
  status: 'active' | 'expired' | 'disabled'
  /** `null` when the row carries no creator; `name` is `null` when no profile is readable. */
  created_by: { id: string; name: string | null } | null
  created_at: string
  updated_at: string
}

function isoTimestamp(value: Date | string): string {
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString()
}

export class ProviderEgressPolicyService {
  constructor(private readonly db: Kysely<any> = getDatabase() as Kysely<any>) {}

  /**
   * Every exception row of one tenant -- active, expired and disabled alike, no limit: the owner
   * surface must show the complete set, and the table holds a handful of rows per tenant at most.
   */
  async listForTenant(tenantId: string): Promise<ProviderEndpointPolicyListItem[]> {
    if (!tenantId) return []
    const rows = (await this.db
      .selectFrom('provider_endpoint_policy')
      .select([
        'id',
        'scheme',
        'hostname',
        'port',
        'path_prefix',
        'allow_private_network',
        'forward_credentials',
        'pinned_addresses',
        'expires_at',
        'enabled',
        'created_by',
        'created_at',
        'updated_at',
      ])
      .where('tenant_id', '=', tenantId)
      .orderBy('hostname', 'asc')
      .orderBy('port', 'asc')
      .orderBy('path_prefix', 'asc')
      .execute()) as Array<
      ProviderEndpointPolicyRow & {
        created_by: string | null
        created_at: Date | string
        updated_at: Date | string
      }
    >
    if (rows.length === 0) return []

    const creatorIds = [...new Set(rows.map((row) => row.created_by).filter(Boolean))] as string[]
    const names = new Map<string, string>()
    if (creatorIds.length > 0) {
      const profiles = (await this.db
        .selectFrom('user_profiles')
        .select(['user_id', 'display_name', 'full_name', 'email'])
        .where('tenant_id', '=', tenantId)
        .where('user_id', 'in', creatorIds)
        .execute()) as Array<{
        user_id: string
        display_name: string | null
        full_name: string | null
        email: string | null
      }>
      for (const profile of profiles) {
        const name = profile.display_name || profile.full_name || profile.email
        if (name) names.set(profile.user_id, name)
      }
    }

    const now = Date.now()
    return rows.map((row) => ({
      id: row.id,
      scheme: row.scheme,
      hostname: row.hostname,
      port: row.port,
      path_prefix: row.path_prefix,
      allow_private_network: row.allow_private_network,
      forward_credentials: row.forward_credentials,
      pinned_addresses: addresses(row.pinned_addresses) ?? [],
      expires_at: isoTimestamp(row.expires_at),
      enabled: row.enabled,
      status: !row.enabled
        ? 'disabled'
        : new Date(row.expires_at).getTime() > now
          ? 'active'
          : 'expired',
      created_by: row.created_by
        ? { id: row.created_by, name: names.get(row.created_by) ?? null }
        : null,
      created_at: isoTimestamp(row.created_at),
      updated_at: isoTimestamp(row.updated_at),
    }))
  }

  async resolveForTenant(tenantId: string, rawUrl: string): Promise<ProviderEndpointPolicy | null> {
    if (!tenantId) return null
    return modelRuntimeCache.read({ db: this.db, tenantId, domain: 'endpoint',
      key: ['resolveForTenant', new URL(rawUrl).href],
      valid: async (policy) => (!policy || new Date(policy.expiresAt).getTime() > Date.now()) &&
        isDeepStrictEqual(policy, await this.resolveForTenantFresh(tenantId, rawUrl)),
      load: () => this.resolveForTenantFresh(tenantId, rawUrl) })
  }

  private resolveForTenantFresh(tenantId: string, rawUrl: string): Promise<ProviderEndpointPolicy | null> {
    return readTogether(this.db, 'provider_endpoint_policy', [tenantId, rawUrl],
      () => this.resolveForTenantUncached(tenantId, rawUrl))
  }

  private async resolveForTenantUncached(tenantId: string, rawUrl: string): Promise<ProviderEndpointPolicy | null> {
    if (!tenantId) return null
    const url = new URL(rawUrl)
    const rows = (await this.db
      .selectFrom('provider_endpoint_policy')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('hostname', '=', url.hostname.toLowerCase())
      .where('enabled', '=', true)
      .where('expires_at', '>', new Date())
      .orderBy('path_prefix', 'desc')
      .execute()) as ProviderEndpointPolicyRow[]
    const row = rows.find((candidate) => policyRowMatchesUrl(candidate, url))
    if (!row) return null
    return {
      id: row.id,
      tenantId: row.tenant_id,
      scheme: row.scheme,
      hostname: row.hostname,
      port: row.port,
      pathPrefix: row.path_prefix,
      allowPrivateNetwork: row.allow_private_network,
      forwardCredentials: row.forward_credentials,
      pinnedAddresses: addresses(row.pinned_addresses),
      expiresAt: row.expires_at,
    }
  }
}

export const providerEgressPolicyService = new ProviderEgressPolicyService()
