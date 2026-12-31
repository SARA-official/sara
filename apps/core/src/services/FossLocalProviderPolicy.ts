import { isIP } from 'node:net'
import { providerEgressPolicyService } from './ProviderEgressPolicyService'
import { normalizeProviderUrl, ProviderEgressError, type ProviderEndpointPolicy } from './providerEgress'

/** Separate observed facts for the operator's endpoint from OpenAI's hosted model catalogue. */
export const FOSS_LOCAL_MODEL_CATALOG = 'foss-local'
export const FOSS_CUSTOM_PROVIDER_TYPE = 'openai_compatible'
export const FOSS_CUSTOM_MODEL_CATALOG = 'foss-custom'

export type FossProviderEndpointMode = 'local' | 'custom'

export function fossModelCatalog(mode: FossProviderEndpointMode): string {
  return mode === 'local' ? FOSS_LOCAL_MODEL_CATALOG : FOSS_CUSTOM_MODEL_CATALOG
}

/**
 * The name by which a caller may ask for the profile of a resolved model. A released server can use a
 * name the registry knows from a hosted provider. Only its selection id is certain to mean that server.
 */
export function profileModelOf(runtime: { model: string; selection_model?: string; approvedEndpointMode?: FossProviderEndpointMode }): string {
  return runtime.approvedEndpointMode && runtime.selection_model ? runtime.selection_model : runtime.model
}

/**
 * What SARA keeps per provider belongs to the connection, not to the name `openai` a released server
 * runs under. Each is named by its credential, so two servers do not share either.
 */
export function providerMemoryName(provider: string, runtime: { approvedEndpointMode?: FossProviderEndpointMode; credentialId: string }): string {
  return runtime.approvedEndpointMode ? `${fossModelCatalog(runtime.approvedEndpointMode)}:${runtime.credentialId}` : provider
}

export async function resolveFossLocalProviderPolicy(
  tenantId: string,
  baseUrl: string | null | undefined,
  resolver: { resolveForTenant(tenantId: string, url: string): Promise<ProviderEndpointPolicy | null> } = providerEgressPolicyService,
): Promise<ProviderEndpointPolicy> {
  return resolveFossProviderPolicy('local', tenantId, baseUrl, resolver)
}

export async function resolveFossProviderPolicy(
  mode: FossProviderEndpointMode,
  tenantId: string,
  baseUrl: string | null | undefined,
  resolver: { resolveForTenant(tenantId: string, url: string): Promise<ProviderEndpointPolicy | null> } = providerEgressPolicyService,
): Promise<ProviderEndpointPolicy> {
  const unavailable = () => new ProviderEgressError(
    'This AI endpoint needs an exact operator-approved workspace policy.',
    'PROVIDER_EGRESS_POLICY_REQUIRED',
  )
  if (process.env.SARA_DEPLOYMENT_MODE !== 'foss' || !baseUrl || /[?#\\]/u.test(baseUrl)) throw unavailable()
  const url = normalizeProviderUrl(baseUrl)
  if (/%(?:2f|5c)/iu.test(url.pathname) || !['https:', 'http:'].includes(url.protocol) ||
      (mode === 'custom' && url.protocol !== 'https:')) throw unavailable()
  const policy = await resolver.resolveForTenant(tenantId, url.href)
  const withoutTrailingSlashes = (value: string) => value.replace(/\/+$/, '')
  if (!policy || policy.tenantId !== tenantId || policy.forwardCredentials !== (mode === 'custom') || !policy.pinnedAddresses?.length ||
      policy.pinnedAddresses.some(address => isIP(address) === 0) ||
      withoutTrailingSlashes(policy.pathPrefix) !== withoutTrailingSlashes(url.pathname)) throw unavailable()
  return policy
}
