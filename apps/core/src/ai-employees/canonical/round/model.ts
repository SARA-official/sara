// Bind the user's model and thinking choice once. The existing gateway owns
// credentials, usage accounting, provider transport and authorized failover.
import type { ChatAnsweredBy } from '@sara/contracts'
import { getDatabase } from '../../../config/database'
import type { AgentLoopRunInput } from '../../types'
import { readChatTurnModel } from '../../../services/chat/ChatTurnLifecycleService'
import { agentRuntimeService } from '../../../services/AgentRuntimeService'
import { TenantEffectiveAISettingsResolver } from '../../../services/TenantEffectiveAISettingsResolver'
import { resolveRuntimeProfile } from '../../../ai-runtime/RuntimeProfileResolverFacade'
import { rebindResolvedProfileToModel } from '../../../ai-runtime/gateway/adapterFeatureFlags'
import type { NativeToolTurnResult } from '../../../ai-runtime/messages/chatTurnTypes'
import { FOSS_CUSTOM_MODEL_CATALOG, FOSS_LOCAL_MODEL_CATALOG } from '../../../services/FossLocalProviderPolicy'
import { getModelCapability, withEndpointModelFacts } from '../../../services/ModelCapabilityService'
import { getCapabilityByModel } from '../../../ai-runtime/capabilities/modelRegistry'
import { createAIService } from '../../../services/AIService'
import { resolveRunSettings } from '../sources/shared/runSettings'
import { chatCompactPolicy, knownContextWindowTokens } from '../runtime/contextBudget'

export async function bindChatModel(input: AgentLoopRunInput) {
  const { tenantId, agentId, requestedByUserId, chatThreadId, chatSourceMessageId } = input
  if (!requestedByUserId || !chatThreadId || !chatSourceMessageId) throw new Error('CHAT_MODEL_SOURCE_UNBOUND')
  const db = getDatabase()
  const settings = resolveRunSettings('chat')
  const runtimeKey = settings.runtimeProfileKey
  const [binding, base, tenant] = await Promise.all([
    readChatTurnModel(db, tenantId, chatThreadId, chatSourceMessageId).then(async choice => ({
      choice, transport: await agentRuntimeService.resolveAgentModelRuntimeForUser(
        tenantId, agentId, requestedByUserId, choice, 'transport'),
    })),
    resolveRuntimeProfile({ runtimeKey, tenantId, agentId, sourceType: 'chat', userId: requestedByUserId,
      state: { source_entity_id: chatThreadId, source_entity_type: 'chat_thread', chat_source_message_id: chatSourceMessageId } }),
    TenantEffectiveAISettingsResolver.forDatabase(db).resolveAIRuntimeSettings(tenantId),
  ])
  const { choice, transport } = binding
  // The message's own model, with what was observed on its server, before its thinking fields are bound to it.
  const picked = choice ? getCapabilityByModel(choice) : null
  const observed = picked ? await withEndpointModelFacts(tenantId, picked, db) : null
  const profile = choice
    ? rebindResolvedProfileToModel({ profile: base, model: choice, ...(observed ? { capability: observed } : {}) }) : base
  if (!profile) throw new Error('CHAT_SELECTED_MODEL_PROFILE_UNAVAILABLE')
  const ai = createAIService({
    tenantId, actorUserId: requestedByUserId, workload: runtimeKey, runtimeKey,
    canonicalRunSettings: settings, resolvedProvider: transport.provider_name,
    model: transport.model, provider: transport.provider, apiKey: transport.apiKey ?? undefined,
    approvedEndpointMode: transport.approvedEndpointMode, baseURL: transport.baseURL || undefined,
    runtimeOptions: { runtimeKey, resolvedProfile: profile, fallbackModel: tenant.fallbackModel },
  })
  // Asked only when a turn has an image. Only an observed ability counts, an unknown one is none.
  const seesImages = async () => (await getModelCapability({ tenantId, capability: 'sees_images',
    provider: transport.authMode === 'none' ? FOSS_LOCAL_MODEL_CATALOG
      : transport.approvedEndpointMode === 'custom' ? FOSS_CUSTOM_MODEL_CATALOG : transport.provider_name,
    model: transport.selection_model ? transport.model : profile.capability.nativeModel ?? transport.model }, db)).value === true
  const contextWindowTokens = knownContextWindowTokens(profile.profile.runtime_flags, profile.capability)
  const compactPolicy = contextWindowTokens == null ? null : chatCompactPolicy({
    runtimeFlags: profile.profile.runtime_flags, capability: profile.capability, maxOutputTokens: profile.profile.max_tokens,
    thinkingEnabled: profile.profile.thinking_enabled,
  })
  return { ai, modelId: profile.profile.model, contextWindowTokens, runtimeKey, seesImages, compactPolicy }
}

export function answerIdentity(served: NativeToolTurnResult['servedRuntime']): ChatAnsweredBy | null {
  if (!served) return null
  const { provider, model, thinking, modelLabel, promptVersion, failedOverFrom } = served
  return { provider, model, preset: null, model_label: modelLabel ?? model, prompt_id: promptVersion,
    thinking_enabled: thinking?.enabled ?? null, thinking_effort: thinking?.effort ?? null,
    thinking_budget: thinking?.budget ?? null, failed_over_from: failedOverFrom ?? null }
}
