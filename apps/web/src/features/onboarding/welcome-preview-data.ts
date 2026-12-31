import { getAIBudgetPolicy } from '@/lib/api/ai-usage-accounting'
import { getAiRuntimeCapabilities, type ProviderCapabilityGroup } from '@/lib/api/ai-runtime'
import { resolveCurrentUserAvatarUrl } from '@/lib/current-user-profile'
import { DEFAULT_DAILY_BUDGET_USD, type WelcomeEffort, type WelcomeModel, type WelcomeProvider } from './model'
import { welcomeCore, welcomePayload } from './welcome-saas-chat'
import { catalogPrice } from './welcome-saas-capability'
import { readPreviewWorkspaceModels } from './welcome-preview-greeting'

interface SupportedProvider {
  value: string
  label: string
  capability_group: ProviderCapabilityGroup | null
}

type Profile = { user_id?: string; full_name?: string; avatar_url?: string }

const efforts = new Set<string>(['auto', 'low', 'medium', 'high', 'max'])

async function read<T>(path: string, signal: AbortSignal): Promise<T> {
  return welcomePayload<T>(await welcomeCore(path, signal))
}

function modelEffort(levels: readonly string[], recommended?: string | null) {
  const supportedEfforts = levels.filter((level): level is WelcomeEffort => efforts.has(level))
  return {
    supportedEfforts,
    recommendedEffort: supportedEfforts.includes('medium') ? 'medium' as const :
      supportedEfforts.find(effort => effort === recommended),
  }
}

function readModels(group: ProviderCapabilityGroup) {
  const configured: WelcomeModel[] = (group.catalog_models ?? []).flatMap(model => {
    if (!model.selection_model || !model.chat_available || model.modality !== 'text') return []
    return [{
      id: model.selection_model,
      label: model.label,
      providerLabel: model.provider_label ?? group.label,
      inputPricePerMillionUsd: catalogPrice(model, 'input_tokens'),
      outputPricePerMillionUsd: catalogPrice(model, 'output_tokens'),
      ...modelEffort(model.thinking_controls?.effort_levels ?? [], model.thinking_controls?.effort_default),
    }]
  })
  if (configured.length) return configured
  // The model registry supplies actual documented options when this workspace has no
  // price/catalog receipt for a provider. They remain local, display-only choices.
  return group.models.filter(model => !model.deprecated).map(model => ({
    id: `registry:${group.provider}:${model.model}`,
    label: model.label,
    providerLabel: group.label,
    inputPricePerMillionUsd: null,
    outputPricePerMillionUsd: null,
    ...modelEffort(model.supportedReasoningEfforts),
  }))
}

const clickdummyModels: Readonly<Record<string, readonly string[]>> = {
  anthropic: ['Claude Sonnet', 'Claude Haiku'],
  custom: ['Custom chat model'],
  deepseek: ['DeepSeek Chat', 'DeepSeek Reasoner'],
  local: ['Local chat model'],
  openai: ['GPT Chat', 'GPT Chat Mini'],
  openrouter: ['Auto Router'],
  qwen: ['Qwen Chat', 'Qwen Flash'],
}

function previewModels(provider: WelcomeProvider): WelcomeModel[] {
  return (clickdummyModels[provider.id] ?? [provider.label]).map((label, index) => ({
    id: `preview:${provider.id}:${index}`,
    label,
    providerLabel: provider.label,
    inputPricePerMillionUsd: null,
    outputPricePerMillionUsd: null,
    supportedEfforts: ['medium'],
    recommendedEffort: 'medium',
  }))
}

async function readProfile(signal: AbortSignal) {
  const profile = await read<{ data: Profile }>('/api/user/profile', signal).then(response => response.data).catch(() => undefined)
  return profile && {
    full_name: profile.full_name,
    avatar_url: resolveCurrentUserAvatarUrl(profile, { id: profile.user_id }) ?? undefined,
  }
}

export async function readWorkspaceWelcomePreviewData(signal: AbortSignal) {
  const [workspace, profile] = await Promise.all([readPreviewWorkspaceModels(signal), readProfile(signal)])
  signal.throwIfAborted()
  return { ...workspace, profile }
}

export async function readScriptedWelcomePreviewData(mode: 'saas' | 'foss', signal: AbortSignal) {
  // The live discovery and provider-photo endpoints can perform external reads or writes.
  // Read only persisted projections and the public capabilities registry for this replay.
  const [supported, capabilities, profile, budget] = await Promise.all([
    read<{ data: SupportedProvider[]; capability_registry: ProviderCapabilityGroup[] }>('/api/user/supported-providers', signal),
    getAiRuntimeCapabilities(signal).then(response => response.data).catch(() => undefined),
    readProfile(signal),
    getAIBudgetPolicy(signal).catch(() => undefined),
  ])
  signal.throwIfAborted()
  const groups = capabilities?.providers ?? supported.capability_registry
  const modelsByGroup = new Map(groups.map(group => [group.provider, readModels(group)]))
  let selectedProviderId: string | undefined
  const modelsByProvider = new Map<string, WelcomeModel[]>()
  const providers: WelcomeProvider[] = supported.data.filter(provider => provider.value !== 'typesafe').map(provider => {
    const groupId = provider.capability_group?.provider ?? provider.value
    const models = modelsByGroup.get(groupId) ?? []
    const hasWorkspaceModel = mode === 'saas' && Boolean(capabilities?.providers.find(group => group.provider === groupId)
      ?.catalog_models?.some(model => model.catalog_verified && model.chat_available && model.selection_model && model.modality === 'text'))
    if (hasWorkspaceModel) selectedProviderId ??= provider.value
    modelsByProvider.set(provider.value, models)
    return {
      id: provider.value,
      label: provider.label,
      requiresKey: !hasWorkspaceModel,
      url: mode === 'foss' || provider.value === 'openai' && !hasWorkspaceModel ? 'optional' : 'unsupported',
    }
  })
  if (mode === 'foss') {
    providers.push(
      { id: 'custom', label: 'Custom (OpenAI-compatible)', requiresKey: true, url: 'required' },
      { id: 'local', label: 'Local (OpenAI-compatible)', requiresKey: false, url: 'required' },
    )
    const compatible = groups.filter(group => group.protocols.includes('openai_chat_completions'))
      .flatMap(group => modelsByGroup.get(group.provider) ?? [])
    modelsByProvider.set('custom', compatible)
    modelsByProvider.set('local', compatible)
  }
  // A replay can finish with the clickdummy choices when the workspace has no
  // catalogue rows for a provider. These IDs never enter the live model path.
  for (const provider of providers) {
    if (!modelsByProvider.get(provider.id)?.length) modelsByProvider.set(provider.id, previewModels(provider))
  }
  const backgroundModels = [...new Map([...modelsByGroup.entries()].filter(([provider]) => provider !== 'typesafe')
    .flatMap(([, models]) => models)
    .map(model => [model.id, model] as const)).values()]
  return {
    profile,
    providers,
    selectedProviderId,
    modelsByProvider,
    backgroundModels,
    budgetUnavailable: budget === undefined,
    budgetUsd: budget?.active.day ? String(Number(budget.active.day.limit_micros) / 1_000_000) :
      budget ? DEFAULT_DAILY_BUDGET_USD : undefined,
  }
}
