import type { Kysely } from 'kysely'
import type { Database } from '../config/database'
import { parseChatModelSelection } from '../ai-runtime/capabilities/modelRegistry'
import { RuntimeProfileResolver } from '../ai-runtime/profiles/RuntimeProfileResolver'
import { RuntimeProfileService } from '../ai-runtime/profiles/RuntimeProfileService'
import { KyselyAIPriceCatalog } from '../ai-runtime/usage/pricing/AIUsagePricingService'
import { listTenantCatalogModels } from '../services/ApiKeyService'
import { TenantApiKeyService } from '../services/TenantApiKeyService'
import { OperationError } from '../utils/errors'

const nativeWorkloads = ['email.index_classification', 'lagebild.hint_judgment'] as const
const normalizerWorkload = 'canonical_agent.tool_intent_normalizer'
const recommendedModel = 'jev-latest'

type Db = Kysely<Database>
type Scope = { tenantId: string; userId: string }

async function decisionBinding(db: Db, scope: Scope) {
  const resolver = new RuntimeProfileResolver(db, { initializeDefaults: false })
  const keys = new TenantApiKeyService(db)
  const tenantId = scope.tenantId
  const [profiles, credential, normalizer] = await Promise.all([
    Promise.all(nativeWorkloads.map(runtimeKey => resolver.resolveOptional({ ...scope, runtimeKey }))),
    keys.findActiveKeyForProvider(tenantId, 'typesafe'),
    resolver.resolveOptional({ ...scope, runtimeKey: normalizerWorkload }),
  ])
  const model = [...profiles, normalizer].flatMap(result => result.profile?.provider === 'typesafe' &&
    result.profile.protocol === 'typesafe_systemone' && result.source === 'runtime_profile_binding'
    ? [result.profile.model] : [])[0]
  const jevActive = Boolean(model && credential)
  const alternative = normalizer.profile && normalizer.profile.provider !== 'typesafe' ? normalizer.profile : null
  // The configurable normalizer can be backed by a standard governed model. The
  // mail and hint workloads above require native judgments at execution time.
  const alternativeActive = alternative && (parseChatModelSelection(alternative.model)
    ? (await listTenantCatalogModels({ db, tenantId })).some(entry =>
      entry.selection_model === alternative.model && entry.catalog_verified && entry.chat_available)
    : Boolean(await keys.findActiveKeyForProvider(tenantId, alternative.provider)))
  return {
    model, credential, jevActive, configured: jevActive || Boolean(alternativeActive),
    alternative: alternativeActive && alternative
      ? { id: alternative.model, label: normalizer.profile ? normalizer.capability.label : alternative.model, providerLabel: alternative.provider }
      : null,
  }
}

export async function assertOnboardingDecisionModel(db: Db, scope: Scope) {
  if (!(await decisionBinding(db, scope)).configured) {
    throw new OperationError('The workspace decision model is not active.', 'ONBOARDING_DECISION_MODEL_NOT_ACTIVE', 409)
  }
}

export async function activateOnboardingJev(db: Db, scope: Scope, credentialId: string) {
  let binding = await decisionBinding(db, scope)
  if (!binding.configured && binding.credential?.id === credentialId) {
    const existing = await db.selectFrom('ai_runtime_profile_binding').select('id')
      .where('tenant_id', '=', scope.tenantId).where('runtime_key', 'in', [...nativeWorkloads]).executeTakeFirst()
    // Let the canonical seed supply first-workspace defaults, while preserving
    // a workspace's existing or deliberately disabled native assignments.
    if (!existing) await new RuntimeProfileService(db).ensureTenantDefaults(scope.tenantId)
    binding = await decisionBinding(db, scope)
  }
  if (!binding.jevActive || binding.credential?.id !== credentialId) {
    throw new OperationError('Jev is not bound to a workspace decision workload.', 'ONBOARDING_DECISION_MODEL_NOT_ACTIVE', 409)
  }
  return { jev_active: true }
}

export async function readOnboardingDecisionModel(db: Db, scope: Scope) {
  const binding = await decisionBinding(db, scope)
  const model = binding.model ?? recommendedModel
  const catalog = new KyselyAIPriceCatalog(db)
  const occurredAt = new Date()
  async function price(sku: 'input_tokens' | 'output_tokens') {
    const rate = await catalog.resolve({
      tenantId: scope.tenantId, resolvedProvider: 'typesafe', credentialAlias: binding.credential?.provider_name ?? null,
      exactModel: model, protocol: 'typesafe_systemone', sku, unit: 'token', currency: 'USD', occurredAt,
    }).catch(() => null)
    if (!rate || rate.promptTokensMin !== null || rate.promptTokensMax !== null) return null
    const usdPerMillion = Number(rate.rateMicros) / Number(rate.unitQuantity)
    return Number.isFinite(usdPerMillion) ? usdPerMillion : null
  }
  const [inputPricePerMillionUsd, outputPricePerMillionUsd] = await Promise.all([price('input_tokens'), price('output_tokens')])
  const recommendation = {
    id: model,
    label: 'Jev',
    providerLabel: 'TypeSafe AI',
    supportedEfforts: [],
    inputPricePerMillionUsd,
    outputPricePerMillionUsd,
  }
  const effective = binding.jevActive ? recommendation : binding.alternative ? {
    ...binding.alternative,
    supportedEfforts: [],
    inputPricePerMillionUsd: null,
    outputPricePerMillionUsd: null,
  } : null
  return {
    configured: binding.configured,
    jev_active: binding.jevActive,
    needs_credential: !binding.credential,
    model: recommendation,
    effective_model: effective,
  }
}
