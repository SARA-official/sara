import { isDeepStrictEqual } from 'node:util'
import { getCapabilityByModel } from '../ai-runtime/capabilities'
import { thinkingCanBeSwitchedOff, THINKING_OFF } from '../ai-runtime/capabilities/thinkingLevel'
import { chatThinkingFields } from '../ai-runtime/profiles/chatSettings'
import { carriesSeededModel, CHAT_FAST_PROFILE_KEY, RuntimeProfileService } from '../ai-runtime/profiles/RuntimeProfileService'
import { CHAT_SETTING_PROFILE_KEY } from '../ai-runtime/workloads/catalog'
import { listTenantCatalogModels } from '../services/ApiKeyService'
import { hydrateObservedModelCapability } from '../services/ModelCapabilityService'
import { TenantApiKeyService } from '../services/TenantApiKeyService'
import { OperationError } from '../utils/errors'

type DefaultModelChoice = {
  tenantId: string
  userId: string
  modelId: string
  /** The model connection made in this setup, if there was one. */
  credentialId: string | null
  effort: string | null
  operationId: string
}

// The first is behind `global.default` and `canonical_agent.chat`: background work, routines, and whether
// chat can run at all. The second is what a message uses. The third is "Fast": the same model without thinking.
const PROFILE_KEYS = ['default.fast_chat', CHAT_SETTING_PROFILE_KEY, CHAT_FAST_PROFILE_KEY] as const

function unavailable(message: string) {
  return new OperationError(message, 'ONBOARDING_MODEL_UNAVAILABLE', 409)
}

async function findOfferedModel({ tenantId, modelId, credentialId }: DefaultModelChoice) {
  return (await listTenantCatalogModels({ tenantId })).find(model =>
    (!credentialId || model.credential_id === credentialId) && model.selection_model === modelId &&
    model.catalog_verified && model.chat_available)
}

/** Makes the model chosen in setup the model of the workspace, for chat and for background work. */
export async function setOnboardingDefaultModel(choice: DefaultModelChoice, keys: readonly string[] = PROFILE_KEYS) {
  const { tenantId, userId, modelId, effort, operationId } = choice
  const catalogModel = await findOfferedModel(choice)
  const baseCapability = getCapabilityByModel(modelId)
  if (!catalogModel || !baseCapability || baseCapability.deprecated) {
    throw unavailable('The selected model is no longer available.')
  }
  const { capability } = await hydrateObservedModelCapability({
    tenantId, provider: catalogModel.catalog_provider, nativeModel: catalogModel.id, capability: baseCapability,
  })
  const service = new RuntimeProfileService()
  const binding = { model: modelId, provider: capability.provider, protocol: capability.protocol }
  const chosen = {
    ...binding,
    ...(effort ? chatThinkingFields({ fields: THINKING_OFF, capability, thinking: 'on', effort }) : THINKING_OFF),
  }
  const fast = thinkingCanBeSwitchedOff(capability) ? { ...binding, ...THINKING_OFF } : chosen
  for (const key of keys) {
    const update = key === CHAT_FAST_PROFILE_KEY ? fast : chosen
    const profile = await service.getProfileByKey(tenantId, key)
    if (!profile) throw unavailable('The workspace chat profile is unavailable.')
    if (Object.entries(update).every(([field, value]) => isDeepStrictEqual(profile[field as keyof typeof update], value))) continue
    await service.updateProfile(tenantId, profile.id, update, {
      actorUserId: userId, requestId: operationId, reason: 'onboarding_first_workspace_model',
    })
  }
}

/**
 * The hosted welcome: the first admin's choice is also the workspace's. A model that already answers through
 * a connection from outside this setup stays: a later admin's own conversation must not move the workspace
 * to another model. `previousModelId` is the choice of an earlier try, which a new choice replaces.
 */
export async function setUnchosenDefaultModel(choice: DefaultModelChoice & { previousModelId: string | null }) {
  const { tenantId, credentialId, previousModelId } = choice
  const service = new RuntimeProfileService()
  const credentials = new TenantApiKeyService()
  const open: string[] = []
  for (const key of PROFILE_KEYS) {
    const profile = await service.getProfileByKey(tenantId, key)
    if (!profile || !(carriesSeededModel(profile) || profile.model === previousModelId)) continue
    const serving = await credentials.findActiveKeyForProvider(tenantId, profile.provider)
    if (!serving || serving.id === credentialId) open.push(key)
  }
  // The welcome also offers what an admin saved as a preset. Such a model needs no catalog row to answer,
  // and without one there is nothing to copy its abilities from.
  if (open.length && (credentialId || await findOfferedModel(choice))) await setOnboardingDefaultModel(choice, open)
}
