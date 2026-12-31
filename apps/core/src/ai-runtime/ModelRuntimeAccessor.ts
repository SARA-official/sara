import type { Kysely } from 'kysely'
import type { Database } from '../config/database'
import { getDatabaseTenantContext } from '../services/DatabaseTenantContext'
import { TenantApiKeyService } from '../services/TenantApiKeyService'
import { ProviderEgressPolicyService } from '../services/ProviderEgressPolicyService'
import type { ProviderEndpointPolicy } from '../services/providerEgress'
import { RuntimeProfileResolver } from './profiles/RuntimeProfileResolver'
import type { PreparedEmbeddingRuntimeKey, ResolvedEmbeddingRuntimeProfile } from './profiles/types'

export interface ResolvedEmbeddingModelRuntime {
  resolved: ResolvedEmbeddingRuntimeProfile
  provider: string
  model: string
  baseUrl: string
  apiKey: string
  credentialId: string
  actorUserId: string
  endpointPolicy: ProviderEndpointPolicy | null
}

/** Nothing is broken then: words are searched, and the entries wait for a key (EmbeddingCatchUp). */
export function isEmbeddingRuntimeMissing(error: unknown): boolean {
  return error instanceof Error && (error.message.startsWith('No valid embedding runtime binding') ||
    error.message === 'EMBEDDING_PROVIDER_CREDENTIAL_MISSING')
}

/** Embedding uses the same cached canonical resolvers as every chat/provider call. */
export const modelRuntimeAccessor = {
  async resolveEmbedding(input: {
    db: Kysely<Database>
    tenantId: string
    userId: string
    runtimeKey: PreparedEmbeddingRuntimeKey
    sourceType: string
    endpointPath: '/embeddings'
  }): Promise<ResolvedEmbeddingModelRuntime> {
    const actor = getDatabaseTenantContext()
    if (actor?.tenantId && actor.tenantId !== input.tenantId) throw new Error('POLICY_TENANT_MISMATCH')
    if (!input.userId) throw new Error('EMBEDDING_ACTOR_UNAVAILABLE')
    const resolved = await new RuntimeProfileResolver(input.db).resolveEmbedding({
      tenantId: input.tenantId, userId: input.userId, runtimeKey: input.runtimeKey,
      sourceType: input.sourceType,
    })
    const keys = new TenantApiKeyService(input.db)
    const key = await keys.findActiveKeyForProvider(input.tenantId, resolved.profile.provider)
    if (!key) throw new Error('EMBEDDING_PROVIDER_CREDENTIAL_MISSING')
    const auth = await keys.getTenantApiKey(input.tenantId, key.id)
    if (!auth.row.is_active || auth.row.provider_name !== key.provider_name || auth.row.base_url !== key.base_url)
      throw new Error('EMBEDDING_PROVIDER_CREDENTIAL_CHANGED')
    const baseUrl = (auth.baseUrl ?? (resolved.profile.provider === 'openai' ? 'https://api.openai.com/v1' : null))?.replace(/\/+$/, '')
    if (!baseUrl) throw new Error('EMBEDDING_PROVIDER_ENDPOINT_UNAVAILABLE')
    const endpointPolicy = await this.resolveEndpointPolicy({
      db: input.db, tenantId: input.tenantId, endpoint: `${baseUrl}${input.endpointPath}`,
    })
    return { resolved, provider: resolved.profile.provider, model: resolved.profile.model,
      baseUrl, apiKey: auth.apiKey, credentialId: key.id, actorUserId: input.userId, endpointPolicy }
  },

  // Call at the request boundary too: an earlier batch's runtime may predate a policy revocation.
  async resolveEndpointPolicy(input: {
    db: Kysely<Database>; tenantId: string; endpoint: string
  }): Promise<ProviderEndpointPolicy | null> {
    return new ProviderEgressPolicyService(input.db).resolveForTenant(input.tenantId, input.endpoint)
  },
}
