/**
 * Chat engine presets — request-scoped model/effort override for a single
 * chat send, backed by the workspace-admin-defined `chat_preset.{auto,fast,
 * deep}` runtime profiles (Settings > AI Runtime > Chat engine presets).
 *
 * Split out from stream.ts so it can be unit-tested without pulling in that
 * file's much heavier import chain (AIService, env validation, etc).
 */
import { runtimeProfileService } from '../../ai-runtime/profiles'
import type { ResolvedRuntimeProfile } from '../../ai-runtime/profiles'
import { getCapabilityByModel } from '../../ai-runtime/capabilities'
import { thinkingCanBeSwitchedOff, type ThinkingProfileFields } from '../../ai-runtime/capabilities/thinkingLevel'
import type { Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { OperationError } from '../../utils/errors'
import type { RuntimeProfileLike } from '../../ai-runtime/profiles/types'
import { CHAT_SETTING_PROFILE_KEY } from '../../ai-runtime/workloads/catalog'
import { hydrateObservedModelCapability, withEndpointModelFacts } from '../../services/ModelCapabilityService'
import { parseChatModelSelection, resolveWireModelAlias } from '../../ai-runtime/capabilities/modelRegistry'
import {
  buildChatSettings, chatOverridesSchema, nativeEffortEntries, storedChatEffort,
  type ChatOverrides,
} from '../../ai-runtime/profiles/chatSettings'
import {
  classifyProcedureSkillApproval,
  KyselyCapabilityProcedureSkillStore,
} from '../../capabilities/CapabilityProcedureSkillService'
import {
  aiModelRuntimeResolver,
  type ResolvedAIModelRuntime,
} from '../../services/AIModelRuntimeResolver'
import { listSelectableChatModels, readChatPresetProfiles, type ChatEnginePresetKey } from './chatSelectableModels'

export type { ChatEnginePresetKey }

/** Display metadata only. Selection opens the canonical details; it never loads or grants a skill. */
export async function listChatProcedureSkills(db: Kysely<Database>, tenantId: string) {
  const candidates = await db
    .selectFrom('capabilities as capability')
    .innerJoin('capability_versions as version', 'version.id', 'capability.current_version_id')
    .select([
      'capability.id',
      'capability.name',
      'capability.slug',
      'capability.description',
      'capability.status as capability_status',
      'version.id as version_id',
      'version.version',
      'version.status as version_status',
      'version.execution_policy',
    ])
    .where('capability.tenant_id', '=', tenantId)
    .where('version.tenant_id', '=', tenantId)
    .where('capability.status', '=', 'active')
    .where('version.status', 'in', ['private_active', 'global_active'])
    .where('version.artifact_type', '=', 'prompt_template')
    .orderBy('capability.name', 'asc')
    .execute()
  const store = new KyselyCapabilityProcedureSkillStore(db)
  const choices = await Promise.all(
    candidates.map(async (candidate) => {
      const policy = candidate.execution_policy as Record<string, unknown> | null
      if (
        classifyProcedureSkillApproval(candidate.capability_status, candidate.version_status) !==
          'approved' ||
        policy?.procedure_skill !== true
      )
        return null
      const artifacts = await store.listProcedureArtifacts(tenantId, candidate.id)
      if (artifacts.filter((artifact) => artifact.version_id === candidate.version_id).length !== 1)
        return null
      return {
        id: candidate.id,
        name: candidate.name,
        slug: candidate.slug,
        description: candidate.description,
        version: Number(candidate.version),
      }
    })
  )
  return choices.filter((choice): choice is NonNullable<typeof choice> => choice !== null)
}

/**
 * Looks up one of the workspace-admin-defined `chat_preset.{auto,fast,deep}`
 * runtime profiles and resolves real credentials for it via
 * `resolveCredentialForModel`, which bypasses binding resolution entirely --
 * it does not touch `AI_WORKLOAD_CATALOG`'s `chat.primary` policy, the
 * shared `canonical_agent.chat` bindings `agent.execution` also resolves
 * through, or anything persisted. Returns null (caller falls back to the
 * normal workload-resolved runtime) when the preset isn't configured,
 * disabled, or its model isn't in the capability registry.
 */
export async function resolveChatEnginePresetOverride(
  userId: string,
  tenantId: string | null | undefined,
  presetKey: ChatEnginePresetKey
): Promise<{ runtime: ResolvedAIModelRuntime; resolvedProfile: ResolvedRuntimeProfile } | null> {
  if (!tenantId) return null
  const profile = await runtimeProfileService.getProfileByKey(tenantId, `chat_preset.${presetKey}`)
  if (!profile || !profile.is_enabled) return null

  const capability = getCapabilityByModel(profile.model)
  if (!capability || capability.provider !== profile.provider) return null

  let runtime: ResolvedAIModelRuntime
  try {
    runtime = await aiModelRuntimeResolver.resolveCredentialForModel({
      userId,
      tenantId,
      model: profile.model,
      maxTokens: profile.max_tokens ?? undefined,
    })
  } catch (error) {
    console.error(`Failed to resolve chat engine preset "${presetKey}":`, error)
    return null
  }

  const resolvedProfile: ResolvedRuntimeProfile = {
    profile,
    capability,
    source: 'chat_preset_override',
    warnings: [],
    disabled_parameters: [],
    resolution_trace: [
      {
        step: 'chat_preset_override',
        matched: true,
        reason: `Request-scoped chat engine preset "${presetKey}"`,
      },
    ],
  }

  return { runtime, resolvedProfile }
}

/** Secret-free admission snapshot; execution still uses the canonical credential resolver. */
export async function readChatEnginePresetSelection(tenantId: string, presetKey: ChatEnginePresetKey) {
  const profile = await runtimeProfileService.getProfileByKey(tenantId, `chat_preset.${presetKey}`)
  if (!profile || !profile.is_enabled) return null
  const capability = getCapabilityByModel(profile.model)
  if (!capability || capability.provider !== profile.provider) return null
  const thinking: ThinkingProfileFields = {
    thinking_enabled: profile.thinking_enabled,
    reasoning_enabled: profile.reasoning_enabled,
    reasoning_effort: profile.reasoning_effort,
    thinking_config: profile.thinking_config,
  }
  return { model: profile.model, thinking }
}

/** One secret-free settings resolution for configuration reads and message admission.
 * The execution turn freezes the returned profile fields, never a later thread read. */
export async function resolveChatSettings(input: {
  tenantId: string; userId: string; selection: ChatOverrides | null; overrides?: ChatOverrides
  models?: Array<{ model: string; native_model: string; label: string; provider: string }>
  workspaceProfile?: RuntimeProfileLike | null | Promise<RuntimeProfileLike | undefined>; allowDirectModel?: boolean
}) {
  // The workspace choice is one of the three presets. Read those rows once,
  // beside the credential catalog. A companion binding still takes precedence.
  const profiles = input.models ? undefined : readChatPresetProfiles(input.tenantId)
  const [workspace, models] = await Promise.all([
    input.workspaceProfile,
    input.models ?? listSelectableChatModels(input.tenantId, input.userId, profiles),
  ])
  const profile = workspace !== undefined ? workspace
    : profiles ? (await profiles).find(row => row.profile_key === CHAT_SETTING_PROFILE_KEY)
      : await runtimeProfileService.getProfileByKey(input.tenantId, CHAT_SETTING_PROFILE_KEY)
  if (!profile?.is_enabled) {
    throw new OperationError('Das Chat-Modell des Workspace ist nicht verfügbar.', 'CHAT_MODEL_UNAVAILABLE', 503)
  }
  const selection = input.selection === null ? null : chatOverridesSchema.parse(input.selection)
  const overrides = chatOverridesSchema.parse(input.overrides ?? {})
  // One source for what is offered and what is accepted: see chatSelectableModels.ts.
  const workspaceCapability = getCapabilityByModel(profile.model)
  if (!workspaceCapability) throw new OperationError('Das eingestellte Chat-Modell ist nicht verfügbar.', 'CHAT_MODEL_UNAVAILABLE', 400)
  const storedModel = selection?.model ?? profile.model
  const storedCapability = getCapabilityByModel(storedModel)
  const candidates = models.filter(model => {
    const capability = getCapabilityByModel(model.model)
    return storedCapability && capability?.provider === storedCapability.provider &&
      resolveWireModelAlias(capability.provider, capability.nativeModel ?? capability.model) ===
      resolveWireModelAlias(storedCapability.provider, storedCapability.nativeModel ?? storedCapability.model)
  })
  // A legacy id and its canonical successor can both be offered (e.g. deepseek-v4-flash → deepseek-flash):
  // they resolve to the same wire model, so prefer the canonical entry instead of refusing the turn.
  const canonicalCandidate = candidates.find(candidate => {
    const capability = getCapabilityByModel(candidate.model)
    // Capability lookup already normalizes aliases; inspect the original offered selection.
    const native = parseChatModelSelection(candidate.model)?.nativeModel ?? capability?.nativeModel ?? capability?.model
    return capability !== null && capability !== undefined && native !== undefined &&
      resolveWireModelAlias(capability.provider, native) === native
  })
  const inheritedModel = models.some(model => model.model === storedModel) ? storedModel
    : candidates.length === 1 ? candidates[0].model : canonicalCandidate?.model
      // The saved workspace profile is the authority: a model the owner chose in settings stays valid even
      // when the per-user activation list does not repeat it (that list only feeds the picker).
      ?? (storedCapability ? storedModel : null)
  const model = overrides.model ?? inheritedModel
  if (!model) throw new OperationError('Das gespeicherte Chat-Modell ist im aktuellen Angebot nicht eindeutig verfügbar. Bitte ein Modell wählen.', 'CHAT_MODEL_UNAVAILABLE', 400)
  const explicitModel = overrides.model
  if (explicitModel && !models.some(candidate => candidate.model === explicitModel) &&
      !(input.allowDirectModel && explicitModel === 'deepseek-flash')) {
    throw new OperationError('Das gewählte Chat-Modell ist in diesem Workspace nicht verfügbar.', 'CHAT_MODEL_UNAVAILABLE', 400)
  }
  // Freeze the selected binding at admission. A native model name alone cannot
  // distinguish a thread's direct credential from the workspace Token Plan.
  let capability = getCapabilityByModel(model)
  if (!capability) throw new OperationError('Das gewählte Chat-Modell ist nicht verfügbar.', 'CHAT_MODEL_UNAVAILABLE', 400)
  // A model on the operator's own server has its facts under that server's catalog, not under 'openai'.
  const ownServer = await withEndpointModelFacts(input.tenantId, capability)
  capability = ownServer !== capability ? ownServer
    : (await hydrateObservedModelCapability({ tenantId: input.tenantId, provider: capability.provider,
        nativeModel: capability.nativeModel ?? capability.model, capability })).capability
  const thinking = overrides.thinking ?? selection?.thinking ??
    (!thinkingCanBeSwitchedOff(capability) ||
      (capability.supportsThinking ? profile.thinking_enabled : profile.reasoning_enabled) ? 'on' : 'off')
  const workspaceEffort = storedChatEffort(profile, workspaceCapability)
  const inheritedEffort = workspaceEffort && nativeEffortEntries(capability).some(entry => entry.level === workspaceEffort)
    ? workspaceEffort : null
  const selectedEffort = selection?.effort
  const modelChanged = overrides.model !== undefined && overrides.model !== inheritedModel
  const rememberedEffort = selectedEffort && modelChanged &&
    !nativeEffortEntries(capability).some(entry => entry.level === selectedEffort) ? null : selectedEffort
  const effort = overrides.effort !== undefined ? overrides.effort
    : rememberedEffort !== undefined ? rememberedEffort : inheritedEffort
  return buildChatSettings({ workspaceProfileId: profile.id, selection, model, capability, fields: profile, thinking, effort })
}
