import type { Kysely } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { providerIdentityFromBaseUrl, TOKEN_PLAN_BASE_URL } from '../../services/ApiKeyService'
import { tenantApiKeyService } from '../../services/TenantApiKeyService'
import { buildChatModelSelection, parseChatModelSelection } from '../capabilities/modelRegistry'
import { providerEndpointFingerprint } from '../gateway/ProviderClientDispatcher'
import { classifyProviderRoute, type ProviderRoute } from './providerAttempt'

/**
 * Which account pays for a call. The address decides, not the provider name: a workspace credential
 * stored as `qwen` can point at the Token Plan, and then every call through it is on the plan.
 */

const TOKEN_PLAN_OPERATIONS = ['', '/chat/completions', '/responses', '/embeddings', '/models'] as const
let tokenPlanFingerprints: readonly string[] | undefined

/** Fingerprints the attempt log stores for calls to the Token Plan address. */
export function tokenPlanEndpointFingerprints(): readonly string[] {
  return tokenPlanFingerprints ??= TOKEN_PLAN_OPERATIONS.map(path =>
    providerEndpointFingerprint(`${TOKEN_PLAN_BASE_URL}${path}`))
}

/** Route of one recorded attempt, from the address it was really sent to. */
export function classifyAttemptRoute(attempt: {
  resolved_provider: string | null | undefined
  endpoint_fingerprint: string | null | undefined
}): ProviderRoute {
  return attempt.endpoint_fingerprint && tokenPlanEndpointFingerprints().includes(attempt.endpoint_fingerprint)
    ? 'token_plan' : classifyProviderRoute(attempt.resolved_provider)
}

export interface ConfiguredProviderRoute {
  route: ProviderRoute
  /** The workspace has no active key for this model, so the next call fails or goes to the fallback. */
  credential_missing: boolean
}

/** Route the next call of a stored setting takes: the address of the very credential it will use. */
export async function configuredProviderRoute(input: {
  tenantId: string
  provider: string
  model: string
  db?: Kysely<Database>
}): Promise<ConfiguredProviderRoute> {
  const selection = parseChatModelSelection(input.model)
  const key = selection
    ? (await (input.db ?? getDatabase()).selectFrom('tenant_api_keys').select(['id', 'base_url'])
        .where('tenant_id', '=', input.tenantId).where('is_active', '=', true).execute())
        .find(row => buildChatModelSelection({ ...selection, credentialId: row.id }).selectionModel === input.model)
    : await tenantApiKeyService.findActiveKeyForProvider(input.tenantId, input.provider)
  return {
    route: key?.base_url && providerIdentityFromBaseUrl(key.base_url) === 'tokenplan'
      ? 'token_plan' : classifyProviderRoute(input.provider),
    credential_missing: !key,
  }
}
