import {
  buildApprovedRuntimeModelOptions,
  createAiRuntimeBinding,
  createAiRuntimeProfile,
  getAiRuntimeBindings,
  getAiRuntimeCapabilities,
  getAiRuntimeProfiles,
  getAiRuntimeWorkloads,
  updateAiRuntimeBinding,
  updateAiRuntimeProfile,
  type AIWorkloadEditorProfile,
  type AIWorkloadSettingsProjection,
  type AIWorkloadSettingsRow,
  type RuntimeProfile,
  type RuntimeProfileBinding,
} from './ai-runtime'

/**
 * The model setting of one piece of work: a runtime profile and the binding of its runtime key.
 * This is the one writer behind every model control outside the settings page.
 */

/** The workspace default model. Not a catalog workload; it stands behind all that have no setting. */
export const DEFAULT_MODEL_WORKLOAD = 'global.default'

export type WorkloadModelRow = Pick<AIWorkloadSettingsRow,
  'workload' | 'runtime_key' | 'effective' | 'default_max_tokens' | 'model_kind' | 'thinking_locked' | 'shared_with' |
  'setting_profile_key' | 'follows' | 'configured_route' | 'credential_missing' | 'last_call'
> & { followers?: string[] }

export type WorkloadModelPatch = Pick<RuntimeProfile, 'provider' | 'model' | 'protocol'> &
  Partial<Pick<RuntimeProfile, 'temperature' | 'max_tokens' | 'top_p' | 'thinking_enabled' |
    'reasoning_enabled' | 'reasoning_effort' | 'thinking_config'>>

export class WorkloadModelOverriddenError extends Error {}

export function findWorkloadModel(
  projection: AIWorkloadSettingsProjection,
  workload: string
): WorkloadModelRow | null {
  if (workload !== DEFAULT_MODEL_WORKLOAD)
    return projection.workloads.find((row) => row.workload === workload) ?? null
  const standard = projection.workspace_default
  return standard
    ? { workload, runtime_key: standard.runtime_key, effective: standard.effective, default_max_tokens: null,
        model_kind: 'text', followers: standard.followers, configured_route: standard.configured_route,
        credential_missing: standard.credential_missing, last_call: standard.last_call }
    : null
}

const EMPTY_PROFILE: AIWorkloadEditorProfile = {
  temperature: null, max_tokens: null, top_p: null, presence_penalty: null, frequency_penalty: null,
  response_format: {}, reasoning_enabled: false, reasoning_effort: null, thinking_enabled: false,
  thinking_config: {}, tool_mode: 'none', runtime_flags: {},
}

/** A judgment model takes no text settings; a row that held a text model before still carries them. */
const { runtime_flags: _flags, ...JUDGMENT_PROFILE } = EMPTY_PROFILE

/** The profile only this work uses, or null while it still borrows one from other work. */
export function ownProfile(
  row: WorkloadModelRow,
  profiles: RuntimeProfile[],
  bindings: RuntimeProfileBinding[]
): RuntimeProfile | null {
  if (row.setting_profile_key)
    return profiles.find((profile) => profile.profile_key === row.setting_profile_key) ?? null
  const effective = profiles.find((profile) => profile.id === row.effective.profile_id)
  if (effective && row.workload === DEFAULT_MODEL_WORKLOAD) return effective
  const boundHere = bindings.some((binding) =>
    binding.id === row.effective.binding_id && binding.runtime_key === row.runtime_key)
  const boundElsewhere = bindings.some((binding) => binding.is_active &&
    binding.profile_id === effective?.id && binding.runtime_key !== row.runtime_key)
  if (effective && boundHere && !boundElsewhere) return effective
  return profiles.find((profile) => profile.profile_key === row.runtime_key) ?? null
}

/** Saves the choice for this work alone, then reads back what really applies. */
export async function saveWorkloadModel(input: {
  workload: string
  label: string
  patch: WorkloadModelPatch
}): Promise<void> {
  const [profiles, bindings, projection] = await Promise.all([
    getAiRuntimeProfiles(), getAiRuntimeBindings(), getAiRuntimeWorkloads(),
  ])
  const row = findWorkloadModel(projection.data, input.workload)
  if (!row) throw new Error(`Unknown workload ${input.workload}`)

  const patch = row.model_kind === 'judgment' ? { ...input.patch, ...JUDGMENT_PROFILE } : input.patch
  const own = ownProfile(row, profiles.data, bindings.data)
  let profile: RuntimeProfile
  if (own) profile = (await updateAiRuntimeProfile(own.id, patch)).data
  else {
    // Start from what applies today, so only the choice changes. A borrowed profile is never edited.
    const today = profiles.data.find((item) => item.id === row.effective.profile_id)
      ?? (row.effective.status === 'resolved' ? row.effective.editor_profile : undefined) ?? EMPTY_PROFILE
    const thinking = row.effective.status === 'resolved' ? row.effective.thinking : undefined
    profile = (await createAiRuntimeProfile({
      temperature: today.temperature,
      max_tokens: today.max_tokens,
      top_p: today.top_p,
      presence_penalty: today.presence_penalty,
      frequency_penalty: today.frequency_penalty,
      response_format: today.response_format,
      reasoning_enabled: today.reasoning_enabled,
      reasoning_effort: today.reasoning_effort,
      thinking_enabled: today.thinking_enabled,
      thinking_config: today.thinking_config,
      ...thinking,
      tool_mode: today.tool_mode,
      runtime_flags: today.runtime_flags,
      ...patch,
      profile_key: row.setting_profile_key ?? row.runtime_key,
      label: input.label,
      description: null,
      is_system: false,
      is_enabled: true,
    })).data
  }

  // A setting that is read by the key of its profile has no binding, and one would change nothing.
  if (!row.setting_profile_key) await bindWorkload(row, profile, bindings.data)

  const actual = findWorkloadModel((await getAiRuntimeWorkloads()).data, input.workload)?.effective
  if (actual?.status !== 'resolved' || actual.profile_id !== profile.id || actual.model !== profile.model)
    throw new WorkloadModelOverriddenError(input.workload)
}

async function bindWorkload(
  row: WorkloadModelRow,
  profile: RuntimeProfile,
  bindings: RuntimeProfileBinding[]
): Promise<void> {
  const here = bindings.filter((binding) => binding.runtime_key === row.runtime_key)
  const target = here.find((binding) => binding.id === row.effective.binding_id) ??
    here.find((binding) => binding.scope_type === 'global' && binding.is_active &&
      Object.keys(binding.condition).length === 0)
  if (!target)
    await createAiRuntimeBinding({
      runtime_key: row.runtime_key, scope_type: 'global', scope_id: null, profile_id: profile.id,
      priority: 100, condition: {}, is_active: true,
    })
  else if (target.profile_id !== profile.id || !target.is_active)
    await updateAiRuntimeBinding(target.id, { profile_id: profile.id, is_active: true })
}

/** The first run asks once for the model of short background work and stores it for each of these. */
export async function saveBackgroundModel(modelId: string): Promise<void> {
  const option = buildApprovedRuntimeModelOptions((await getAiRuntimeCapabilities()).data.providers)
    .find((candidate) => candidate.value === modelId && !candidate.disabled)
  if (!option?.provider || !option.protocol) throw new Error(`Model ${modelId} is not available`)
  const patch = { provider: option.provider, model: option.value, protocol: option.protocol }
  for (const [workload, label] of [
    ['chat.utility', 'Small chat helpers'], ['chat.title', 'Conversation titles'], ['capability.reasoning', 'Plan a new capability'],
  ] as const) await saveWorkloadModel({ workload, label, patch })
}
