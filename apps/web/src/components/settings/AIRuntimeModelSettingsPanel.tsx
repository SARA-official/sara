'use client'

import { integrationError, parseIntegrationFailure } from './integration-request-error'
import { useEffect, useMemo, useState, type ReactNode } from 'react'
import Link from 'next/link'
import { ChatToolSurfaceSetting } from './ChatToolSurfaceSetting'
import { useLocale, useTranslations } from 'next-intl'
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
  Alert,
  Badge,
  Button,
  Card,
  Combobox,
  EmptyState,
  InfoPopover,
  Input,
  Label,
  PanelCard,
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
  Skeleton,
  Switch,
  Table,
  TableBody,
  TableCaption,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  Textarea,
  cn,
} from '@/design-system'
import { getApiBaseUrl } from '@/lib/api-config'
import { getAuthHeaders } from '@/lib/auth-utils'
import { useChatEnginePresets, useChatThinkingOptions, chatSettingsLineValues } from '@/lib/chat-queries'
import { getKnowledgeOverview, type KnowledgeOverview } from '@/lib/api/knowledge'
import {
  getVoiceInputSettings,
  getVoiceInputStatus,
  type VoiceInputProviderState,
  updateVoiceInputCompareModels,
  updateVoiceInputFallbackModel,
  updateVoiceInputModel,
} from '@/lib/api/voice-input'
import { PROVIDER_KEYS_CHANGED_EVENT } from '@/lib/provider-names'
import {
  createAiRuntimeBinding,
  createAiRuntimeProfile,
  buildApprovedEmbeddingModelOptions,
  buildApprovedRuntimeModelOptions,
  buildChatRuntimeModelOptions,
  findRuntimeModelAlias,
  createRuntimeModelOptionCopy,
  buildVoiceInputModelOptions,
  getAiRuntimeBindings,
  getAiRuntimeCapabilities,
  getAiRuntimeProfiles,
  getAiRuntimeWorkloads,
  resolveAiRuntimeProfilePreview,
  updateAiRuntimeProfile,
  updateAiRuntimeBinding,
  type AIWorkloadSettingsProjection,
  type AIWorkloadSettingsRow,
  type KnowledgeEmbeddingModelCapability,
  type ProviderCapabilityGroup,
  type ResolvedRuntimeProfile,
  type RuntimeModelOption,
  type RuntimeProfile,
  type RuntimeProfileBinding,
  type VoiceInputModelCapability,
} from '@/lib/api/ai-runtime'

import { reasoningEffortChoices, type ThinkingLevelKey } from '@/lib/ai-thinking-level'
import { ThinkingLevelInfo, isThinkingAdjustmentWarning } from './ThinkingLevelInfo'
import { SettingRow } from './SettingRow'
import styles from './AiSettings.module.css'
import {
  formatAIRuntimeSaveWarnings,
  type AIRuntimeSaveResponse,
  type AIRuntimeSaveWarning,
} from './aiRuntimeSaveWarnings'
import { STAMP, formatDisplayStamp } from '@/i18n/formats'

interface ApiKeyRow {
  id: string
  provider_type: string
  provider_name: string
  key_last_four: string
  is_active: boolean
  base_url: string | null
}

interface CurrentWorkspaceCapability {
  platform_admin: boolean
  user?: {
    role?: string | null
  }
}

interface AIRuntimeSettings {
  chat_tool_surface: 'classic' | 'two_rail'
  main_model_response_max_bytes: number
  default_model: string | null
  /** Server-resolved readiness for the active workspace. Contains no credential material. */
  runtime_readiness: {
    ready: boolean
    status: 'ready' | 'model_not_configured' | 'provider_credential_missing'
    code: 'AI_RUNTIME_MODEL_NOT_CONFIGURED' | 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING' | null
    model: string | null
    provider: string | null
    credential_configured: boolean
    unavailable_model?: {
      model: string
      reason: 'stale_historical_model_id'
    }
  } | null
  /** Optional second model, tried once when the primary model's call fails terminally.
   *  `null` means no failover: a failed turn stays failed. */
  fallback_model: string | null
  /** Optional second model for short background work, tried once when its own model's call fails
   *  terminally. Separate from `fallback_model`: one shared fallback would couple the two. */
  auxiliary_fallback_model: string | null
  knowledge_generation_temperature: number
  knowledge_generation_max_tokens: number
  knowledge_generation_enabled: boolean
  /** Model that transcribes a stored voice recording. `null` means voice input is not configured;
   *  nothing is inherited, because a chat model is not a transcription model. */
  voice_input_model: string | null
}

const DEFAULTS: AIRuntimeSettings = {
  chat_tool_surface: 'classic',
  main_model_response_max_bytes: 32 * 1024 * 1024,
  default_model: null,
  runtime_readiness: null,
  fallback_model: null,
  auxiliary_fallback_model: null,
  knowledge_generation_temperature: 0.2,
  knowledge_generation_max_tokens: 2048,
  knowledge_generation_enabled: true,
  voice_input_model: null,
}

const RUNTIME_KEY_OPTIONS = [
  'global.default',
  'canonical_agent.chat',
  'youtube.analysis',
  'canonical_agent.relationship_research',
  'prepared_metadata.agentic_enrichment',
  'knowledge.generation',
  'semantic_memory.wiki_projection',
  'email_triage.step_b',
  'calendar.enrichment',
  'agentic.long_run',
]

const REASONING_EFFORT_AUTO_VALUE = '__auto__'

/**
 * Temperature, output limit, tools and the context budget of a chat answer are read from the binding
 * this workload runs on. Model and thinking are not: they live in the stored chat profile, which
 * `chat.primary` names and the chat configuration on this page edits.
 */
const CHAT_LIMITS_WORKLOAD = 'chat.memory_pass'

type AIRuntimePanelSurface = 'integrations' | 'system-runtime'

const LOAD_TIMEOUT_MS = 10_000
// Safety-net, measured live 2026-08-19: on one real page load (server request
// log for dev-preview, 2026-08-19T16:56:54Z), the primary batch (`/api/user/ai-runtime`,
// `/api/ai-runtime/capabilities`, `/api/me`) completed normally, but the second load phase
// (knowledge overview, runtime profiles, bindings, workloads, api keys -- all five, not just the
// admin-gated three) never reached the server at all: zero request rows, not a slow or failed
// one. That is consistent with the owning component being torn down between the two phases
// (React's effect cleanup aborts the shared controller before the second `Promise.allSettled` is
// ever constructed) -- 49 of 50 real `/settings/ai` loads that same day completed both phases
// normally, matching the owner's own screenshot. Whatever the trigger, a *mounted, still-watched*
// instance of this panel must never be left showing a silent "loading" placeholder forever with
// no way to retry: `workloadsLoadAttempted` only flips to true when the second phase actually
// finishes, and every branch keyed on it besides the reload notice offers no retry affordance.
// This fallback forces that flip once (well past `LOAD_TIMEOUT_MS`, so the normal per-call
// deadline gets first chance to resolve it honestly) so the UI always lands on the
// reload-offering empty state instead of hanging indefinitely.
const STUCK_LOAD_FALLBACK_MS = LOAD_TIMEOUT_MS + 5_000

async function fetchJson<T>(path: string, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) throw new DOMException('The request was cancelled.', 'AbortError')
  const headers = signal
    ? await new Promise<Awaited<ReturnType<typeof getAuthHeaders>>>((resolve, reject) => {
        const onAbort = () => reject(new DOMException('The request was cancelled.', 'AbortError'))
        signal.addEventListener('abort', onAbort, { once: true })
        getAuthHeaders().then(
          (value) => {
            signal.removeEventListener('abort', onAbort)
            resolve(value)
          },
          (error) => {
            signal.removeEventListener('abort', onAbort)
            reject(error)
          }
        )
      })
    : await getAuthHeaders()
  const response = await fetch(`${getApiBaseUrl()}${path}`, { headers, cache: 'no-store', signal })
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    throw parseIntegrationFailure(text, response.status)
  }
  return (await response.json()) as T
}

function withLoadDeadline<T>(
  promise: Promise<T>,
  label: string,
  controller: AbortController
): Promise<T> {
  const { signal } = controller
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const finish = (callback: () => void) => {
      if (settled) return
      settled = true
      window.clearTimeout(timeoutId)
      signal.removeEventListener('abort', onAbort)
      callback()
    }
    const onAbort = () =>
      finish(() => reject(new DOMException('The request was cancelled.', 'AbortError')))
    const timeoutId = window.setTimeout(() => {
      finish(() => reject({ code: label }))
      controller.abort()
    }, LOAD_TIMEOUT_MS)
    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      (value) => finish(() => resolve(value)),
      (error) => finish(() => reject(error))
    )
  })
}

function prettyJson(value: unknown): string {
  return JSON.stringify(value || {}, null, 2)
}

function parseJsonObject(value: string, fallback: Record<string, unknown> = {}) {
  try {
    const parsed = JSON.parse(value || '{}')
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : fallback
  } catch {
    return fallback
  }
}

function toolModeLabel(value: RuntimeProfile['tool_mode'] | undefined) {
  switch (value) {
    case 'none':
      return 'No tools'
    case 'required':
      return 'Require tools'
    case 'provider_default':
      return 'Provider default'
    case 'auto':
    default:
      return 'Auto'
  }
}

type RuntimeCapability = ProviderCapabilityGroup['models'][number]

function asPlainRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function describeSaveError(body: string, t: (key: string) => string, status = 0): string {
  const failure = parseIntegrationFailure(body, status)
  return failure.code === 'AUXILIARY_FALLBACK_MODEL_MATCHES_AUXILIARY'
    ? t('core.auxiliaryFallback.matchesAuxiliary')
    : integrationError(t, failure)
}

function formatTokenCount(value: number): string {
  return value.toLocaleString()
}

function isThinkingBlockedByToolTranscript(
  capability: RuntimeCapability | null,
  toolMode: RuntimeProfile['tool_mode'] | undefined
) {
  return Boolean(
    capability?.supportsThinking &&
    capability.requiresReasoningReplayForToolCalls &&
    !capability.preservesNativeToolTranscript &&
    toolMode !== 'none'
  )
}

function reasoningEffortSelectValue(profile: RuntimeProfile | null | undefined) {
  return profile?.reasoning_effort || REASONING_EFFORT_AUTO_VALUE
}

function reasoningEffortOptions(capability: RuntimeCapability | null, label: (level: ThinkingLevelKey) => string) {
  if (!capability?.supportsReasoning) return []
  return [
    {
      value: REASONING_EFFORT_AUTO_VALUE,
      label: 'Auto',
    },
    ...reasoningEffortChoices(capability).map(entry => ({ value: entry.value, label: label(entry.level) })),
  ]
}

function supportsReasoningMode(capability: RuntimeCapability | null) {
  return Boolean(capability?.supportsThinking || capability?.supportsReasoning)
}

function reasoningModeLabel(capability: RuntimeCapability | null) {
  if (capability?.supportsThinking && capability.supportsReasoning)
    return 'Thinking + reasoning effort'
  return capability?.supportsThinking ? 'Thinking mode' : 'Reasoning mode'
}

function reasoningSwitchLabel(capability: RuntimeCapability | null) {
  return capability?.supportsThinking ? 'Thinking' : 'Reasoning'
}

function reasoningEffortLabel(capability: RuntimeCapability | null) {
  if (capability?.reasoningParamLocation === 'reasoning_effort') return 'Reasoning effort'
  return 'Effort'
}

function reasoningModeEnabled(
  profile: RuntimeProfile | null | undefined,
  capability: RuntimeCapability | null
) {
  if (!profile) return false
  return capability?.supportsThinking
    ? Boolean(profile.thinking_enabled)
    : Boolean(profile.reasoning_enabled)
}

function withReasoningMode(
  profile: RuntimeProfile,
  capability: RuntimeCapability | null,
  checked: boolean
): RuntimeProfile {
  if (capability?.supportsThinking) {
    return {
      ...profile,
      thinking_enabled: checked,
      reasoning_enabled: checked && Boolean(capability.supportsReasoning),
      reasoning_effort: checked && capability.supportsReasoning ? profile.reasoning_effort : null,
    }
  }
  return {
    ...profile,
    thinking_enabled: false,
    reasoning_enabled: checked && Boolean(capability?.supportsReasoning),
    reasoning_effort: checked && capability?.supportsReasoning ? profile.reasoning_effort : null,
  }
}

function reasoningModeDescription(
  capability: RuntimeCapability | null,
  toolMode: RuntimeProfile['tool_mode'] | undefined
) {
  if (!supportsReasoningMode(capability))
    return 'This model has no hidden reasoning mode in the registry.'
  if (capability?.provider === 'qwen' && capability.supportsThinking) {
    return 'When Qwen Thinking is enabled with tools, SARA replays the provider reasoning_content on later tool rounds using preserve_thinking. That replay is sent back as input and is billed as input on those later rounds. Reasoning text stays hidden. GLM 5.2 and OpenRouter replay are not enabled.'
  }
  if (capability?.supportsThinking && capability.supportsReasoning) {
    return 'DeepSeek has one hidden reasoning capability. Thinking turns it on; reasoning effort is the effort level sent with that thinking call. They are connected settings, not two separate engines. Tools can stay enabled because SARA now replays provider reasoning_content during tool loops. Hidden reasoning stays internal.'
  }
  if (capability?.supportsThinking) {
    if (isThinkingBlockedByToolTranscript(capability, toolMode)) {
      return 'This provider requires transcript replay before thinking can be combined with tools.'
    }
    return 'Provider thinking mode for hidden reasoning content. Hidden reasoning stays internal.'
  }
  return 'Model-side reasoning control. Hidden reasoning stays internal.'
}

/** Runtime keys that resolve to the same profile as the Core AI Model by default (the
 *  `default.fast_chat` binding both `global.default` and `canonical_agent.chat` share at
 *  tenant provisioning). Used only to phrase governance in plain language, never to compute
 *  an actual resolved value -- `row.effective` is always the source of truth for that. */
const WORKLOAD_FAMILY_ORDER = [
  'chat',
  'agent',
  'email',
  'knowledge',
  'prepared_work',
  'toolbroker',
  'uconnector',
] as const

type PredeciderChoice =
  | { kind: 'profile'; profileId: string }
  | { kind: 'native'; model: string }
  | { kind: 'catalog'; model: string }

function withRetainedRuntimeModelOption(
  options: RuntimeModelOption[],
  value: string | null | undefined,
  unavailableDescription: string,
  retainedLabel?: string
): RuntimeModelOption[] {
  if (!value || options.some((option) => option.value === value)) return options
  return [
    {
      value,
      label: retainedLabel || value,
      searchText: `${retainedLabel ?? ''} ${value}`.trim(),
      description: unavailableDescription,
      disabled: true,
    },
    ...options,
  ]
}

function isNativePredeciderProfile(profile: RuntimeProfile, model: string): boolean {
  return profile.is_enabled && profile.provider === 'typesafe' &&
    profile.protocol === 'typesafe_systemone' && profile.model === model &&
    profile.tool_mode === 'none' && !profile.reasoning_enabled && !profile.thinking_enabled &&
    [profile.max_tokens, profile.temperature, profile.top_p, profile.presence_penalty,
      profile.frequency_penalty, profile.reasoning_effort].every((value) => value == null) &&
    Object.keys(profile.response_format).length === 0 &&
    Object.keys(profile.thinking_config).length === 0
}

type WorkloadTranslate = (key: string, values?: Record<string, string | number>) => string

type RouteRow = Pick<AIWorkloadSettingsRow, 'route_usage_24h' | 'route_warning'>

function totalRouteCalls(rows: RouteRow[]): number | null {
  let total = 0
  for (const { route_usage_24h: usage } of rows) {
    if (!usage) return null
    total += usage.token_plan + usage.direct + usage.other
    for (const fallback of usage.fallbacks) total += fallback.count
  }
  return total
}

function configuredRouteLabel(t: WorkloadTranslate, row: AIWorkloadSettingsRow) {
  const { effective, configured_route: route } = row
  if (effective.status === 'disabled') return t('diagnostics.routeDisabled')
  const { model, provider } = effective
  if (route === 'token_plan') return t('diagnostics.routeTokenPlan', { model })
  if (route === 'typesafe') return t('diagnostics.routeTypesafe', { model })
  if (route === 'direct') return t('diagnostics.routeDirect', { model, provider })
  return t('diagnostics.routeUnknown', { model, provider })
}

function renderRouteUsage(t: WorkloadTranslate, row: RouteRow) {
  const { route_usage_24h: usage, route_warning: warning } = row
  return (
    <>
      {warning && (
        <Badge size="xs" tone="warning">
          {t('diagnostics.routeWarning', { model: warning.token_plan_model })}
        </Badge>
      )}
      {usage ? (
        <>
          <div>
            {t('diagnostics.routeCounts', {
              plan: usage.token_plan,
              direct: usage.direct,
              other: usage.other,
            })}
          </div>
          {usage.fallbacks.length === 0 && <div>{t('diagnostics.routeNoFallbacks')}</div>}
          {usage.fallbacks.map(({ from_provider, to_provider, reason, count }) => (
            <div key={JSON.stringify([from_provider, to_provider, reason])}>
              {t('diagnostics.routeFallback', {
                from: from_provider === 'tokenplan' ? t('diagnostics.routePlanName') : from_provider,
                to: to_provider === 'tokenplan' ? t('diagnostics.routePlanName') : to_provider,
                reason: reason === 'PROVIDER_TRANSPORT_NOT_STARTED' ? t('diagnostics.routeUnreachable') : reason,
                count,
              })}
            </div>
          ))}
        </>
      ) : t('diagnostics.routeUsageUnavailable')}
    </>
  )
}

function familyLabel(t: WorkloadTranslate, family: string): string {
  const knownFamilies = new Set(WORKLOAD_FAMILY_ORDER as readonly string[])
  return knownFamilies.has(family) ? t(`diagnostics.family.${family}`) : family
}

function groupWorkloadsByFamily(
  workloads: AIWorkloadSettingsRow[]
): Array<[string, AIWorkloadSettingsRow[]]> {
  const grouped = new Map<string, AIWorkloadSettingsRow[]>()
  for (const row of workloads) {
    const bucket = grouped.get(row.family)
    if (bucket) bucket.push(row)
    else grouped.set(row.family, [row])
  }
  const orderedFamilies = [
    ...WORKLOAD_FAMILY_ORDER.filter((family) => grouped.has(family)),
    ...Array.from(grouped.keys())
      .filter((family) => !(WORKLOAD_FAMILY_ORDER as readonly string[]).includes(family))
      .sort(),
  ]
  return orderedFamilies.map((family) => [family, grouped.get(family) || []])
}

/**
 * Localized copy for the redesigned "Integrations" surface only. Kept separate from
 * `toolModeLabel` / `reasoningMode*` above (which stay hardcoded English) rather than adding a
 * `t` parameter to those, because the untouched `system-runtime` surface below still calls them
 * directly and this redesign does not change that surface's behavior or copy.
 */
function lToolModeLabel(t: WorkloadTranslate, value: RuntimeProfile['tool_mode'] | undefined) {
  switch (value) {
    case 'none':
      return t('core.toolUsage.options.none')
    case 'required':
      return t('core.toolUsage.options.required')
    case 'provider_default':
      return t('core.toolUsage.options.providerDefault')
    case 'auto':
    default:
      return t('core.toolUsage.options.auto')
  }
}

/** Title and one line of a section inside the open settings card. */
function SectionHead({
  title,
  description,
  details,
}: {
  title: string
  description?: string
  /** A line below the description that opens the full explanation. */
  details?: ReactNode
}) {
  return (
    <div className={styles.lines}>
      <h3 className={styles.sectionTitle}>{title}</h3>
      {description ? <p className={styles.help}>{description}</p> : null}
      {details ? <div>{details}</div> : null}
    </div>
  )
}

function LoadingRows() {
  return (
    <div className={styles.stackWide} aria-busy="true">
      <Skeleton size="lg" />
      <Skeleton size="lg" />
      <Skeleton size="lg" />
      <Skeleton size="lg" />
    </div>
  )
}

export function AIRuntimeModelSettingsPanel({
  surface = 'integrations',
}: {
  surface?: AIRuntimePanelSurface
} = {}) {
  const isSystemRuntime = surface === 'system-runtime'
  const [canManageModels, setCanManageModels] = useState<boolean | null>(null)
  const t = useTranslations('settings.aiRuntime')
  const errors = useTranslations('settings.integrationErrors')
  // The information popover prints `message`; hand it the translated sentence, never Core's wording.
  const withTranslatedWarnings = <T extends { code: string; message: string }>(list?: readonly T[]) =>
    list?.map(warning => ({ ...warning, message: integrationError(errors, warning) }))
  const [loading, setLoading] = useState(true)
  const [hasPrimaryData, setHasPrimaryData] = useState(false)
  const [primaryLoadError, setPrimaryLoadError] = useState<string | null>(null)
  const [optionalLoadWarning, setOptionalLoadWarning] = useState<string | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [success, setSuccess] = useState<string | null>(null)
  const [saveWarnings, setSaveWarnings] = useState<AIRuntimeSaveWarning[]>([])
  const [apiKeys, setApiKeys] = useState<ApiKeyRow[]>([])
  const [apiKeysReadable, setApiKeysReadable] = useState(false)
  // The voice-input choice lives in the same tenant `ai_runtime` setting but is read and written
  // through its own endpoint, so it is tracked separately from the main settings payload. `null`
  // for "saved" before the first successful read means: unknown, do not write.
  const [savedVoiceInputModel, setSavedVoiceInputModel] = useState<{
    model: string | null
  } | null>(null)
  // The alternative model for a recording the selected model did not transcribe. `null` before the
  // first successful read means: unknown, do not write. `isDefault`: nobody chose it yet.
  const [voiceInputFallback, setVoiceInputFallback] = useState<{
    saved: string | null
    value: string | null
    isDefault: boolean
  } | null>(null)
  // Compare mode: every recording is transcribed by each listed model. `null` = not read yet.
  const [voiceInputCompare, setVoiceInputCompare] = useState<{
    saved: string[]
    value: string[]
  } | null>(null)
  // Last known provider state per voice model (read-only, from persisted provider attempts).
  const [voiceProviderStates, setVoiceProviderStates] = useState<VoiceInputProviderState[]>([])
  const [knowledgeOverview, setKnowledgeOverview] = useState<KnowledgeOverview | null>(null)
  const [embeddingModels, setEmbeddingModels] = useState<KnowledgeEmbeddingModelCapability[]>([])
  const [embeddingModelDraft, setEmbeddingModelDraft] = useState<string | null>(null)
  const [embeddingProfileSaving, setEmbeddingProfileSaving] = useState(false)
  const [voiceInputModels, setVoiceInputModels] = useState<VoiceInputModelCapability[]>([])
  const [workloadProjection, setWorkloadProjection] = useState<AIWorkloadSettingsProjection | null>(
    null
  )
  const [settings, setSettings] = useState<AIRuntimeSettings>(DEFAULTS)
  const [jevFallbackDraft,setJevFallbackDraft] = useState<string | null | undefined>(undefined)
  const [jevOutageSaving,setJevOutageSaving] = useState(false)
  // Distinguishes "still fetching" from "fetched and genuinely came back empty" for the
  // workload diagnostics -- measured live (2026-08-19): as a real workspace admin, this fetch
  // sometimes never completes even though sibling optional fetches on the same page do, with no
  // error surfaced anywhere else. Without this flag the empty state reads as "loading" forever.
  const [workloadsLoadAttempted, setWorkloadsLoadAttempted] = useState(false)
  const [capabilityGroups, setCapabilityGroups] = useState<ProviderCapabilityGroup[]>([])
  const [runtimeProfiles, setRuntimeProfiles] = useState<RuntimeProfile[]>([])
  const [runtimeProfilesLoaded, setRuntimeProfilesLoaded] = useState(false)
  const [runtimeProfilesReadable, setRuntimeProfilesReadable] = useState(false)
  const [runtimeBindings, setRuntimeBindings] = useState<RuntimeProfileBinding[]>([])
  const [runtimeBindingsReadable, setRuntimeBindingsReadable] = useState(false)
  const [predeciderEnabledDraft, setPredeciderEnabledDraft] = useState<boolean | null>(null)
  const [predeciderChoiceDraft, setPredeciderChoiceDraft] = useState<PredeciderChoice | null>(null)
  const [predeciderSaving, setPredeciderSaving] = useState(false)
  const [selectedProfileId, setSelectedProfileId] = useState<string>('')
  const [profileDraft, setProfileDraft] = useState<RuntimeProfile | null>(null)
  const [compressionPercent, setCompressionPercent] = useState<string | null>(null)
  const chatConfigurationQuery = useChatEnginePresets()
  const [chatProfileDraft, setChatProfileDraft] = useState<RuntimeProfile | null>(null)
  const [chatProfileSaving, setChatProfileSaving] = useState(false)
  const [chatEffortDraft, setChatEffortDraft] = useState<{ profileId: string; model: string; value: string | null } | null>(null)
  const [profileSaving, setProfileSaving] = useState(false)
  const [bindingDraft, setBindingDraft] = useState({
    runtime_key: 'global.default',
    scope_type: 'global' as RuntimeProfileBinding['scope_type'],
    scope_id: '',
    profile_id: '',
    priority: 100,
    condition: '{}',
  })
  const [bindingSaving, setBindingSaving] = useState(false)
  const [resolveInput, setResolveInput] = useState({
    runtime_key: 'canonical_agent.chat',
    agent_id: '',
    hat_id: '',
    source_type: '',
    recipe_key: '',
    state: '{}',
  })
  const [resolveResult, setResolveResult] = useState<ResolvedRuntimeProfile | null>(null)
  const [resolving, setResolving] = useState(false)
  // Diagnostics rows carry a raw resolver string (provider/model/profile_key/runtime_key/source).
  // That is engineer output, not a verdict, so it stays behind a per-row disclosure instead of
  // being printed on all 28 rows by default.
  const [expandedDiagnosticsRaw, setExpandedDiagnosticsRaw] = useState<Set<string>>(new Set())

  useEffect(() => {
    let active = true
    const controller = new AbortController()

    const load = async () => {
      setLoading(true)
      setRuntimeProfilesReadable(false)
      setRuntimeBindingsReadable(false)
      setPredeciderEnabledDraft(null)
      setPredeciderChoiceDraft(null)
      setHasPrimaryData(false)
      setPrimaryLoadError(null)
      setOptionalLoadWarning(null)
      try {
        const [runtimeRes, capabilitiesRes, me] = await Promise.all([
          withLoadDeadline(
            fetchJson<{ data: AIRuntimeSettings }>('/api/user/ai-runtime', controller.signal),
            'RUNTIME_TIMEOUT',
            controller
          ),
          withLoadDeadline(
            getAiRuntimeCapabilities(controller.signal),
            'CAPABILITIES_TIMEOUT',
            controller
          ),
          withLoadDeadline(
            fetchJson<CurrentWorkspaceCapability>('/api/me', controller.signal),
            'WORKSPACE_TIMEOUT',
            controller
          ),
        ])
        if (!active) return

        setSettings({ ...DEFAULTS, ...(runtimeRes.data || {}) })
        const flatCapabilities = new Map(
          (capabilitiesRes.data.models || []).map((model) => [`${model.provider}:${model.model}`, model])
        )
        setCapabilityGroups((capabilitiesRes.data.providers || []).map((group) => ({
          ...group,
          models: group.models.map((model) => ({
            ...model,
            ...flatCapabilities.get(`${model.provider}:${model.model}`),
          })),
        })))
        setEmbeddingModels(capabilitiesRes.data.embedding_models || [])
        setVoiceInputModels(capabilitiesRes.data.voice_input_models || [])
        setHasPrimaryData(true)
        setLoading(false)

        const canManageWorkspaceCredentials =
          me.platform_admin === true || me.user?.role === 'admin'
        setCanManageModels(canManageWorkspaceCredentials)
        const [overviewResult, profilesResult, bindingsResult, workloadsResult, keysResult] =
          await Promise.allSettled([
            withLoadDeadline(
              getKnowledgeOverview(controller.signal),
              'KNOWLEDGE_TIMEOUT',
              controller
            ),
            withLoadDeadline(
              canManageWorkspaceCredentials
                ? getAiRuntimeProfiles(controller.signal)
                : Promise.resolve({ data: [] }),
              'PROFILES_TIMEOUT',
              controller
            ).then((result) => {
              if (active) {
                setRuntimeProfiles(result.data || [])
                setRuntimeProfilesReadable(true)
                setRuntimeProfilesLoaded(true)
              }
              return result
            }, (error) => {
              if (active) setRuntimeProfilesLoaded(true)
              throw error
            }),
            withLoadDeadline(
              canManageWorkspaceCredentials
                ? getAiRuntimeBindings(controller.signal)
                : Promise.resolve({ data: [] }),
              'BINDINGS_TIMEOUT',
              controller
            ),
            withLoadDeadline<{ data: AIWorkloadSettingsProjection | null }>(
              canManageWorkspaceCredentials
                ? getAiRuntimeWorkloads(controller.signal)
                : Promise.resolve({ data: null }),
              'WORKLOADS_TIMEOUT',
              controller
            ),
            withLoadDeadline(
              canManageWorkspaceCredentials
                ? fetchJson<{ data: ApiKeyRow[] }>('/api/user/api-keys', controller.signal)
                : Promise.resolve({ data: [] }),
              'CREDENTIALS_TIMEOUT',
              controller
            ),
          ])
        if (!active) return

        const overview = overviewResult.status === 'fulfilled' ? overviewResult.value : null
        const profilesRes =
          profilesResult.status === 'fulfilled' ? profilesResult.value : { data: [] }
        const bindingsRes =
          bindingsResult.status === 'fulfilled' ? bindingsResult.value : { data: [] }
        const workloadsRes =
          workloadsResult.status === 'fulfilled' ? workloadsResult.value : { data: null }
        const keysRes = keysResult.status === 'fulfilled' ? keysResult.value : { data: [] }
        const nextProfiles = profilesRes.data || []
        const chatLimitsEffective = workloadsRes.data?.workloads.find(
          (row) => row.workload === CHAT_LIMITS_WORKLOAD
        )?.effective
        const chatLimitsProfileId =
          chatLimitsEffective?.status === 'resolved' ? chatLimitsEffective.profile_id : null

        setApiKeys((keysRes.data || []).filter((item) => item.is_active))
        setApiKeysReadable(canManageWorkspaceCredentials && keysResult.status === 'fulfilled')
        setKnowledgeOverview(overview)
        setRuntimeBindings(bindingsRes.data || [])
        setRuntimeBindingsReadable(
          canManageWorkspaceCredentials && bindingsResult.status === 'fulfilled'
        )
        setWorkloadProjection(workloadsRes.data)
        setEmbeddingModelDraft(null)
        setWorkloadsLoadAttempted(true)
        const fallbackProfile =
          nextProfiles.find((profile) => profile.profile_key === 'default.fast_chat') ||
          nextProfiles[0] ||
          null
        const selected = !isSystemRuntime && chatLimitsProfileId
            ? nextProfiles.find((profile) => profile.id === chatLimitsProfileId) || null
            : fallbackProfile
        setSelectedProfileId(selected?.id || '')
        setProfileDraft(selected)
        setCompressionPercent(null)
        setBindingDraft((prev) => ({
          ...prev,
          profile_id: selected?.id || prev.profile_id,
        }))

        const optionalFailures = [
          overviewResult,
          profilesResult,
          bindingsResult,
          workloadsResult,
          keysResult,
        ].filter((result) => result.status === 'rejected').length
        if (optionalFailures > 0) {
          setOptionalLoadWarning(
            t('notices.optionalUnavailable', { count: optionalFailures })
          )
        }
      } catch (err) {
        if (!active) return
        setHasPrimaryData(false)
        setPrimaryLoadError(
          integrationError(errors, err, t('notices.loadFailedDefault'))
        )
        setLoading(false)
      }
    }

    void load()
    return () => {
      active = false
      controller.abort()
    }
  }, [isSystemRuntime, loadAttempt])

  // See STUCK_LOAD_FALLBACK_MS above: guarantees `workloadsLoadAttempted` eventually becomes
  // true for a mounted instance even if the second load phase never got attempted at all, so the
  // diagnostics section always resolves into the reload-offering empty state rather than an
  // indefinite, unactionable "loading" message.
  useEffect(() => {
    if (!hasPrimaryData || workloadsLoadAttempted) return
    const timer = window.setTimeout(() => {
      setWorkloadsLoadAttempted(true)
    }, STUCK_LOAD_FALLBACK_MS)
    return () => window.clearTimeout(timer)
  }, [hasPrimaryData, workloadsLoadAttempted, loadAttempt])

  const providerSummary = useMemo(() => {
    const grouped = new Map<string, number>()
    for (const key of apiKeys) {
      if (['uconnector', 'brave', 'serper'].includes(key.provider_type)) continue
      const group = capabilityGroups.find(
        (item) => item.provider === key.provider_name || item.aliases?.includes(key.provider_name)
      )
      const label = group?.provider === 'typesafe'
        ? t('shared.nativeProviderLabel')
        : group?.label || key.provider_name
      grouped.set(label, (grouped.get(label) || 0) + 1)
    }
    return Array.from(grouped.entries())
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([provider, count]) => ({ provider, count }))
  }, [apiKeys, capabilityGroups, t])

  const workloadRows = useMemo(() => workloadProjection?.workloads || [], [workloadProjection])
  const chatLimitsWorkload = useMemo(
    () => workloadRows.find((row) => row.workload === CHAT_LIMITS_WORKLOAD) || null,
    [workloadRows]
  )
  const chatLimitsEffective =
    chatLimitsWorkload?.effective.status === 'resolved' ? chatLimitsWorkload.effective : null
  const preparedEmbeddingChunkWorkload = workloadRows.find(
    (row) => row.workload === 'prepared.embedding.chunk'
  )
  const preparedEmbeddingChunkEffective =
    preparedEmbeddingChunkWorkload?.effective.status === 'resolved'
      ? preparedEmbeddingChunkWorkload.effective
      : null
  const preparedEmbeddingQueryWorkload = workloadRows.find(
    (row) => row.workload === 'prepared.embedding.query'
  )
  const preparedEmbeddingQueryEffective =
    preparedEmbeddingQueryWorkload?.effective.status === 'resolved'
      ? preparedEmbeddingQueryWorkload.effective
      : null
  const workloadGroups = useMemo(() => groupWorkloadsByFamily(workloadRows), [workloadRows])
  const unlistedUsage = workloadProjection?.unlisted_usage_24h
  const totalCalls = unlistedUsage ? totalRouteCalls([...workloadRows, ...unlistedUsage]) : null

  const modelLocale = useLocale()
  const catalogCopy = useMemo(() => createRuntimeModelOptionCopy(modelLocale, t), [modelLocale, t])

  const modelOptions = useMemo(
    () => buildApprovedRuntimeModelOptions(capabilityGroups, catalogCopy),
    [capabilityGroups, catalogCopy]
  )
  // Workspace outage policy lives on one existing stable system profile, not its scoped bindings.
  const jevOutageProfile=runtimeProfiles.find(profile=>profile.profile_key==='canonical_agent.tool_intent_normalizer')
  const jevOutageStored=asPlainRecord(asPlainRecord(jevOutageProfile?.runtime_flags).jev_outage)
  const jevFallbackSaved=typeof jevOutageStored.fallback_model==='string' && jevOutageStored.fallback_model.trim() ? jevOutageStored.fallback_model.trim() : null
  const jevFallbackModel=jevFallbackDraft===undefined ? jevFallbackSaved : jevFallbackDraft
  const jevOutageEditable=canManageModels===true&&runtimeProfilesReadable&&Boolean(jevOutageProfile)
  const jevOutageChanged=jevFallbackModel!==jevFallbackSaved
  const jevReplacementOptions: RuntimeModelOption[]=[
    ...capabilityGroups.filter(group=>group.provider==='typesafe'&&group.activeSelectable).flatMap(group=>group.models)
      .filter(model=>model.provider==='typesafe'&&model.protocol==='typesafe_systemone'&&!model.deprecated)
      .map(model=>({value:model.model,label:model.label,searchText:model.model,provider:model.provider,protocol:model.protocol,capability:model})),
  ]
  const jevReplacementUnavailable=Boolean(jevFallbackModel&&!jevReplacementOptions.some(option=>option.value===jevFallbackModel))
  const chatModelOptions = useMemo(
    () => buildChatRuntimeModelOptions(capabilityGroups, t('tokenPlan.includedGroup'), catalogCopy),
    [capabilityGroups, catalogCopy, t]
  )
  const modelCatalogEmptyMessage = useMemo(() => {
    const catalogErrors = capabilityGroups
      .filter((group) => group.catalog_status === 'not_loaded' || group.catalog_status === 'partial' || group.catalog_status === 'unavailable')
      .map((group) => group.catalog_error ? integrationError(errors, group.catalog_error) : null)
      .filter((message): message is string => Boolean(message))
    return catalogErrors.length > 0 ? catalogErrors.join(' ') : t('shared.noModels')
  }, [capabilityGroups, t, errors])
  const runtimeModelOptionByValue = useMemo(
    () => new Map(modelOptions.map((option) => [option.value, option])),
    [modelOptions]
  )
  const tokenPlanMediaModels = useMemo(
    () =>
      capabilityGroups
        .flatMap((group) => group.catalog_models ?? [])
        .filter(
          (model) =>
            model.includedInTokenPlan &&
            model.modality !== 'text' &&
            model.modality !== 'unknown'
        ),
    [capabilityGroups]
  )

  const embeddingModelOptions = useMemo(
    () => buildApprovedEmbeddingModelOptions(embeddingModels),
    [embeddingModels]
  )
  const selectedEmbeddingModel = embeddingModelDraft ?? preparedEmbeddingChunkEffective?.model ?? null
  const selectedEmbeddingCapability = embeddingModels.find(
    (model) => model.model === selectedEmbeddingModel
  ) ?? null
  const embeddingProfileChanged = Boolean(
    preparedEmbeddingChunkEffective && selectedEmbeddingCapability &&
      (selectedEmbeddingCapability.model !== preparedEmbeddingChunkEffective.model ||
        selectedEmbeddingCapability.provider !== preparedEmbeddingChunkEffective.provider)
  )
  const embeddingRuntimeStatus = !workloadsLoadAttempted
    ? 'loading'
    : workloadProjection === null
      ? 'unknown'
      : preparedEmbeddingChunkEffective
        ? 'available'
        : 'unavailable'
  const embeddingCredentialMetadata = !preparedEmbeddingChunkEffective || !apiKeysReadable
    ? 'unknown'
    : apiKeys.some(
        (key) => key.provider_name.trim().toLowerCase() === preparedEmbeddingChunkEffective.provider
      )
      ? 'configured'
      : 'missing'
  const embeddingProfilesShared = Boolean(
    preparedEmbeddingChunkEffective && preparedEmbeddingQueryEffective &&
      preparedEmbeddingChunkEffective.profile_id === preparedEmbeddingQueryEffective.profile_id
  )

  const voiceInputModelOptions = useMemo(
    () =>
      buildVoiceInputModelOptions(voiceInputModels, {
        unverified: t('core.voiceInput.unverified'),
        streaming_only: t('core.voiceInput.streamingOnly'),
      }),
    [voiceInputModels, t]
  )
  // Only a model that has transcribed a stored recording may stand in, and never the selected one.
  const voiceInputFallbackOptions = useMemo(
    () =>
      buildVoiceInputModelOptions(
        voiceInputModels.filter(
          (model) => model.verification === 'verified' && model.model !== settings.voice_input_model
        ),
        {}
      ),
    [voiceInputModels, settings.voice_input_model]
  )
  const describeVoiceProviderState = (model: string | null | undefined): string | null => {
    const state = model ? voiceProviderStates.find((entry) => entry.model === model) : null
    if (!state) return null
    const clock = (iso: string | null) => {
      if (!iso) return null
      const date = new Date(iso)
      return Number.isNaN(date.getTime())
        ? null
        : formatDisplayStamp(null, date, undefined, { style: STAMP.clock })
    }
    const at = clock(state.last_at) ?? '–'
    if (state.last_status === 'ok') return t('core.voiceInput.providerStateOk', { time: at })
    const until = clock(state.available_again_at)
    switch (state.reason) {
      case 'PROVIDER_QUOTA_EXHAUSTED':
        return until
          ? t('core.voiceInput.providerStateQuotaUntil', { time: until })
          : t('core.voiceInput.providerStateQuota', { time: at })
      case 'PROVIDER_BILLING_REQUIRED':
        return t('core.voiceInput.providerStateBilling', { time: at })
      case 'PROVIDER_CREDENTIAL_INVALID':
        return t('core.voiceInput.providerStateCredential', { time: at })
      case 'PROVIDER_RATE_LIMITED':
        return t('core.voiceInput.providerStateRateLimited', { time: at })
      default:
        return t('core.voiceInput.providerStateFailed', {
          time: at,
          status: state.http_status === null ? '–' : String(state.http_status),
        })
    }
  }
  const selectedVoiceInputModel =
    voiceInputModels.find((model) => model.model === settings.voice_input_model) ?? null
  // Honest state line under the selector: nothing chosen, chosen but no key, or chosen and keyed.
  // The key list is only loaded for people who may manage credentials, so "no key" is only
  // claimed when that list was actually readable.
  const voiceInputKeyConnected = selectedVoiceInputModel
    ? apiKeys.some((key) => {
        const name = (key.provider_name || '').toLowerCase()
        return name === selectedVoiceInputModel.provider || name === 'gemini'
      })
    : false

  useEffect(() => {
    if (!hasPrimaryData) return
    let active = true
    getVoiceInputSettings()
      .then((result) => {
        if (!active) return
        setSavedVoiceInputModel({ model: result.voice_input_model })
        setSettings((prev) => ({ ...prev, voice_input_model: result.voice_input_model }))
        if (Array.isArray(result.voice_input_compare_models)) {
          setVoiceInputCompare({
            saved: result.voice_input_compare_models,
            value: result.voice_input_compare_models,
          })
        }
        // An older Core does not send the field; the row then stays disabled.
        if (result.voice_input_fallback_model !== undefined) {
          setVoiceInputFallback({
            saved: result.voice_input_fallback_model,
            value: result.voice_input_fallback_model,
            isDefault: result.voice_input_fallback_model_is_default === true,
          })
        }
      })
      .catch(() => {
        // Left unknown on purpose: an unreadable choice is never overwritten by a save.
      })
    getVoiceInputStatus()
      .then((status) => {
        if (active) setVoiceProviderStates(status.provider_states ?? [])
      })
      .catch(() => {
        // No state line is shown; the row itself stays usable.
      })
    return () => {
      active = false
    }
  }, [hasPrimaryData, loadAttempt])

  // A key saved or removed in the provider card above changes what the voice input row may claim,
  // so the list is read again right then. Only for people whose list was readable to begin with.
  useEffect(() => {
    if (!apiKeysReadable) return
    const reread = () => {
      fetchJson<{ data: ApiKeyRow[] }>('/api/user/api-keys')
        .then((result) => setApiKeys((result.data || []).filter((item) => item.is_active)))
        .catch(() => {
          // The list on screen stays as it was; the next page load reads it again.
        })
    }
    window.addEventListener(PROVIDER_KEYS_CHANGED_EVENT, reread)
    return () => window.removeEventListener(PROVIDER_KEYS_CHANGED_EVENT, reread)
  }, [apiKeysReadable])

  const capabilityByModel = useMemo(() => {
    const map = new Map<string, ProviderCapabilityGroup['models'][number]>()
    for (const group of capabilityGroups) {
      for (const model of group.models) {
        if (!model.deprecated) map.set(model.model, model)
      }
    }
    for (const option of modelOptions) {
      if (option.capability) map.set(option.value, option.capability)
    }
    return map
  }, [capabilityGroups, modelOptions])

  const predeciderWorkload = workloadRows.find(
    (row) => row.workload === 'chat.tool_intent_normalizer'
  )
  const predeciderBindings = runtimeBindings.filter(
    (binding) => binding.runtime_key === 'canonical_agent.tool_intent_normalizer'
  )
  // This simple control owns only an unambiguous workspace default. Scoped and conditional
  // bindings keep their existing precedence and are never rewritten by this control.
  const predeciderBinding = predeciderBindings.length === 1 ? predeciderBindings[0] : null
  const predeciderComplexBindings =
    predeciderBindings.length > 1 ||
    predeciderBindings.some(
      (binding) =>
        binding.scope_type !== 'global' || binding.scope_id !== null ||
        Object.keys(binding.condition).length > 0
    ) ||
    (predeciderWorkload?.effective.status === 'resolved'
      ? !predeciderBinding?.is_active ||
        predeciderBinding.id !== predeciderWorkload.effective.binding_id ||
        predeciderBinding.profile_id !== predeciderWorkload.effective.profile_id
      : predeciderWorkload?.effective.binding_id != null &&
        predeciderWorkload.effective.binding_id !== predeciderBinding?.id)
  const predeciderLoaded = Boolean(
    predeciderWorkload && runtimeBindingsReadable && runtimeProfilesReadable
  )
  const predeciderSavedEnabled = predeciderWorkload?.effective.status === 'resolved'
  const predeciderEnabled = predeciderEnabledDraft ?? predeciderSavedEnabled
  const predeciderSavedProfileId = predeciderBinding?.profile_id ||
    (predeciderWorkload?.effective.status === 'resolved'
      ? predeciderWorkload.effective.profile_id : null)
  const predeciderChoice: PredeciderChoice | null = predeciderChoiceDraft ??
    (predeciderSavedProfileId ? { kind: 'profile', profileId: predeciderSavedProfileId } : null)
  const predeciderProfileId = predeciderChoice?.kind === 'profile' ? predeciderChoice.profileId : null
  const predeciderNativeModel = predeciderChoice?.kind === 'native' ? predeciderChoice.model : null
  const predeciderCatalogModel = predeciderChoice?.kind === 'catalog' ? predeciderChoice.model : null
  const predeciderNativeKeyReady = apiKeysReadable && apiKeys.some(
    (key) => key.is_active && (key.provider_name === 'typesafe' || key.provider_type === 'typesafe')
  )
  const predeciderNativeModels = capabilityGroups
    .filter((group) => group.provider === 'typesafe' && group.activeSelectable)
    .flatMap((group) => group.models)
    .filter((model) => model.provider === 'typesafe' &&
      model.protocol === 'typesafe_systemone' && !model.deprecated)
  const predeciderProfileOptions = runtimeProfiles.map((profile) => {
    const group = capabilityGroups.find((item) => item.provider === profile.provider)
    const selectableModel = runtimeModelOptionByValue.get(profile.model)
    const capability = selectableModel?.capability || capabilityByModel.get(profile.model)
    const sameModelProfiles = runtimeProfiles.filter(
      (item) => item.provider === profile.provider && item.model === profile.model
    )
    const configuration = sameModelProfiles.length > 1
      ? profile.label !== profile.profile_key && !profile.label.includes('canonical_agent.')
        ? profile.label
        : t('predecider.configuration', {
            number: sameModelProfiles.findIndex((item) => item.id === profile.id) + 1,
          })
      : null
    return {
      value: profile.id,
      label: [capability?.label || profile.model, group?.label || profile.provider, configuration]
        .filter(Boolean).join(' · '),
      searchText: `${profile.label} ${profile.profile_key} ${profile.provider} ${profile.model}`,
      description: profile.protocol === 'typesafe_systemone'
        ? t(!predeciderNativeKeyReady
            ? apiKeysReadable ? 'predecider.nativeKeyMissing' : 'predecider.nativeKeyUnknown'
            : 'predecider.nativeHelp')
        : undefined,
      disabled: !profile.is_enabled || profile.profile_key === 'youtube.analysis' ||
        (profile.protocol === 'typesafe_systemone'
          ? !isNativePredeciderProfile(profile, profile.model) || !predeciderNativeKeyReady
          : !selectableModel && profile.id !== predeciderSavedProfileId),
    }
  }).filter((option) => !option.disabled || option.value === predeciderSavedProfileId ||
    runtimeProfiles.some((profile) => profile.id === option.value &&
      isNativePredeciderProfile(profile, profile.model)))
  const predeciderNativeOptions = predeciderNativeModels.filter(
    (model) => !runtimeProfiles.some((profile) => isNativePredeciderProfile(profile, model.model))
  ).map((model) => ({
    value: `native:${model.model}`,
    label: `${model.label} · TypeSafe / Jev`,
    searchText: `${model.label} ${model.model}`,
    disabled: !predeciderNativeKeyReady,
    description: !predeciderNativeKeyReady
      ? t(apiKeysReadable ? 'predecider.nativeKeyMissing' : 'predecider.nativeKeyUnknown')
      : t('predecider.nativeHelp'),
  }))
  const predeciderCatalogOptions = modelOptions
    .filter((option) => !runtimeProfiles.some((profile) =>
      profile.is_enabled && profile.profile_key !== 'youtube.analysis' &&
      profile.model === option.value
    ))
    .map((option) => ({
      ...option,
      value: `catalog:${option.value}`,
    }))
  const predeciderOptions = [
    ...predeciderProfileOptions,
    ...predeciderCatalogOptions,
    ...predeciderNativeOptions,
  ]
  const predeciderChoiceValue = predeciderNativeModel
    ? `native:${predeciderNativeModel}`
    : predeciderCatalogModel
      ? `catalog:${predeciderCatalogModel}`
      : predeciderProfileId
  const predeciderCanEnable = predeciderOptions.some(
    (option) => option.value === predeciderChoiceValue && !option.disabled
  )
  const predeciderEditable = canManageModels === true && predeciderLoaded &&
    !predeciderComplexBindings && !predeciderSaving
  const predeciderDirty = predeciderEnabled !== predeciderSavedEnabled ||
    (predeciderEnabled && (predeciderNativeModel !== null || predeciderCatalogModel !== null ||
      predeciderProfileId !== predeciderSavedProfileId))

  const coreProfile = useMemo(() => {
    if (!isSystemRuntime && chatLimitsWorkload) {
      return (
        runtimeProfiles.find(
          (profile) => profile.id === chatLimitsEffective?.profile_id
        ) || null
      )
    }
    return runtimeProfiles.find((profile) => profile.profile_key === 'default.fast_chat') || null
  }, [isSystemRuntime, chatLimitsWorkload, chatLimitsEffective, runtimeProfiles])

  const workspaceChatSettings = chatConfigurationQuery.data?.chat_settings
  const workspaceChatProfile = runtimeProfiles.find((profile) => profile.id === workspaceChatSettings?.workspace_profile_id) || null
  const chatOptionsQuery = useChatThinkingOptions('', chatProfileDraft?.model ?? null, null, !isSystemRuntime)
  const chatPreviewSettings = chatOptionsQuery.data?.chat_settings
  const chatDraft = chatProfileDraft?.id === workspaceChatProfile?.id ? chatProfileDraft : workspaceChatProfile
  const chatCapability = capabilityByModel.get(chatDraft?.model || '') || chatDraft?.capability || null
  const fallbackProvider = runtimeModelOptionByValue.get(settings.fallback_model ?? '')?.provider
  const quotaPool = (provider: string | null | undefined) =>
    provider === 'qwen' || provider === 'tokenplan' ? 'tokenplan' : provider
  const fallbackSharesQuota = Boolean(fallbackProvider && [
    chatDraft?.provider,
    runtimeModelOptionByValue.get(settings.default_model ?? '')?.provider,
    ...workloadRows.flatMap(row => row.effective.status === 'resolved' ? [row.effective.provider] : []),
  ].some(provider => provider && quotaPool(provider) === quotaPool(fallbackProvider)))

  const saveChatConfiguration = async () => {
    if (!canManageModels || !chatDraft || !workspaceChatSettings || chatProfileSaving) return
    setChatProfileSaving(true)
    setError(null)
    try {
      const result = await updateAiRuntimeProfile(workspaceChatSettings.workspace_profile_id, {
        model: chatDraft.model, provider: chatDraft.provider, protocol: chatDraft.protocol,
        thinking_enabled: chatDraft.thinking_enabled, reasoning_enabled: chatDraft.reasoning_enabled,
        reasoning_effort: chatDraft.reasoning_effort, thinking_config: chatDraft.thinking_config,
      })
      setRuntimeProfiles((current) => current.map((profile) => profile.id === result.data.id ? result.data : profile))
      setChatProfileDraft(null)
      setChatEffortDraft(null)
      await chatConfigurationQuery.refetch()
      await chatOptionsQuery.refetch()
      await save()
    } catch (cause) {
      /* Core answers with a JSON body; the reader gets a sentence, never the body. The body stays in
         the console for support. */
      console.warn('chat profile save failed', cause)
      setError(integrationError(errors, cause, t('chatConfiguration.saveFailed')))
    } finally {
      setChatProfileSaving(false)
    }
  }

  const selectedProfileCapabilityGroup = useMemo(
    () => capabilityGroups.find((group) => group.provider === profileDraft?.provider) || null,
    [capabilityGroups, profileDraft?.provider]
  )
  const selectedProfileModelOptions = useMemo(
    () =>
      selectedProfileCapabilityGroup
        ? buildApprovedRuntimeModelOptions([selectedProfileCapabilityGroup], {
            capabilitiesUnknown: t('shared.capabilitiesUnknown'),
            priceUnknown: t('shared.priceUnknown'),
          })
        : [],
    [selectedProfileCapabilityGroup, t]
  )

  const runtimeProfileById = useMemo(
    () => new Map(runtimeProfiles.map((profile) => [profile.id, profile])),
    [runtimeProfiles]
  )

  const selectRuntimeProfile = (profileId: string) => {
    setSelectedProfileId(profileId)
    const next = runtimeProfiles.find((profile) => profile.id === profileId) || null
    setProfileDraft(next)
  }

  const save = async () => {
    setSaving(true)
    setError(null)
    setSuccess(null)
    setSaveWarnings([])
    try {
      const headers = await getAuthHeaders()
      const response = await fetch(`${getApiBaseUrl()}/api/user/ai-runtime`, {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          chat_tool_surface: settings.chat_tool_surface,
          main_model_response_max_bytes: settings.main_model_response_max_bytes,
          fallback_model: settings.fallback_model,
          auxiliary_fallback_model: settings.auxiliary_fallback_model,
          knowledge_generation_temperature: settings.knowledge_generation_temperature,
          knowledge_generation_max_tokens: settings.knowledge_generation_max_tokens,
          knowledge_generation_enabled: settings.knowledge_generation_enabled,
        }),
      })
      if (!response.ok) {
        const text = await response.text().catch(() => '')
        setError(describeSaveError(text, (key) => key.startsWith('core.') ? t(key) : errors(key), response.status))
        return
      }
      const payload = (await response.json()) as AIRuntimeSaveResponse & { data: AIRuntimeSettings }
      const warnings = payload.runtime_profile_warnings ?? []
      // The main payload does not carry the voice-input choice; keep the one on screen.
      setSettings({
        ...DEFAULTS,
        ...(payload.data || {}),
        voice_input_model: settings.voice_input_model,
      })
      setSaveWarnings(warnings)
      if (savedVoiceInputModel && savedVoiceInputModel.model !== settings.voice_input_model) {
        const saved = await updateVoiceInputModel(settings.voice_input_model)
        setSavedVoiceInputModel({ model: saved.voice_input_model })
        setSettings((prev) => ({ ...prev, voice_input_model: saved.voice_input_model }))
      }
      if (
        voiceInputCompare &&
        voiceInputCompare.value.join('|') !== voiceInputCompare.saved.join('|')
      ) {
        const stored = await updateVoiceInputCompareModels(voiceInputCompare.value)
        const list = stored.voice_input_compare_models ?? []
        setVoiceInputCompare({ saved: list, value: list })
      }
      if (voiceInputFallback) {
        // Written only when the person changed it, so an untouched default stays a default. A
        // fallback equal to the newly selected model is not sent: Core drops it on its own.
        const changed = voiceInputFallback.value !== voiceInputFallback.saved
        const usable = voiceInputFallback.value !== settings.voice_input_model
        const result =
          changed && usable
            ? await updateVoiceInputFallbackModel(voiceInputFallback.value)
            : await getVoiceInputSettings()
        if (result.voice_input_fallback_model !== undefined) {
          setVoiceInputFallback({
            saved: result.voice_input_fallback_model,
            value: result.voice_input_fallback_model,
            isDefault: result.voice_input_fallback_model_is_default === true,
          })
        }
      }
      if (!isSystemRuntime && profileDraft && profileDraft.id === coreProfile?.id) {
        const flags = profileDraft.runtime_flags
        const runtimeFlags = compressionPercent === null ? flags : {
          ...flags,
          context_budget: {
            ...flags.context_budget,
            enabled: true,
            compression_trigger_tokens: null,
            compression_trigger_ratio: compressionPercent === '' ? null : Number(compressionPercent) / 100,
          },
        }
        const updatedProfile = await updateAiRuntimeProfile(profileDraft.id, {
          provider: profileDraft.provider,
          model: profileDraft.model,
          protocol: profileDraft.protocol,
          max_tokens: profileDraft.max_tokens,
          temperature: profileDraft.temperature,
          response_format: profileDraft.response_format,
          reasoning_enabled: profileDraft.reasoning_enabled,
          reasoning_effort: profileDraft.reasoning_effort,
          thinking_enabled: profileDraft.thinking_enabled,
          thinking_config: profileDraft.thinking_config,
          tool_mode: profileDraft.tool_mode,
          runtime_flags: runtimeFlags,
        })
        setRuntimeProfiles((prev) =>
          prev.map((profile) =>
            profile.id === updatedProfile.data.id ? updatedProfile.data : profile
          )
        )
        setProfileDraft(updatedProfile.data)
        setCompressionPercent(null)

        const readback = await getAiRuntimeWorkloads()
        setWorkloadProjection(readback.data)
        setWorkloadsLoadAttempted(true)
      }
      if (!warnings.length)
        setSuccess(t('notices.saved'))
      setTimeout(() => setSuccess(null), 2500)
    } catch (err) {
      console.warn('ai runtime save failed', err)
      setError(integrationError(errors, err, t('notices.saveFailed')))
    } finally {
      setSaving(false)
    }
  }

  const savePreparedEmbeddingProfile = async () => {
    if (
      !canManageModels || embeddingProfileSaving ||
      !preparedEmbeddingChunkEffective || !selectedEmbeddingCapability
    ) return
    setEmbeddingProfileSaving(true)
    setError(null)
    setSuccess(null)
    try {
      await updateAiRuntimeProfile(preparedEmbeddingChunkEffective.profile_id, {
        provider: selectedEmbeddingCapability.provider,
        model: selectedEmbeddingCapability.model,
        protocol: 'openai_embeddings',
      })
      const [profiles, workloads] = await Promise.all([
        getAiRuntimeProfiles(),
        getAiRuntimeWorkloads(),
      ])
      setRuntimeProfiles(profiles.data || [])
      setRuntimeProfilesReadable(true)
      setRuntimeProfilesLoaded(true)
      setWorkloadProjection(workloads.data)
      setWorkloadsLoadAttempted(true)
      setEmbeddingModelDraft(null)
      setSuccess(t('embeddings.saved'))
    } catch (err) {
      setError(integrationError(errors, err, t('embeddings.saveFailed')))
    } finally {
      setEmbeddingProfileSaving(false)
    }
  }

  const saveJevOutageSetting=async()=>{
    if(!jevOutageEditable||!jevOutageChanged||jevOutageSaving||jevReplacementUnavailable)return
    setJevOutageSaving(true);setError(null);setSuccess(null)
    try{
      // Re-read before patching this namespace so other profile flags stay intact.
      const profiles=await getAiRuntimeProfiles()
      const anchor=profiles.data.find(profile=>profile.profile_key==='canonical_agent.tool_intent_normalizer')
      if (!anchor) { setError(t('supportModels.jev.unavailable')); return }
      const updated=await updateAiRuntimeProfile(anchor.id,{runtime_flags:{...asPlainRecord(anchor.runtime_flags),jev_outage:{fallback_model:jevFallbackModel}}})
      setRuntimeProfiles(previous=>previous.map(profile=>profile.id===updated.data.id?updated.data:profile))
      setJevFallbackDraft(undefined);setSuccess(t('supportModels.jev.saved'))
    }catch(error){setError(integrationError(errors, error, t('notices.saveFailed')))}
    finally{setJevOutageSaving(false)}
  }

  const saveProfile = async () => {
    if (!profileDraft) return
    setProfileSaving(true)
    setError(null)
    setSuccess(null)
    try {
      const response = await updateAiRuntimeProfile(
        profileDraft.id,
        {
              label: profileDraft.label,
              description: profileDraft.description,
              provider: profileDraft.provider,
              model: profileDraft.model,
              protocol: profileDraft.protocol,
              is_enabled: profileDraft.is_enabled,
              max_tokens: profileDraft.max_tokens,
              temperature: profileDraft.temperature,
              top_p: profileDraft.top_p,
              presence_penalty: profileDraft.presence_penalty,
              frequency_penalty: profileDraft.frequency_penalty,
              response_format: profileDraft.response_format,
              reasoning_enabled: profileDraft.reasoning_enabled,
              reasoning_effort: profileDraft.reasoning_effort,
              thinking_enabled: profileDraft.thinking_enabled,
              thinking_config: profileDraft.thinking_config,
              tool_mode: profileDraft.tool_mode,
              runtime_flags: profileDraft.runtime_flags,
            }
      )
      setRuntimeProfiles((prev) =>
        prev.map((profile) => (profile.id === response.data.id ? response.data : profile))
      )
      setProfileDraft(response.data)
      setSuccess(t('notices.profileSaved'))
      setTimeout(() => setSuccess(null), 2500)
    } catch (err) {
      setError(integrationError(errors, err, t('notices.saveFailed')))
    } finally {
      setProfileSaving(false)
    }
  }

  const savePredecider = async () => {
    if (!predeciderEditable || !predeciderWorkload || !predeciderDirty) return
    if (predeciderEnabled && !predeciderCanEnable) return
    setPredeciderSaving(true)
    setError(null)
    setSuccess(null)
    try {
      let selectedProfileId = predeciderProfileId
      if (predeciderEnabled && predeciderNativeModel) {
        // Selection is a model choice, never a fabricated profile ID. Only an explicit save
        // creates a dedicated native profile; an existing shared profile is never converted.
        const profiles = await getAiRuntimeProfiles()
        let nativeProfile = profiles.data.find(
          (profile) => isNativePredeciderProfile(profile, predeciderNativeModel)
        )
        if (!nativeProfile) {
          const created = await createAiRuntimeProfile({
            profile_key: `canonical_agent.tool_intent_normalizer.typesafe.${predeciderNativeModel}`,
            label: `Jev ${predeciderNativeModel}`,
            description: null,
            provider: 'typesafe', model: predeciderNativeModel, protocol: 'typesafe_systemone',
            is_enabled: true, is_system: false,
            max_tokens: null, temperature: null, top_p: null,
            presence_penalty: null, frequency_penalty: null,
            response_format: {}, reasoning_enabled: false, reasoning_effort: null,
            thinking_enabled: false, thinking_config: {}, tool_mode: 'none', runtime_flags: {},
          })
          nativeProfile = created.data
        }
        const selectedNativeProfile = nativeProfile
        selectedProfileId = selectedNativeProfile.id
        setRuntimeProfiles((previous) => [
          ...previous.filter((profile) => profile.id !== selectedNativeProfile.id), selectedNativeProfile,
        ])
      }
      if (predeciderEnabled && predeciderCatalogModel) {
        const option = runtimeModelOptionByValue.get(predeciderCatalogModel)
        if (!option?.provider || !option.protocol) throw new Error('Catalog model binding unavailable')
        const profiles = await getAiRuntimeProfiles()
        const profileKey = 'canonical_agent.tool_intent_normalizer.catalog'
        const label = t('predecider.catalogProfileLabel', {
          model: option.nativeModel || option.label,
        })
        const existing = profiles.data.find((profile) => profile.profile_key === profileKey)
        const profile = existing
          ? (await updateAiRuntimeProfile(existing.id, {
              label,
              provider: option.provider,
              model: option.value,
              protocol: option.protocol,
              is_enabled: true,
              max_tokens: null,
              temperature: null,
              top_p: null,
              presence_penalty: null,
              frequency_penalty: null,
              response_format: {},
              reasoning_enabled: false,
              reasoning_effort: null,
              thinking_enabled: false,
              thinking_config: {},
              tool_mode: 'none',
              runtime_flags: {},
            })).data
          : (await createAiRuntimeProfile({
              profile_key: profileKey,
              label,
              description: null,
              provider: option.provider,
              model: option.value,
              protocol: option.protocol,
              is_enabled: true,
              is_system: false,
              max_tokens: null,
              temperature: null,
              top_p: null,
              presence_penalty: null,
              frequency_penalty: null,
              response_format: {},
              reasoning_enabled: false,
              reasoning_effort: null,
              thinking_enabled: false,
              thinking_config: {},
              tool_mode: 'none',
              runtime_flags: {},
            })).data
        selectedProfileId = profile.id
        setRuntimeProfiles((previous) => [
          ...previous.filter((candidate) => candidate.id !== profile.id),
          profile,
        ])
      }
      if (predeciderEnabled && !selectedProfileId) return
      if (predeciderBinding) {
        await updateAiRuntimeBinding(predeciderBinding.id, {
          ...(predeciderEnabled ? { profile_id: selectedProfileId! } : {}),
          is_active: predeciderEnabled,
        })
      } else if (predeciderEnabled && selectedProfileId) {
        await createAiRuntimeBinding({
          runtime_key: 'canonical_agent.tool_intent_normalizer',
          scope_type: 'global',
          scope_id: null,
          profile_id: selectedProfileId,
          priority: 100,
          condition: {},
          is_active: true,
        })
      }
      const [bindings, workloads] = await Promise.all([
        getAiRuntimeBindings(), getAiRuntimeWorkloads(),
      ])
      setRuntimeBindings(bindings.data)
      setWorkloadProjection(workloads.data)
      setPredeciderEnabledDraft(null)
      setPredeciderChoiceDraft(null)
      setSuccess(t('predecider.saved'))
    } catch {
      setRuntimeBindingsReadable(false)
      setError(t('predecider.saveFailed'))
    } finally {
      setPredeciderSaving(false)
    }
  }

  const saveBinding = async () => {
    if (!bindingDraft.profile_id) {
      setError(t('notices.chooseProfile'))
      return
    }
    setBindingSaving(true)
    setError(null)
    setSuccess(null)
    try {
      const response = await createAiRuntimeBinding({
        runtime_key: bindingDraft.runtime_key,
        scope_type: bindingDraft.scope_type,
        scope_id: bindingDraft.scope_type === 'global' ? null : bindingDraft.scope_id || null,
        profile_id: bindingDraft.profile_id,
        priority: bindingDraft.priority,
        condition: parseJsonObject(bindingDraft.condition),
        is_active: true,
      })
      const profile = runtimeProfileById.get(response.data.profile_id) || null
      setRuntimeBindings((prev) => [{ ...response.data, profile }, ...prev])
      setSuccess(t('notices.bindingCreated'))
      setTimeout(() => setSuccess(null), 2500)
    } catch (err) {
      setError(err instanceof Error && err.message === 'YouTube analysis must use its dedicated runtime profile.'
        ? errors('youtube') : integrationError(errors, err))
    } finally {
      setBindingSaving(false)
    }
  }

  const runResolvePreview = async () => {
    setResolving(true)
    setError(null)
    try {
      const response = await resolveAiRuntimeProfilePreview({
        runtime_key: resolveInput.runtime_key,
        agent_id: resolveInput.agent_id || undefined,
        hat_id: resolveInput.hat_id || undefined,
        source_type: resolveInput.source_type || undefined,
        recipe_key: resolveInput.recipe_key || undefined,
        state: parseJsonObject(resolveInput.state),
      })
      setResolveResult(response.data)
    } catch (err) {
      setError(err instanceof Error && err.message === 'YouTube analysis must use its dedicated runtime profile.'
        ? errors('youtube') : integrationError(errors, err))
    } finally {
      setResolving(false)
    }
  }

  if (loading) {
    return (
      <div className={styles.stackWide}>
        {isSystemRuntime ? null : <p className={styles.help}>{t('page.description')}</p>}
        <LoadingRows />
      </div>
    )
  }

  if (!hasPrimaryData && !isSystemRuntime) {
    return (
      <div className={styles.stackWide}>
        <p className={styles.help}>{t('page.description')}</p>
        <EmptyState
          state="failure"
          errorCode="AI_RUNTIME_LOAD_FAILED"
          title={t('notices.loadFailedTitle')}
          description={primaryLoadError ?? t('notices.loadFailedDefault')}
          action={
            <Button
              variant="neutral"
              size="sm"
              onClick={() => setLoadAttempt((attempt) => attempt + 1)}
            >
              {t('notices.retry')}
            </Button>
          }
        />
      </div>
    )
  }

  if (!hasPrimaryData) {
    return (
      <Alert tone="danger" icon="status.warning">
        <div className={styles.between}>
          <p>{primaryLoadError ?? t('notices.loadFailedDefault')}</p>
          <Button
            variant="neutral"
            size="sm"
            onClick={() => setLoadAttempt((attempt) => attempt + 1)}
          >
            Retry
          </Button>
        </div>
      </Alert>
    )
  }

  const prompt = knowledgeOverview?.generation_prompt
  const coreDraft = profileDraft?.id === coreProfile?.id ? profileDraft : coreProfile
  const coreCapability =
    coreDraft?.capability || capabilityByModel.get(coreDraft?.model || '') || null
  const coreContextBudget = coreProfile?.context_budget_resolution
  const savedCompressionRatio = coreContextBudget?.compression_trigger_ratio
  const providerCredentialMissing =
    settings.runtime_readiness?.status === 'provider_credential_missing' &&
    settings.runtime_readiness.code === 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING'
  const providerCredentialAlert = providerCredentialMissing ? (
    <Alert tone="danger" icon="status.danger">
      <div className={styles.between}>
        <p>{t('notices.providerCredentialMissing')}</p>
        <Button asChild size="sm" variant="neutral">
          <Link href="/settings/integrations#ai-providers">
            {t('notices.openProviderCredentials')}
          </Link>
        </Button>
      </div>
    </Alert>
  ) : null
  const staleHistoricalModel =
    settings.runtime_readiness?.unavailable_model?.reason === 'stale_historical_model_id'
      ? settings.runtime_readiness.unavailable_model
      : null
  const staleHistoricalModelAlert = staleHistoricalModel ? (
    <Alert tone="warning" icon="status.warning">
      <p>
        {t('notices.staleHistoricalModelReference')} <code>{staleHistoricalModel.model}</code>.
      </p>
      <p>{t('notices.staleHistoricalModelGuidance')}</p>
    </Alert>
  ) : null
  const messages = (
    <>
      {providerCredentialAlert}
      {staleHistoricalModelAlert}
      {optionalLoadWarning ? (
        <Alert tone="warning" icon="status.warning" role="status" description={optionalLoadWarning} />
      ) : null}
      {error ? <Alert tone="danger" icon="status.danger" description={error} /> : null}
      {saveWarnings.length ? (
        <Alert
          tone="danger"
          icon="status.danger"
          description={formatAIRuntimeSaveWarnings(saveWarnings, errors)}
        />
      ) : null}
      {success ? <Alert tone="success" icon="status.success" description={success} /> : null}
    </>
  )

  // One workspace chat configuration. The canonical profile remains the sole write path.
  const chatThinkingEnabled = chatProfileDraft
    ? Boolean(chatCapability?.supportsThinking ? chatDraft?.thinking_enabled : chatDraft?.reasoning_enabled)
    : workspaceChatSettings?.effective_selection.thinking === 'on'
  const chatEffortOptions = chatPreviewSettings?.controls.effort.options ?? []
  const chatThinkingSupported = chatPreviewSettings?.controls.thinking.enabled ?? false
  const chatModelLabel = runtimeModelOptionByValue.get(chatDraft?.model || '')?.label || t('chatConfiguration.modelUnknown')
  // Core says which values exist; the sentence is the interface's, in the reader's language.
  const chatThinkingReason = t(chatPreviewSettings?.controls.thinking.values.includes('on')
    ? 'chatConfiguration.alwaysOn' : 'chatConfiguration.thinkingUnsupported', { model: chatModelLabel })
  const chatConfigurationEditable = Boolean(canManageModels && runtimeProfilesReadable && workspaceChatSettings && chatDraft && !saving && !chatProfileSaving && chatPreviewSettings && !chatOptionsQuery.isFetching)
  const chatEffortValue = chatEffortDraft?.profileId === chatDraft?.id && chatEffortDraft?.model === chatDraft?.model
    ? chatEffortDraft?.value ?? '__provider_default__'
    : workspaceChatSettings?.effective_selection.effort ?? '__provider_default__'
  const savedChatAlias = findRuntimeModelAlias(capabilityGroups, workspaceChatProfile?.model)
  const catalogNotices = capabilityGroups.flatMap((group) => (group.catalog_credentials ?? []).flatMap((credential) => {
    const provider = group.catalog_models?.find((model) => model.provider_label)?.provider_label || group.label
    const date = credential.listed_at && Number.isFinite(Date.parse(credential.listed_at))
      ? formatDisplayStamp(modelLocale, credential.listed_at, undefined, { style: STAMP.short, plain: true })
      : t('modelCatalog.dateUnknown')
    if (credential.status === 'unavailable') return [{ key: credential.credential_id,
      text: t('modelCatalog.unavailable', { provider, date }) }]
    if (credential.status === 'not_loaded') return [{ key: credential.credential_id,
      text: t('modelCatalog.notLoaded', { provider }) }]
    if (credential.model_count === 0) return [{ key: credential.credential_id,
      text: t('modelCatalog.empty', { provider }) }]
    return []
  }))

  if (!isSystemRuntime) {
    return (
      <div className={styles.sections}>
        <div className={styles.stackTight}>
          <p className={styles.help}>{t('owners.description')}</p>
          <div className={cn(styles.help, styles.inline)}>
            <Link className={styles.link} href="/settings/semantic-memory">
              {t('owners.semanticMemory')}
            </Link>
            <Link className={styles.link} href="/operations/knowledge">
              {t('owners.knowledgeOperations')}
            </Link>
          </div>
        </div>

        {messages}

        <section className={styles.section}>
          <SectionHead title={t('chatConfiguration.title')} description={t('chatConfiguration.description')} />
          {catalogNotices.map((notice) => (
            <p key={notice.key} className={styles.help}>
              {notice.text}
            </p>
          ))}
          <div className={styles.rows}>
            <ChatToolSurfaceSetting
              value={settings.chat_tool_surface}
              disabled={!canManageModels || saving}
              onChange={(chat_tool_surface) => setSettings((current) => ({ ...current, chat_tool_surface }))}
            />
            <SettingRow
              label={t('chatConfiguration.model')}
              help={
                savedChatAlias ? errors('alias') : t('chatConfiguration.modelHelp')
              }
            >
              <Combobox size="sm"
                data-testid="ai-runtime-primary-model"
                label={t('chatConfiguration.model')}
                searchLabel={t('shared.modelSearchPlaceholder')}
                options={withRetainedRuntimeModelOption(chatModelOptions, chatDraft?.model, savedChatAlias ? errors('alias') : t('shared.savedModelUnavailable'), workspaceChatSettings?.resolved?.model_label || t('modelCatalog.savedModel'))}
                value={chatDraft?.model || null}
                disabled={!chatConfigurationEditable}
                onValueChange={(model) => {
                  const capability = capabilityByModel.get(model || '')
                  const option = chatModelOptions.find((entry) => entry.value === model)
                  if (!model || !option?.provider || !option.protocol) return
                  if (workspaceChatProfile) setChatEffortDraft({ profileId: workspaceChatProfile.id, model, value: null })
                  setChatProfileDraft((previous) => {
                    const base = previous?.id === workspaceChatProfile?.id ? previous : workspaceChatProfile
                    if (!base) return previous
                    const next = {
                      ...base, model, provider: option.provider!, protocol: option.protocol!,
                      capability: capability || null, thinking_enabled: false, reasoning_enabled: false,
                      reasoning_effort: null, thinking_config: {},
                    }
                    return { ...next,
                      thinking_enabled: chatThinkingEnabled && Boolean(capability?.supportsThinking),
                      reasoning_enabled: chatThinkingEnabled && Boolean(capability?.supportsReasoning),
                    }
                  })
                }}
                placeholder={t('core.defaultModel.placeholder')}
                searchPlaceholder={t('shared.modelSearchPlaceholder')}
                emptyMessage={modelCatalogEmptyMessage}
              />
            </SettingRow>
            <SettingRow
              label={t('chatConfiguration.thinking')}
              help={
                chatThinkingSupported
                ? t('chatConfiguration.thinkingHelp')
                : chatOptionsQuery.isError && !chatPreviewSettings
                  ? t('chatConfiguration.previewFailed')
                  : chatThinkingReason
              }
              data-testid="chat-thinking"
            >
              <Select
                value={chatThinkingEnabled ? 'on' : 'off'}
                disabled={!chatConfigurationEditable || !chatThinkingSupported}
                onValueChange={(value) => setChatProfileDraft((previous) => {
                  const base = previous?.id === workspaceChatProfile?.id ? previous : workspaceChatProfile
                  return base ? { ...base,
                    thinking_enabled: value === 'on' && Boolean(chatCapability?.supportsThinking),
                    reasoning_enabled: value === 'on' && Boolean(chatCapability?.supportsReasoning),
                  } : previous
                })}
              >
                <SelectTrigger fill size="sm" aria-label={t('chatConfiguration.thinking')}><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="off" disabled={!chatPreviewSettings?.controls.thinking.values.includes('off')}>
                    {t('chatConfiguration.off')}
                  </SelectItem>
                  <SelectItem value="on" disabled={!chatPreviewSettings?.controls.thinking.values.includes('on')}>{t('chatConfiguration.on')}</SelectItem>
                </SelectContent>
              </Select>
            </SettingRow>
            <SettingRow
              label={t('chatConfiguration.effort')}
              info={
                <ThinkingLevelInfo label={t('chatConfiguration.effort')}
                storedValue={workspaceChatProfile?.reasoning_effort}
                warnings={withTranslatedWarnings(workspaceChatProfile?.warnings)}
                detail={!chatThinkingSupported || chatEffortOptions.length === 0
                  ? chatOptionsQuery.isError && !chatPreviewSettings
                    ? t('chatConfiguration.previewFailed')
                    : !chatThinkingSupported ? chatThinkingReason : t('chatConfiguration.noEffortLevels', { model: chatModelLabel })
                  : !chatThinkingEnabled ? t('chatConfiguration.effortThinkingOff') : undefined} />
              }
              data-testid="chat-effort"
            >
              <Select
                value={chatEffortValue}
                disabled={!chatConfigurationEditable || !chatThinkingEnabled || chatEffortOptions.length === 0}
                onValueChange={(value) => {
                  if (!chatDraft) return
                  const selected = value === '__provider_default__' ? null : value
                  const option = selected === null ? null : chatEffortOptions.find((entry) => entry.value === selected)
                  if (selected !== null && !option?.profile_patch) {
                    setError(t('chatConfiguration.mappingUnavailable'))
                    return
                  }
                  setChatEffortDraft({ profileId: chatDraft.id, model: chatDraft.model, value: selected })
                  setChatProfileDraft((previous) => {
                    const base = previous?.id === workspaceChatProfile?.id ? previous : workspaceChatProfile
                    if (!base) return previous
                    if (option) return { ...base, ...option.profile_patch }
                    const config = { ...base.thinking_config }
                    delete config.thinking_budget
                    return { ...base, reasoning_effort: null, thinking_config: config }
                  })
                }}
              >
                <SelectTrigger fill size="sm" aria-label={t('chatConfiguration.effort')}><SelectValue /></SelectTrigger>
                <SelectContent>
                  <SelectItem value="__provider_default__">{t('chatConfiguration.providerDefault')}</SelectItem>
                  {chatEffortOptions.map((entry) => (
                    <SelectItem key={entry.value} value={entry.value} disabled={!entry.profile_patch}>{entry.label}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </SettingRow>
            <p className={styles.help} role="status" data-testid="chat-sent-configuration">
                        {chatProfileDraft ? `${t('chatConfiguration.unsaved')} ` : ''}
              {workspaceChatSettings?.resolved
                ? t('chatConfiguration.sent', chatSettingsLineValues(workspaceChatSettings.resolved, t('chatConfiguration.on'), t('chatConfiguration.off'), t('chatConfiguration.providerDefault')))
                : t('chatConfiguration.sentUnavailable')}
            </p>
            <SettingRow
              label={t('core.fallback.title')}
              help={
                <>
                  <p>{t('core.fallback.description')}</p>
                  {fallbackSharesQuota && <p>{t('core.fallback.sharedQuotaHint')}</p>}
                </>
              }
              data-testid="chat-fallback-model"
              actions={
                <>
                  <Button
                    variant="neutral"
                    size="sm"
                    onClick={() => setSettings((prev) => ({ ...prev, fallback_model: null }))}
                  >
                    {t('core.fallback.clear')}
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    leadingIcon="action.save"
                    loading={saving || chatProfileSaving}
                    disabled={!chatConfigurationEditable}
                    onClick={() => void saveChatConfiguration()}
                  >
                    {t('shared.save')}
                  </Button>
                </>
              }
            >
              <Combobox size="sm"
                label={t('core.fallback.title')}
                searchLabel={t('shared.modelSearchPlaceholder')}
                options={withRetainedRuntimeModelOption(
                  chatModelOptions,
                  settings.fallback_model,
                  t('shared.savedModelUnavailable')
                )}
                value={settings.fallback_model}
                onValueChange={(model) =>
                  setSettings((prev) => ({
                    ...prev,
                    // Falling back to the model that just failed is not a fallback.
                    fallback_model: model === chatDraft?.model ? null : model,
                  }))
                }
                placeholder={t('core.fallback.placeholder')}
                searchPlaceholder={t('shared.modelSearchPlaceholder')}
                emptyMessage={modelCatalogEmptyMessage}
              />
            </SettingRow>
          </div>
        </section>

        <section className={styles.section}>
          <SectionHead title={t('core.title')} description={t('core.summary')}
            details={
              <InfoPopover trigger="text" label={t('shared.details')}>{t('core.description')}</InfoPopover>
            } />
          <div className={styles.rows}>
            <SettingRow
              label={t('core.temperature.label')}
              htmlFor="core-temperature"
              help={
                t('core.temperature.description')
              }
            >
              <Input size="sm"
                id="core-temperature"
                type="number"
                min="0"
                max="2"
                step="0.1"
                placeholder={t('core.temperature.placeholder')}
                value={coreDraft?.temperature ?? ''}
                disabled={
                  Boolean(coreDraft?.thinking_enabled) &&
                  Boolean(coreCapability?.disabledParamsWhenThinking?.includes('temperature'))
                }
                onChange={(event) =>
                  setProfileDraft((prev) =>
                    prev
                      ? {
                          ...prev,
                          temperature:
                            event.target.value === '' ? null : Number(event.target.value),
                        }
                      : prev
                  )
                }
              />
            </SettingRow>
            <SettingRow
              label={t('core.maxTokens.label')}
              htmlFor="core-max-tokens"
              help={
                <>
                  {t('core.maxTokens.description')}{' '}
                  {t('core.maxTokens.emptyMeansNoLimit', {
                    max:
                      typeof coreCapability?.maxOutputTokens === 'number'
                        ? formatTokenCount(coreCapability.maxOutputTokens)
                        : '?',
                  })}
                </>
              }
            >
              <Input size="sm"
                id="core-max-tokens"
                type="number"
                min="1"
                value={coreDraft?.max_tokens ?? ''}
                placeholder={t('core.maxTokens.placeholder')}
                onChange={(event) =>
                  setProfileDraft((prev) =>
                    prev
                      ? {
                          ...prev,
                          max_tokens:
                            event.target.value === '' ? null : Number(event.target.value),
                        }
                      : prev
                  )
                }
              />
            </SettingRow>
            <SettingRow
              label={t('core.toolUsage.label')}
              help={
                t('core.toolUsage.current', { value: lToolModeLabel(t, coreDraft?.tool_mode) })
              }
            >
              <Select
                value={coreDraft?.tool_mode || 'auto'}
                onValueChange={(value: RuntimeProfile['tool_mode']) =>
                  setProfileDraft((prev) => {
                    if (!prev) return prev
                    const capability =
                      prev.capability || capabilityByModel.get(prev.model) || null
                    const thinkingBlocked = isThinkingBlockedByToolTranscript(capability, value)
                    return {
                      ...prev,
                      tool_mode: value,
                      thinking_enabled: thinkingBlocked ? false : prev.thinking_enabled,
                      reasoning_enabled: thinkingBlocked ? false : prev.reasoning_enabled,
                    }
                  })
                }
              >
                <SelectTrigger fill size="sm" aria-label={t('core.toolUsage.label')}>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="auto">{t('core.toolUsage.options.auto')}</SelectItem>
                  <SelectItem value="none">{t('core.toolUsage.options.none')}</SelectItem>
                  <SelectItem value="provider_default">
                    {t('core.toolUsage.options.providerDefault')}
                  </SelectItem>
                  <SelectItem value="required">
                    {t('core.toolUsage.options.required')}
                  </SelectItem>
                </SelectContent>
              </Select>
            </SettingRow>
          </div>
          <Accordion type="single" collapsible variant="plain">
            <AccordionItem value="context-budget">
              <AccordionTrigger>{t('core.contextBudget.title')}</AccordionTrigger>
              <AccordionContent>
                <div className={styles.rows}>
                  <SettingRow
                    label={t('core.contextBudget.compressPercent.label')}
                    htmlFor="core-compress-percent"
                    help={t('core.contextBudget.compressPercent.description')}
                  >
                    <Input size="sm"
                      id="core-compress-percent"
                      type="number"
                      min="10"
                      max="95"
                      step="1"
                      disabled={!canManageModels || !coreDraft || saving}
                      placeholder={coreContextBudget && String(coreContextBudget.default_compression_trigger_ratio * 100)}
                      value={compressionPercent ?? (savedCompressionRatio == null
                        ? '' : Number((savedCompressionRatio * 100).toFixed(8)))}
                      onChange={event => setCompressionPercent(event.currentTarget.value)}
                      onBlur={event => {
                        const value = event.currentTarget.value
                        if (compressionPercent !== null && value !== '') {
                          setCompressionPercent(String(Math.min(95, Math.max(10, Number(value)))))
                        }
                      }}
                    />
                  </SettingRow>
                  {coreContextBudget && (
                    <p className={styles.help}>
                      {coreProfile?.runtime_flags.context_budget?.enabled === false
                        ? t('core.contextBudget.disabled')
                        : coreContextBudget.context_window_tokens === null
                          ? t('core.contextBudget.unknownWindow')
                          : t(coreContextBudget.effective_prompt_trigger_tokens < coreContextBudget.compression_trigger_tokens
                            ? 'core.contextBudget.inputLimited' : 'core.contextBudget.summary', {
                              model: coreProfile?.capability?.label ?? coreProfile?.label ?? '',
                              window: coreContextBudget.context_window_tokens,
                              compress: coreContextBudget.compression_trigger_tokens,
                              prompt: coreContextBudget.effective_prompt_trigger_tokens,
                              reserve: coreContextBudget.output_reserve_tokens,
                            })}
                    </p>
                  )}
                </div>
              </AccordionContent>
            </AccordionItem>
          </Accordion>
        </section>

        {tokenPlanMediaModels.length ? (
          <section className={styles.section}>
            <SectionHead title={t('tokenPlan.mediaTitle')} description={t('tokenPlan.mediaDescription')} />
            <div className={styles.rows}>
              {tokenPlanMediaModels.map((model) => (
                <SettingRow key={`${model.id}:${model.modality}`} compact label={model.label}>
                  <InfoPopover trigger="text" label={t('tokenPlan.mediaApiOnly')}>
                      {model.limitation === 'Dedicated media API; this runtime has no transport for this model.'
                        ? t('tokenPlan.mediaTransportUnavailable')
                        : model.limitation || t('tokenPlan.limitationUnavailable')}
                    </InfoPopover>
                </SettingRow>
              ))}
            </div>
          </section>
        ) : null}

        <section className={styles.section}>
          <SectionHead title={t('predecider.title')} description={t('predecider.description')} />
          {canManageModels === null || !workloadsLoadAttempted || !runtimeProfilesLoaded ? (
            <div className={styles.stack}>
              <Skeleton size="md" />
              <Skeleton size="md" />
            </div>
          ) : !canManageModels ? (
            <p className={styles.help}>{t('predecider.adminRequired')}</p>
          ) : !predeciderLoaded ? (
            <div className={styles.between}>
              <p className={styles.help} role="status">
                {t('predecider.unavailable')}
              </p>
              <Button variant="neutral" size="sm" onClick={() => setLoadAttempt((attempt) => attempt + 1)}>
                {t('notices.retry')}
              </Button>
            </div>
          ) : (
            <div className={styles.rows}>
              <SettingRow
                label={t('predecider.enabled')}
                help={
                  predeciderComplexBindings
                    ? t('predecider.scoped')
                    : predeciderSavedEnabled
                      ? t('predecider.on')
                      : t('predecider.off')
                }
                compact
              >
                <Switch
                  flush
                  aria-label={t('predecider.enabled')}
                  checked={predeciderEnabled}
                  disabled={!predeciderEditable}
                  onCheckedChange={setPredeciderEnabledDraft}
                />
              </SettingRow>
              <SettingRow
                label={t('predecider.profile')}
                help={
                  <>
                    <p>{t('predecider.profileHelp')}</p>
                    {predeciderNativeModels.length > 0 ? (
                      <p>
                        {t('predecider.nativeHelp')}{' '}
                        {!predeciderNativeKeyReady ? (
                          <>
                            {t(apiKeysReadable ? 'predecider.nativeKeyMissing' : 'predecider.nativeKeyUnknown')}{' '}
                            <Link className={styles.link} href="/settings/integrations#ai-providers">
                              {t('notices.openProviderCredentials')}
                            </Link>
                          </>
                        ) : null}
                      </p>
                    ) : null}
                  </>
                }
                actions={
                  <>
                    <Button
                      variant="secondary"
                      size="sm"
                      leadingIcon="action.save"
                      loading={predeciderSaving}
                      disabled={!predeciderEditable || !predeciderDirty ||
                        (predeciderEnabled && !predeciderCanEnable)}
                      onClick={() => void savePredecider()}
                    >
                      {t('predecider.save')}
                    </Button>
                  </>
                }
              >
                <Combobox size="sm"
                  label={t('predecider.profile')}
                  searchLabel={t('shared.modelSearchPlaceholder')}
                  options={predeciderOptions}
                  value={predeciderChoiceValue}
                  disabled={!predeciderEditable || !predeciderEnabled}
                  onValueChange={(value) => {
                    const nativeModel = predeciderNativeModels.find(
                      (model) => `native:${model.model}` === value
                    )
                    if (nativeModel) setPredeciderChoiceDraft({ kind: 'native', model: nativeModel.model })
                    else if (value?.startsWith('catalog:')) {
                      const model = value.slice('catalog:'.length)
                      if (runtimeModelOptionByValue.has(model)) {
                        setPredeciderChoiceDraft({ kind: 'catalog', model })
                      }
                    }
                    else if (value && predeciderProfileOptions.some((option) => option.value === value)) {
                      setPredeciderChoiceDraft({ kind: 'profile', profileId: value })
                    }
                  }}
                  placeholder={t('predecider.chooseProfile')}
                  searchPlaceholder={t('shared.modelSearchPlaceholder')}
                  emptyMessage={modelCatalogEmptyMessage}
                />
              </SettingRow>
            </div>
          )}
        </section>

        <section className={styles.section}>
          <Accordion type="single" collapsible variant="plain">
            <AccordionItem value="workload-summary">
              <AccordionTrigger>{t('workloadSummary.title')}</AccordionTrigger>
              <AccordionContent>
                <div className={styles.stack}>
                  <p className={styles.help}>{t('page.description')}</p>
                  <p className={styles.help}>{t('workloadSummary.intro')}</p>
                </div>
              </AccordionContent>
            </AccordionItem>
          </Accordion>
          {workloadRows.length ? (
            <p className={styles.help}>
              {t('workloadSummary.countLine', { total: workloadRows.length })}
            </p>
          ) : workloadsLoadAttempted ? (
            <p className={styles.help}>
              {t('workloadSummary.reloadNotice')}{' '}
              <Button
                variant="ghost"
                appearance="link"
                tone="accent"
                flush
                onClick={() => setLoadAttempt((attempt) => attempt + 1)}
              >
                {t('reload')}
              </Button>{' '}
              {t('workloadSummary.reloadSuffix')}
            </p>
          ) : null}
        </section>

        <section className={styles.section}>
          <SectionHead title={t('responseDataLimit.title')} description={t('responseDataLimit.description')} />
          <div className={styles.rows}>
            <SettingRow
              label={t('responseDataLimit.label')}
              htmlFor="main_model_response_max_bytes"
              help={
                t('responseDataLimit.help')
              }
            >
              <Input size="sm" id="main_model_response_max_bytes" type="number" min="1" max="256" step="1"
              value={settings.main_model_response_max_bytes / (1024 * 1024)}
              onChange={(event) => setSettings((prev) => ({ ...prev,
                main_model_response_max_bytes: Number(event.target.value || 32) * 1024 * 1024,
              }))} />
            </SettingRow>
          </div>
        </section>

        <section className={styles.section}>
          <SectionHead title={t('supportModels.title')} description={t('supportModels.description')} />
          <div className={styles.rows}>
            <SettingRow label={t('processModels.title')} help={t('processModels.description')}>
              <Button asChild size="sm" variant="secondary">
                <Link href="/automations">{t('processModels.open')}</Link>
              </Button>
            </SettingRow>
            <SettingRow
              label={t('core.auxiliaryFallback.title')}
              help={
                t('core.auxiliaryFallback.description')
              }
              actions={
                <>
                  <Button
                    variant="neutral"
                    size="sm"
                    disabled={Boolean(settings.fallback_model)}
                    onClick={() => setSettings((prev) => ({ ...prev, auxiliary_fallback_model: null }))}
                  >
                    {t('core.auxiliaryFallback.clear')}
                  </Button>
                </>
              }
            >
              <Combobox size="sm"
                label={t('core.auxiliaryFallback.title')}
                searchLabel={t('shared.modelSearchPlaceholder')}
                options={withRetainedRuntimeModelOption(
                  modelOptions,
                  settings.auxiliary_fallback_model,
                  t('shared.savedModelUnavailable')
                )}
                value={settings.auxiliary_fallback_model}
                disabled={Boolean(settings.fallback_model)}
                onValueChange={(model) =>
                  setSettings((prev) => ({
                    ...prev,
                    // Falling back to the model this work already runs on is not a fallback.
                    auxiliary_fallback_model:
                      model === prev.default_model ? null : model,
                  }))
                }
                placeholder={t('core.auxiliaryFallback.placeholder')}
                searchPlaceholder={t('shared.modelSearchPlaceholder')}
                emptyMessage={modelCatalogEmptyMessage}
              />
            </SettingRow>
            <SettingRow
              label={t('supportModels.jev.title')}
              help={
                <>
                  <p>{t('supportModels.jev.description')}</p>
                  <p>
                    {!jevOutageEditable || jevReplacementUnavailable
                      ? t('supportModels.jev.unavailable')
                      : jevFallbackModel
                        ? t('supportModels.jev.configured')
                        : t('supportModels.jev.default')}
                  </p>
                </>
              }
              actions={
                <>
                  <Button variant="neutral" size="sm" onClick={()=>setJevFallbackDraft(null)} disabled={!jevOutageEditable||jevOutageSaving}>
                    {t('supportModels.jev.clear')}
                  </Button>
                  <Button variant="secondary" size="sm" onClick={()=>void saveJevOutageSetting()} loading={jevOutageSaving}
                    disabled={!jevOutageEditable||!jevOutageChanged||jevReplacementUnavailable}>
                    {t('supportModels.jev.save')}
                  </Button>
                </>
              }
            >
              <Combobox size="sm" label={t('supportModels.jev.title')}
              searchLabel={t('shared.modelSearchPlaceholder')}
              options={withRetainedRuntimeModelOption(jevReplacementOptions,jevFallbackModel,t('shared.savedModelUnavailable'))}
              value={jevFallbackModel} onValueChange={model=>setJevFallbackDraft(model)}
              placeholder={t('supportModels.jev.default')} searchPlaceholder={t('shared.modelSearchPlaceholder')}
              emptyMessage={modelCatalogEmptyMessage} disabled={!jevOutageEditable||jevOutageSaving} />
            </SettingRow>
          </div>
        </section>

        <section className={styles.section}>
          <SectionHead title={t('core.voiceInput.title')} />
          <div className={styles.rows}>
            <SettingRow
              label={t('core.voiceInput.title')}
              help={
                <>
                  {t('core.voiceInput.description')}
                <br />
                <span data-testid="voice-input-model-state">
                  {!settings.voice_input_model
                    ? t('core.voiceInput.notConfigured')
                    : !selectedVoiceInputModel
                      ? t('core.voiceInput.unknownModel', { model: settings.voice_input_model })
                      : [
                          selectedVoiceInputModel.verification === 'streaming_only'
                            ? t('core.voiceInput.selectedStreamingOnly')
                            : selectedVoiceInputModel.verification === 'verified'
                              ? t('core.voiceInput.selectedVerified')
                              : selectedVoiceInputModel.verification === 'unverified'
                                ? t('core.voiceInput.selectedUnverified')
                                : t('core.voiceInput.selectedCatalogue'),
                          apiKeysReadable && !voiceInputKeyConnected
                            ? t('core.voiceInput.keyMissing', {
                                provider: selectedVoiceInputModel.provider,
                              })
                            : null,
                        ]
                          .filter(Boolean)
                          .join(' ')}
                </span>
                {describeVoiceProviderState(settings.voice_input_model) ? (
                  <>
                    <br />
                    <span data-testid="voice-input-model-provider-state">
                      {describeVoiceProviderState(settings.voice_input_model)}
                    </span>
                  </>
                ) : null}
                </>
              }
              data-testid="voice-input-model-field"
              actions={
                <>
                  <Button
                    variant="neutral"
                    size="sm"
                    onClick={() => setSettings((prev) => ({ ...prev, voice_input_model: null }))}
                  >
                    {t('core.voiceInput.clear')}
                  </Button>
                </>
              }
            >
              <VoiceInputPrimaryModelSelector
                value={settings.voice_input_model}
                options={voiceInputModelOptions}
                disabled={!savedVoiceInputModel}
                onValueChange={(model) => setSettings((prev) => ({ ...prev, voice_input_model: model }))}
              />
            </SettingRow>
            <SettingRow
              label={t('core.voiceInput.fallbackTitle')}
              help={
                <>
                  {t('core.voiceInput.fallbackDescription')}
                <br />
                <span data-testid="voice-input-fallback-model-state">
                  {!settings.voice_input_model
                    ? t('core.voiceInput.fallbackNeedsModel')
                    : !voiceInputFallback?.value ||
                        voiceInputFallback.value === settings.voice_input_model
                      ? t('core.voiceInput.fallbackNone')
                      : voiceInputFallback.isDefault &&
                          voiceInputFallback.value === voiceInputFallback.saved
                        ? t('core.voiceInput.fallbackDefault')
                        : t('core.voiceInput.fallbackChosen')}
                </span>
                {describeVoiceProviderState(voiceInputFallback?.value) ? (
                  <>
                    <br />
                    <span data-testid="voice-input-fallback-provider-state">
                      {describeVoiceProviderState(voiceInputFallback?.value)}
                    </span>
                  </>
                ) : null}
                </>
              }
              data-testid="voice-input-fallback-model-field"
              actions={
                <>
                  <Button
                    variant="neutral"
                    size="sm"
                    disabled={!voiceInputFallback}
                    onClick={() =>
                      setVoiceInputFallback((prev) => (prev ? { ...prev, value: null } : prev))
                    }
                  >
                    {t('core.voiceInput.fallbackClear')}
                  </Button>
                </>
              }
            >
              <Combobox size="sm"
                label={t('core.voiceInput.fallbackTitle')}
                searchLabel={t('shared.modelSearchPlaceholder')}
                options={voiceInputFallbackOptions}
                value={
                  voiceInputFallback?.value === settings.voice_input_model
                    ? null
                    : (voiceInputFallback?.value ?? null)
                }
                disabled={!voiceInputFallback || !settings.voice_input_model}
                onValueChange={(model) =>
                  setVoiceInputFallback((prev) =>
                    prev ? { ...prev, value: model || null } : prev
                  )
                }
                placeholder={t('core.voiceInput.fallbackPlaceholder')}
                searchPlaceholder={t('shared.modelSearchPlaceholder')}
                emptyMessage={t('shared.noModels')}
              />
            </SettingRow>
            <SettingRow
              label={t('core.voiceInput.compareTitle')}
              help={
                <>
                  {t('core.voiceInput.compareDescription')}
                <br />
                <span data-testid="voice-input-compare-models-state">
                  {voiceInputCompare && voiceInputCompare.value.length > 0
                    ? t('core.voiceInput.compareOn', { count: voiceInputCompare.value.length })
                    : t('core.voiceInput.compareOff')}
                </span>
                </>
              }
              data-testid="voice-input-compare-models-field"
            >
              {voiceInputModels
                .filter(
                  (model) => model.verification === 'verified' || model.verification === 'unverified'
                )
                .map((model) => (
                  <div key={model.model} className={styles.toggle}>
                    <span className={styles.text}>{model.label}</span>
                    <Switch
                      flush
                      aria-label={t('core.voiceInput.compareModelLabel', { model: model.label })}
                      checked={voiceInputCompare?.value.includes(model.model) ?? false}
                      disabled={!voiceInputCompare}
                      onCheckedChange={(checked) =>
                        setVoiceInputCompare((prev) =>
                          prev
                            ? {
                                ...prev,
                                // Kept in registry order so the stored list is stable.
                                value: voiceInputModels
                                  .map((entry) => entry.model)
                                  .filter((id) =>
                                    id === model.model ? checked : prev.value.includes(id)
                                  ),
                              }
                            : prev
                        )
                      }
                    />
                  </div>
                ))}
            </SettingRow>
          </div>
        </section>

        <section className={styles.section}>
          <Accordion type="single" collapsible variant="plain">
            <AccordionItem value="knowledge">
              <AccordionTrigger
                description={
                  <>
                    {t('knowledge.description')}
                    <span className={styles.under}>
                      <Badge
                        size="xs"
                        tone={embeddingRuntimeStatus === 'available' ? 'success' : 'warning'}
                      >
                        {t(`embeddings.runtimeStatus.${embeddingRuntimeStatus}`)}
                      </Badge>
                    </span>
                  </>
                }
              >
                {t('knowledge.title')}
              </AccordionTrigger>
              <AccordionContent>
                <div className={styles.stackWide}>
                  <div className={styles.rows}>
                    <SettingRow
                      label={t('knowledge.generation.temperature.label')}
                      htmlFor="knowledge_generation_temperature"
                      help={
                        t('knowledge.generation.temperature.description')
                      }
                    >
                      <Input size="sm"
                        id="knowledge_generation_temperature"
                        type="number"
                        min="0"
                        max="1"
                        step="0.1"
                        value={settings.knowledge_generation_temperature}
                        onChange={(event) =>
                          setSettings((prev) => ({
                            ...prev,
                            knowledge_generation_temperature: Number(event.target.value || 0),
                          }))
                        }
                      />
                    </SettingRow>
                    <SettingRow
                      label={t('knowledge.generation.maxTokens.label')}
                      htmlFor="knowledge_generation_max_tokens"
                    >
                      <Input size="sm"
                        id="knowledge_generation_max_tokens"
                        type="number"
                        min="256"
                        max="16384"
                        step="256"
                        value={settings.knowledge_generation_max_tokens}
                        onChange={(event) =>
                          setSettings((prev) => ({
                            ...prev,
                            knowledge_generation_max_tokens: Number(event.target.value || 2048),
                          }))
                        }
                      />
                    </SettingRow>
                    <SettingRow
                      label={t('knowledge.toggles.generation.label')}
                      help={
                        t('knowledge.toggles.generation.description')
                      }
                      compact
                    >
                      <Switch
                        flush
                        aria-label={t('knowledge.toggles.generation.label')}
                        checked={settings.knowledge_generation_enabled}
                        onCheckedChange={(checked) =>
                          setSettings((prev) => ({
                            ...prev,
                            knowledge_generation_enabled: checked,
                          }))
                        }
                      />
                    </SettingRow>
                    <SettingRow
                      label={t('embeddings.effectiveTitle')}
                      help={
                        <>
                          <p>
                            {preparedEmbeddingChunkEffective
                              ? t('embeddings.effectiveRuntime', {
                                  provider: preparedEmbeddingChunkEffective.provider,
                                  model: preparedEmbeddingChunkEffective.model,
                                })
                              : t(`embeddings.runtimeDescription.${embeddingRuntimeStatus}`)}
                          </p>
                          <p>{t(`embeddings.credential.${embeddingCredentialMetadata}`)}</p>
                          {embeddingProfileChanged ? <p>{t('embeddings.changeEffect')}</p> : null}
                      <div>
                        <InfoPopover trigger="text" label={t('embeddings.details.title')}>
                          <div className={cn(styles.stackTight, styles.help)}>
                                                {preparedEmbeddingChunkEffective ? (
                              <>
                                <p>{t('embeddings.details.workload', { runtimeKey: 'prepared.embedding.chunk' })}</p>
                                <p>{t('embeddings.details.profile', {
                                  profileKey: preparedEmbeddingChunkEffective.profile_key,
                                  profileId: preparedEmbeddingChunkEffective.profile_id,
                                })}</p>
                                <p>{t('embeddings.details.binding', {
                                  bindingId: preparedEmbeddingChunkEffective.binding_id || t('embeddings.details.none'),
                                  scope: runtimeBindings.find(
                                    (binding) => binding.id === preparedEmbeddingChunkEffective.binding_id
                                  )?.scope_type || t('embeddings.details.unknown'),
                                })}</p>
                              </>
                            ) : null}
                            {preparedEmbeddingQueryEffective ? (
                              <p>{t(
                                embeddingProfilesShared
                                  ? 'embeddings.details.queryShared'
                                  : 'embeddings.details.querySeparate',
                                {
                                  profileKey: preparedEmbeddingQueryEffective.profile_key,
                                  profileId: preparedEmbeddingQueryEffective.profile_id,
                                  bindingId: preparedEmbeddingQueryEffective.binding_id || t('embeddings.details.none'),
                                }
                              )}</p>
                            ) : (
                              <p>{t('embeddings.details.queryUnavailable')}</p>
                            )}
                          </div>
                        </InfoPopover>
                      </div>
                        </>
                      }
                      actions={
                        <>
                          <Button
                            variant="secondary"
                            size="sm"
                            onClick={() => void savePreparedEmbeddingProfile()}
                            loading={embeddingProfileSaving}
                            disabled={!canManageModels || !embeddingProfileChanged || embeddingProfileSaving}
                          >
                            {t('embeddings.save')}
                          </Button>
                        </>
                      }
                    >
                      <Combobox size="sm"
                        label={t('knowledge.embeddingModel.label')}
                        searchLabel={t('knowledge.embeddingModel.searchPlaceholder')}
                        options={embeddingModelOptions}
                        value={selectedEmbeddingModel}
                        placeholder={t('knowledge.embeddingModel.placeholder')}
                        searchPlaceholder={t('knowledge.embeddingModel.searchPlaceholder')}
                        emptyMessage={t('knowledge.embeddingModel.emptyMessage')}
                        disabled={!canManageModels || !preparedEmbeddingChunkEffective}
                        onValueChange={(modelId) => setEmbeddingModelDraft(modelId)}
                      />
                    </SettingRow>
                  </div>
                  {prompt?.text ? (
                    <Accordion type="single" collapsible variant="plain">
                      <AccordionItem value="prompt-preview">
                        <AccordionTrigger>{t('knowledge.promptPreview.title')}</AccordionTrigger>
                        <AccordionContent>
                          <pre className={cn(styles.code, styles.pre)}>{prompt.text}</pre>
                        </AccordionContent>
                      </AccordionItem>
                    </Accordion>
                  ) : null}
                </div>
              </AccordionContent>
            </AccordionItem>
          </Accordion>
          <div className={styles.actions}>
            <Button
              size="sm"
              data-testid="ai-runtime-save"
              onClick={save}
              loading={saving}
              disabled={!coreDraft}
              leadingIcon="action.save"
            >
              {t('core.save')}
            </Button>
          </div>
        </section>

        <section className={styles.section}>
          <Accordion type="single" collapsible variant="plain">
            <AccordionItem value="diagnostics">
              <AccordionTrigger
                description={
                  <>
                    {t('diagnostics.description')}
                    <span className={styles.under}>
                      <Badge size="xs" icon={false}>
                        {t('diagnostics.workloadsBadge', { count: workloadRows.length })}
                      </Badge>
                    </span>
                  </>
                }
              >
                {t('diagnostics.title')}
              </AccordionTrigger>
              <AccordionContent>
                <div className={styles.stack}>
                  {workloadProjection?.catalog_version ? (
                    <p className={styles.help}>
                      {t('diagnostics.catalogNote', { version: workloadProjection.catalog_version })}
                    </p>
                  ) : null}
                  {workloadRows.length || unlistedUsage?.length ? (
                    <Table appearance="quiet" className={cn('block md:table', styles.wideTableDesktop)}>
                      <TableCaption className="block md:table-caption">{t('diagnostics.tableCaption')}</TableCaption>
                      <TableHeader className="hidden md:table-header-group">
                        <TableRow>
                          <TableHead className={styles.keyColumn}>
                            {t('diagnostics.columns.workload')}
                          </TableHead>
                          <TableHead className={styles.routeColumn}>{t('diagnostics.routeHeading')}</TableHead>
                          <TableHead>
                            {t('diagnostics.columns.scope')}
                          </TableHead>
                          <TableHead>
                            {t('diagnostics.columns.why')}
                          </TableHead>
                          <TableHead aria-label={t('diagnostics.rawToggle.show')} />
                        </TableRow>
                      </TableHeader>
                      <TableBody
                      className="block md:table-row-group"
                        emptyColumnCount={5}
                        emptyState={{
                          state: 'empty',
                          title: t('diagnostics.title'),
                          description: '',
                        }}
                      >
                        {workloadGroups.flatMap(([family, rows]) => [
                          <TableRow className="block md:table-row" key={`family-${family}`}>
                            <TableCell className="block md:table-cell" colSpan={5} variant="groupLabel">
                              {familyLabel(t, family)}
                            </TableCell>
                          </TableRow>,
                          ...rows.flatMap((row) => {
                            const isRawOpen = expandedDiagnosticsRaw.has(row.workload)
                            const rowNodes = [
                              <TableRow className="block md:table-row" key={row.workload} data-testid="workload-route-row">
                                <TableCell className="block md:table-cell">
                                  <div className={styles.code}>{row.workload}</div>
                                  <div className={styles.help}>
                                    {row.description}
                                  </div>
                                </TableCell>
                                <TableCell className="block md:table-cell">
                                  <div className={styles.text}>{configuredRouteLabel(t, row)}</div>
                                  {renderRouteUsage(t, row)}
                                </TableCell>
                                <TableCell className={cn('block md:table-cell', styles.nowrap)}>
                                  <Badge size="xs" tone="info">
                                    {t('diagnostics.badgeSelectable')}
                                  </Badge>
                                </TableCell>
                                <TableCell className="block md:table-cell">
                                  {t('diagnostics.reasons.automations')}
                                </TableCell>
                                <TableCell className="block md:table-cell">
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    iconOnly
                                    icon={isRawOpen ? 'action.collapse' : 'action.expand'}
                                    aria-label={
                                      isRawOpen
                                        ? t('diagnostics.rawToggle.hide')
                                        : t('diagnostics.rawToggle.show')
                                    }
                                    onClick={() =>
                                      setExpandedDiagnosticsRaw((prev) => {
                                        const next = new Set(prev)
                                        if (next.has(row.workload)) next.delete(row.workload)
                                        else next.add(row.workload)
                                        return next
                                      })
                                    }
                                  />
                                </TableCell>
                              </TableRow>,
                            ]
                            if (isRawOpen) {
                              rowNodes.push(
                                <TableRow className="block md:table-row" key={`${row.workload}-raw`}>
                                  <TableCell className="block md:table-cell" colSpan={5}>
                                    <span className={styles.code}>
                                      {t('diagnostics.rawPrefix')}{' '}
                                      {row.effective.status === 'resolved'
                                        ? `${row.effective.provider}/${row.effective.model} · ${row.effective.profile_key}`
                                        : t('predecider.off')}
                                      {' · '}
                                      {row.runtime_key} · {row.effective.source}
                                    </span>
                                  </TableCell>
                                </TableRow>
                              )
                            }
                            return rowNodes
                          }),
                        ])}
                        <TableRow className="block md:table-row">
                          <TableCell className="block md:table-cell" colSpan={5}>
                            <strong>
                              {totalCalls === null
                                ? t('diagnostics.routeTotalUnavailable')
                                : t('diagnostics.routeTotal', { count: totalCalls })}
                            </strong>
                            <div>{t('diagnostics.routeUnlisted')}</div>
                            {unlistedUsage == null ? t('diagnostics.routeUsageUnavailable')
                              : unlistedUsage.length === 0 ? t('diagnostics.routeNone')
                              : unlistedUsage.map((entry) => (
                                <div key={entry.workload}>
                                  <div className={styles.code}>{entry.workload}</div>
                                  {renderRouteUsage(t, entry)}
                                </div>
                              ))}
                          </TableCell>
                        </TableRow>
                      </TableBody>
                    </Table>
                  ) : workloadsLoadAttempted ? (
                    <EmptyState
                      state="partial"
                      missing={t('diagnostics.reloadNotice')}
                      title={t('diagnostics.title')}
                      description={t('diagnostics.reloadNotice')}
                    />
                  ) : (
                    <Skeleton size="lg" />
                  )}
                  <p className={styles.help}>
                    {t('diagnostics.connectedKeysLabel')}{' '}
                    {providerSummary.length
                      ? providerSummary.map((item) => `${item.provider} (${item.count})`).join(', ')
                      : t('diagnostics.connectedKeysNone')}
                  </p>
                </div>
              </AccordionContent>
            </AccordionItem>
          </Accordion>
        </section>
      </div>
    )
  }

  const profileCapability = profileDraft?.capability || null
  const profileReasoningModeEnabled = reasoningModeEnabled(profileDraft, profileCapability)
  const profileReasoningEffortOptions = reasoningEffortOptions(profileCapability, level => t(`core.thinking.options.${level}`))

  return (
    <div className={styles.stackWide}>
      {messages}
      <Alert tone="info" icon="status.info" description={t('advanced.notice')} />

      <Accordion type="single" collapsible variant="card" defaultValue="control-plane">
        <AccordionItem value="control-plane">
          <AccordionTrigger
            description={t('advanced.controlPlane.description')}
            aside={
              <Badge size="xs" icon={false}>
                {t('advanced.controlPlane.profileCount', { count: runtimeProfiles.length })}
              </Badge>
            }
          >
            {t('advanced.controlPlane.title')}
          </AccordionTrigger>
          <AccordionContent>
        <div className={styles.sections}>
          <PanelCard
            as="h3"
            tone="inset"
            title={t('advanced.registry.title')}
            description={t('advanced.registry.description')}
            aside={t('advanced.registry.providerCount', { count: capabilityGroups.length })}
          >
            <div className={styles.columns}>
              {capabilityGroups.map((group) => {
                const connected = apiKeys.some((key) => {
                  const provider = key.provider_name.toLowerCase()
                  return group.provider === provider || group.aliases.includes(provider)
                })
                const projectedModelCount = (group.catalog_models ?? []).filter(
                  (model) =>
                    (model.modality === 'text' || model.modality === 'unknown') &&
                    Boolean(model.selection_model)
                ).length
                const modelCount = group.catalog_status === 'not_loaded'
                  ? '—'
                  : group.catalog_status === 'partial'
                    ? `${projectedModelCount}+`
                    : Array.isArray(group.catalog_models)
                      ? projectedModelCount
                      : group.models.filter((model) => !model.deprecated).length
                const catalogWarnings = [
                  ...(group.catalog_error ? [integrationError(errors, group.catalog_error)] : []),
                  ...group.warnings.map(code => integrationError(errors, { code })),
                ]
                const catalogTextModels = (group.catalog_models ?? []).filter(
                  (model) => model.modality === 'text' || model.modality === 'unknown'
                )
                const observedSupport = (field: 'tools' | 'thinking'): boolean | null => {
                  const values = catalogTextModels.map((model) => model.capabilities?.[field]?.value)
                  if (values.some((value) => value === true)) return true
                  if (group.catalog_status === 'partial' || group.catalog_status === 'not_loaded')
                    return null
                  if (values.length > 0 && values.every((value) => value === false)) return false
                  return null
                }
                const observedThinking = Array.isArray(group.catalog_models)
                  ? observedSupport('thinking')
                  : null
                const supportsThinking = Array.isArray(group.catalog_models)
                  ? observedThinking
                  : group.models.some((model) => model.supportsThinking)
                const thinkingToolReady = observedThinking === true || group.models.some(
                  (model) =>
                    model.supportsThinking &&
                    (!model.requiresReasoningReplayForToolCalls ||
                      model.preservesNativeToolTranscript)
                )
                const supportsTools = Array.isArray(group.catalog_models)
                  ? observedSupport('tools')
                  : group.models.some((model) => model.supportsTools)
                return (
                  <Card key={group.provider} size="sm">
                    <div className={styles.stack}>
                      <div className={styles.between}>
                        <span className={styles.name}>{group.label}</span>
                        <Badge size="xs" tone={connected ? 'success' : 'neutral'} icon={connected ? undefined : false}>
                          {connected
                            ? t('advanced.registry.connected')
                            : group.activeSelectable
                              ? t('advanced.registry.available')
                              : t('advanced.registry.hidden')}
                        </Badge>
                      </div>
                      <dl className={styles.facts}>
                        <div>
                          <dt>{t('advanced.registry.selectableModels')}</dt>
                          <dd>{modelCount}</dd>
                        </div>
                        <div>
                          <dt>{t('advanced.registry.protocol')}</dt>
                          <dd>{group.protocols.join(', ') || t('advanced.registry.none')}</dd>
                        </div>
                        <div>
                          <dt>{t('advanced.registry.tools')}</dt>
                          <dd>
                            {supportsTools === null
                              ? t('shared.capabilitiesUnknown')
                              : supportsTools
                                ? t('advanced.registry.yes')
                                : t('advanced.registry.no')}
                          </dd>
                        </div>
                        <div>
                          <dt>{t('advanced.registry.thinkingReasoning')}</dt>
                          <dd>
                            {supportsThinking === null
                              ? t('shared.capabilitiesUnknown')
                              : supportsThinking
                                ? thinkingToolReady
                                  ? t('advanced.registry.available')
                                  : t('advanced.registry.guarded')
                                : t('advanced.registry.no')}
                          </dd>
                        </div>
                      </dl>
                      {catalogWarnings.map((warning, index) => (
                        <Alert
                          key={`${group.provider}-warning-${index}`}
                          tone="warning"
                          density="compact"
                          icon="status.warning"
                          role="status"
                        >
                          {warning}
                        </Alert>
                      ))}
                    </div>
                  </Card>
                )
              })}
            </div>
          </PanelCard>

          <PanelCard
            as="h3"
            tone="inset"
            title={t('advanced.profiles.title')}
            description={t('advanced.profiles.description')}
            actions={
              <InfoPopover label={t('advanced.profiles.title')}>
                {t('advanced.profiles.help')}
              </InfoPopover>
            }
          >
              <div className={styles.master}>
                <div className={styles.stack}>
                  {runtimeProfiles.map((profile) => (
                    <Card
                      key={profile.id}
                      size="sm"
                      interactive
                      selected={selectedProfileId === profile.id}
                      onActivate={() => selectRuntimeProfile(profile.id)}
                    >
                      <div className={styles.between}>
                        <span className={styles.name}>{profile.label}</span>
                        <Badge size="xs" icon={false}>
                          {profile.is_system
                            ? t('advanced.profiles.system')
                            : t('advanced.profiles.custom')}
                        </Badge>
                      </div>
                      <p className={styles.help}>
                        {profile.profile_key} · {profile.provider}/{profile.model}
                      </p>
                    </Card>
                  ))}
                </div>

                {profileDraft ? (
                  <Card>
                  <div className={styles.detail}>
                    <div className={styles.columns}>
                      <div className={styles.stackTight}>
                        <Label>{t('advanced.profile.label')}</Label>
                        <Input
                          size="sm"
                          value={profileDraft.label}
                          onChange={(event) =>
                            setProfileDraft((prev) =>
                              prev ? { ...prev, label: event.target.value } : prev
                            )
                          }
                        />
                      </div>
                      <div className={styles.stackTight}>
                        <Label>{t('advanced.profile.key')}</Label>
                        <Input size="sm" value={profileDraft.profile_key} readOnly aria-label={t('advanced.profile.key')} />
                      </div>
                      <div className={styles.stackTight}>
                        <Label>{t('advanced.profile.provider')}</Label>
                        <Select
                          value={profileDraft.provider}
                          onValueChange={(provider) => {
                            setProfileDraft((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    provider,
                                    capability: null,
                                    reasoning_enabled: false,
                                    thinking_enabled: false,
                                  }
                                : prev
                            )
                          }}
                        >
                          <SelectTrigger fill size="sm">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            {capabilityGroups
                              .filter((group) => modelOptions.some(
                                (option) => option.provider === group.provider
                              ))
                              .map((group) => (
                                <SelectItem key={group.provider} value={group.provider}>
                                  {group.label}
                                </SelectItem>
                              ))}
                          </SelectContent>
                        </Select>
                      </div>
                      <div className={styles.stackTight}>
                        <Label htmlFor="ai-runtime-advanced-profile-model">
                          {t('advanced.profile.model')}
                        </Label>
                        <Combobox
                          size="sm"
                          id="ai-runtime-advanced-profile-model"
                          label={t('advanced.profile.model')}
                          searchLabel={t('advanced.profile.modelSearchPlaceholder')}
                          options={withRetainedRuntimeModelOption(
                            selectedProfileModelOptions,
                            profileDraft.model,
                            t('shared.savedModelUnavailable')
                          )}
                          value={profileDraft.model}
                          onValueChange={(modelId) => {
                            const option = runtimeModelOptionByValue.get(modelId || '')
                            if (!option) return
                            setProfileDraft((prev) => prev
                              ? {
                                  ...prev,
                                  provider: option.provider || prev.provider,
                                  model: option.value,
                                  protocol: option.protocol || prev.protocol,
                                  capability: option.capability || null,
                                  reasoning_enabled: false,
                                  thinking_enabled: false,
                                }
                              : prev)
                          }}
                          placeholder={t('advanced.profile.modelPlaceholder')}
                          searchPlaceholder={t('advanced.profile.modelSearchPlaceholder')}
                          emptyMessage={modelCatalogEmptyMessage}
                        />
                      </div>
                      <div className={styles.stackTight}>
                        <Label>{t('advanced.profile.protocol')}</Label>
                        <Input size="sm" value={profileDraft.protocol} readOnly aria-label={t('advanced.profile.protocol')} />
                      </div>
                      <div className={styles.stackTight}>
                        <Label>{t('advanced.profile.toolMode')}</Label>
                        <Select
                          value={profileDraft.tool_mode}
                          onValueChange={(value: RuntimeProfile['tool_mode']) => {
                            setProfileDraft((prev) => {
                              if (!prev) return prev
                              const thinkingBlocked = isThinkingBlockedByToolTranscript(
                                prev.capability || null,
                                value
                              )
                              return {
                                ...prev,
                                tool_mode: value,
                                thinking_enabled: thinkingBlocked ? false : prev.thinking_enabled,
                                reasoning_enabled: thinkingBlocked ? false : prev.reasoning_enabled,
                              }
                            })
                          }}
                        >
                          <SelectTrigger fill size="sm">
                            <SelectValue />
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="none">{t('core.toolUsage.options.none')}</SelectItem>
                            <SelectItem value="auto">{t('core.toolUsage.options.auto')}</SelectItem>
                            <SelectItem value="provider_default">
                              {t('core.toolUsage.options.providerDefault')}
                            </SelectItem>
                            <SelectItem value="required">
                              {t('core.toolUsage.options.required')}
                            </SelectItem>
                          </SelectContent>
                        </Select>
                      </div>
                      <div className={styles.stackTight}>
                        <Label>{t('advanced.profile.temperature')}</Label>
                        <Input
                          size="sm"
                          type="number"
                          min="0"
                          max="2"
                          step="0.1"
                          placeholder={t('core.temperature.placeholder')}
                          value={profileDraft.temperature ?? ''}
                          disabled={
                            profileDraft.thinking_enabled &&
                            Boolean(
                              profileDraft.capability?.disabledParamsWhenThinking?.includes(
                                'temperature'
                              )
                            )
                          }
                          onChange={(event) =>
                            setProfileDraft((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    temperature:
                                      event.target.value === '' ? null : Number(event.target.value),
                                  }
                                : prev
                            )
                          }
                        />
                        <p className={styles.help}>
                          {t('advanced.profile.temperatureHelp')}
                        </p>
                      </div>
                      <div className={styles.stackTight}>
                        <Label>{t('advanced.profile.maxTokens')}</Label>
                        <Input
                          size="sm"
                          type="number"
                          min="1"
                          value={profileDraft.max_tokens ?? ''}
                          onChange={(event) =>
                            setProfileDraft((prev) =>
                              prev
                                ? {
                                    ...prev,
                                    max_tokens:
                                      event.target.value === '' ? null : Number(event.target.value),
                                  }
                                : prev
                            )
                          }
                        />
                      </div>
                    </div>

                    <div className={styles.stack}>
                      <div className={styles.toggle}>
                        <div className={styles.stackTight}>
                          <div className={cn(styles.name, styles.inline)}>
                            {reasoningModeLabel(profileCapability)}
                            <ThinkingLevelInfo label={reasoningModeLabel(profileCapability)}
                              storedValue={profileDraft.reasoning_effort} warnings={withTranslatedWarnings(profileDraft.warnings)}
                              help={t('core.reasoning.effortHelp', { switchLabel: reasoningSwitchLabel(profileCapability) })}
                              detail={t('core.reasoning.effortAutoNote')} />
                          </div>
                          <p className={styles.help}>
                            {reasoningModeDescription(profileCapability, profileDraft.tool_mode)}
                          </p>
                          {profileCapability?.supportsThinking &&
                          profileCapability.supportsReasoning ? (
                            <div className={styles.inline}>
                              <Badge size="xs" icon={false}>
                                {t('core.reasoning.badgeThinkingToggle')}
                              </Badge>
                              <Badge size="xs" icon={false}>
                                {t('core.reasoning.badgeEffortDepth')}
                              </Badge>
                              <Badge size="xs" icon={false}>
                                Tool mode: {toolModeLabel(profileDraft.tool_mode)}
                              </Badge>
                            </div>
                          ) : null}
                        </div>
                        <div className={styles.inline}>
                          <span className={styles.help}>{reasoningSwitchLabel(profileCapability)}</span>
                          <Switch
                            flush
                            aria-label={reasoningSwitchLabel(profileCapability)}
                            checked={profileReasoningModeEnabled}
                            disabled={!supportsReasoningMode(profileCapability)}
                            onCheckedChange={(checked) =>
                              setProfileDraft((prev) =>
                                prev ? withReasoningMode(prev, profileCapability, checked) : prev
                              )
                            }
                          />
                        </div>
                      </div>
                      {profileCapability?.supportsReasoning &&
                      profileReasoningEffortOptions.length > 0 ? (
                        <div className={styles.stackTight}>
                            <Label>{reasoningEffortLabel(profileCapability)}</Label>
                            <Select
                              value={reasoningEffortSelectValue(profileDraft)}
                              disabled={!profileReasoningModeEnabled}
                              onValueChange={(value) =>
                                setProfileDraft((prev) =>
                                  prev
                                    ? {
                                        ...prev,
                                        thinking_enabled: Boolean(
                                          profileCapability?.supportsThinking
                                        ),
                                        reasoning_enabled: true,
                                        reasoning_effort:
                                          value === REASONING_EFFORT_AUTO_VALUE ? null : value,
                                      }
                                    : prev
                                )
                              }
                            >
                              <SelectTrigger fill size="sm">
                                <SelectValue>{profileReasoningEffortOptions.some(option => option.value === reasoningEffortSelectValue(profileDraft)) ? undefined : profileDraft.reasoning_effort}</SelectValue>
                              </SelectTrigger>
                              <SelectContent>
                                {profileReasoningEffortOptions.map((option) => (
                                  <SelectItem key={option.value} value={option.value}>
                                    {option.label}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                        </div>
                      ) : null}
                    </div>

                    {profileDraft.warnings?.some(warning => !isThinkingAdjustmentWarning(warning)) ? (
                      <Alert
                        tone="warning"
                        icon="status.warning"
                        description={profileDraft.warnings.filter(warning => !isThinkingAdjustmentWarning(warning)).map((warning) => integrationError(errors, warning)).join(' ')}
                      />
                    ) : null}

                    <Accordion type="single" collapsible>
                      <AccordionItem value="advanced-json">
                        <AccordionTrigger>{t('advanced.profile.advancedJson')}</AccordionTrigger>
                        <AccordionContent>
                      <div className={styles.columns}>
                        <div className={styles.stackTight}>
                          <Label>{t('advanced.profile.responseFormat')}</Label>
                          <Textarea
                            typography="code"
                            rows={5}
                            key={`${profileDraft.id}-response-format`}
                            defaultValue={prettyJson(profileDraft.response_format)}
                            onBlur={(event) =>
                              setProfileDraft((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      response_format: parseJsonObject(event.target.value),
                                    }
                                  : prev
                              )
                            }
                          />
                        </div>
                        <div className={styles.stackTight}>
                          <Label>{t('advanced.profile.thinkingConfig')}</Label>
                          <Textarea
                            typography="code"
                            rows={5}
                            key={`${profileDraft.id}-thinking-config`}
                            defaultValue={prettyJson(profileDraft.thinking_config)}
                            onBlur={(event) =>
                              setProfileDraft((prev) =>
                                prev
                                  ? {
                                      ...prev,
                                      thinking_config: parseJsonObject(event.target.value),
                                    }
                                  : prev
                              )
                            }
                          />
                        </div>
                      </div>
                    </AccordionContent>
                      </AccordionItem>
                    </Accordion>

                    <div className={styles.actions}>
                      <Button size="sm" leadingIcon="action.save" onClick={saveProfile} loading={profileSaving}>
                        {t('advanced.profile.save')}
                      </Button>
                    </div>
                  </div>
                  </Card>
                ) : null}
              </div>
          </PanelCard>

          <div className={styles.sections}>
            <PanelCard
              as="h3"
              tone="inset"
              title={t('advanced.bindings.title')}
              description={t('advanced.bindings.description')}
            >
                <div className={styles.columns}>
                  <div className={styles.stackTight}>
                    <Label>{t('advanced.bindings.runtimeKey')}</Label>
                    <Select
                      value={bindingDraft.runtime_key}
                      onValueChange={(value) => {
                        const currentProfile = runtimeProfiles.find(
                          (profile) => profile.id === bindingDraft.profile_id
                        )
                        const profileId =
                          value === 'youtube.analysis'
                            ? runtimeProfiles.find(
                                (profile) => profile.profile_key === 'youtube.analysis'
                              )?.id || ''
                            : currentProfile?.profile_key === 'youtube.analysis'
                              ? ''
                              : bindingDraft.profile_id
                        setBindingDraft((prev) => ({
                          ...prev,
                          runtime_key: value,
                          profile_id: profileId,
                        }))
                      }}
                    >
                      <SelectTrigger fill size="sm">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {RUNTIME_KEY_OPTIONS.map((key) => (
                          <SelectItem key={key} value={key}>
                            {key}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className={styles.stackTight}>
                    <Label>{t('advanced.bindings.scope')}</Label>
                    <Select
                      value={bindingDraft.scope_type}
                      onValueChange={(value: RuntimeProfileBinding['scope_type']) =>
                        setBindingDraft((prev) => ({ ...prev, scope_type: value }))
                      }
                    >
                      <SelectTrigger fill size="sm">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {['global', 'user', 'agent', 'hat', 'source', 'recipe', 'session'].map(
                          (scope) => (
                            <SelectItem key={scope} value={scope}>
                              {t(`advanced.bindings.scopes.${scope}`)}
                            </SelectItem>
                          )
                        )}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className={styles.stackTight}>
                    <Label>{t('advanced.bindings.profile')}</Label>
                    <Select
                      value={bindingDraft.profile_id}
                      onValueChange={(value) =>
                        setBindingDraft((prev) => ({ ...prev, profile_id: value }))
                      }
                    >
                      <SelectTrigger fill size="sm">
                        <SelectValue placeholder={t('advanced.bindings.profilePlaceholder')} />
                      </SelectTrigger>
                      <SelectContent>
                        {runtimeProfiles
                          .filter((profile) =>
                            bindingDraft.runtime_key === 'youtube.analysis'
                              ? profile.profile_key === 'youtube.analysis'
                              : profile.profile_key !== 'youtube.analysis' &&
                                (bindingDraft.runtime_key === 'canonical_agent.tool_intent_normalizer' ||
                                  profile.protocol !== 'typesafe_systemone')
                          )
                          .map((profile) => (
                            <SelectItem key={profile.id} value={profile.id}>
                              {profile.profile_key}
                            </SelectItem>
                          ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className={styles.stackTight}>
                    <Label>{t('advanced.bindings.priority')}</Label>
                    <Input
                          size="sm"
                      type="number"
                      value={bindingDraft.priority}
                      onChange={(event) =>
                        setBindingDraft((prev) => ({
                          ...prev,
                          priority: Number(event.target.value || 100),
                        }))
                      }
                    />
                  </div>
                </div>
                <Accordion type="single" collapsible>
                      <AccordionItem value="condition">
                        <AccordionTrigger>{t('advanced.bindings.conditionAndScopeId')}</AccordionTrigger>
                        <AccordionContent>
                  <div className={styles.columns}>
                    <div className={styles.stackTight}>
                      <Label>{t('advanced.bindings.scopeId')}</Label>
                      <Input
                          size="sm"
                        value={bindingDraft.scope_id}
                        disabled={bindingDraft.scope_type === 'global'}
                        placeholder={t('advanced.bindings.scopeIdPlaceholder')}
                        onChange={(event) =>
                          setBindingDraft((prev) => ({ ...prev, scope_id: event.target.value }))
                        }
                      />
                    </div>
                    <div className={styles.stackTight}>
                      <Label>{t('advanced.bindings.condition')}</Label>
                      <Textarea
                            typography="code"
                            rows={5}
                        value={bindingDraft.condition}
                        onChange={(event) =>
                          setBindingDraft((prev) => ({ ...prev, condition: event.target.value }))
                        }
                      />
                    </div>
                  </div>
                </AccordionContent>
                      </AccordionItem>
                    </Accordion>
                <div className={styles.actions}>
                  <Button size="sm" leadingIcon="action.save" onClick={saveBinding} loading={bindingSaving}>
                    {t('advanced.bindings.add')}
                  </Button>
                </div>
                <div className={styles.stackTight}>
                  {runtimeBindings.map((binding) => (
                    <Card key={binding.id} size="xs">
                      <div className={styles.inline}>
                        <span className={styles.name}>{binding.runtime_key}</span>
                        <Badge size="xs" icon={false}>
                          {t(`advanced.bindings.scopes.${binding.scope_type}`)}
                        </Badge>
                        <span className={styles.help}>
                          {t('advanced.bindings.priorityValue', { priority: binding.priority })} ·{' '}
                          {binding.profile?.profile_key ||
                            runtimeProfileById.get(binding.profile_id)?.profile_key ||
                            binding.profile_id}
                        </span>
                      </div>
                    </Card>
                  ))}
                </div>
            </PanelCard>

            <PanelCard
              as="h3"
              tone="inset"
              title={t('advanced.resolve.title')}
              description={t('advanced.resolve.description')}
            >
                <div className={styles.columns}>
                  <div className={styles.stackTight}>
                    <Label>{t('advanced.resolve.runtimeKey')}</Label>
                    <Select
                      value={resolveInput.runtime_key}
                      onValueChange={(value) =>
                        setResolveInput((prev) => ({ ...prev, runtime_key: value }))
                      }
                    >
                      <SelectTrigger fill size="sm">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        {RUNTIME_KEY_OPTIONS.map((key) => (
                          <SelectItem key={key} value={key}>
                            {key}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                  <div className={styles.stackTight}>
                    <Label>{t('advanced.resolve.sourceType')}</Label>
                    <Input
                          size="sm"
                      value={resolveInput.source_type}
                      placeholder={t('advanced.resolve.sourceTypePlaceholder')}
                      onChange={(event) =>
                        setResolveInput((prev) => ({ ...prev, source_type: event.target.value }))
                      }
                    />
                  </div>
                  <div className={styles.stackTight}>
                    <Label>{t('advanced.resolve.agentId')}</Label>
                    <Input
                          size="sm"
                      value={resolveInput.agent_id}
                      placeholder={t('advanced.resolve.optionalUuid')}
                      onChange={(event) =>
                        setResolveInput((prev) => ({ ...prev, agent_id: event.target.value }))
                      }
                    />
                  </div>
                  <div className={styles.stackTight}>
                    <Label>{t('advanced.resolve.recipeKey')}</Label>
                    <Input
                          size="sm"
                      value={resolveInput.recipe_key}
                      placeholder={t('advanced.resolve.optionalRecipe')}
                      onChange={(event) =>
                        setResolveInput((prev) => ({ ...prev, recipe_key: event.target.value }))
                      }
                    />
                  </div>
                </div>
                <Accordion type="single" collapsible>
                      <AccordionItem value="state">
                        <AccordionTrigger>{t('advanced.resolve.additionalStateJson')}</AccordionTrigger>
                        <AccordionContent>
                  <div>
                    <Textarea
                            typography="code"
                            rows={5}
                      value={resolveInput.state}
                      onChange={(event) =>
                        setResolveInput((prev) => ({ ...prev, state: event.target.value }))
                      }
                    />
                  </div>
                </AccordionContent>
                      </AccordionItem>
                    </Accordion>
                <Button size="sm" variant="secondary" leadingIcon="action.run" onClick={runResolvePreview} loading={resolving}>
                  {t('advanced.resolve.run')}
                </Button>
                {resolveResult ? (
                  <Card size="sm">
                    <div className={styles.stack}>
                      <div className={styles.inline}>
                        <Badge size="xs" tone="info">
                          {resolveResult.source}
                        </Badge>
                        <span className={styles.name}>{resolveResult.profile.profile_key}</span>
                        <span className={styles.help}>
                          {resolveResult.profile.provider}/{resolveResult.profile.model}
                        </span>
                      </div>
                      {resolveResult.warnings.some(isThinkingAdjustmentWarning) ? (
                        <ThinkingLevelInfo
                          label={t('chatConfiguration.effort')}
                          warnings={withTranslatedWarnings(resolveResult.warnings)}
                        />
                      ) : null}
                      {resolveResult.warnings.some(warning => !isThinkingAdjustmentWarning(warning)) ? (
                        <p className={styles.help}>
                          {resolveResult.warnings.filter(warning => !isThinkingAdjustmentWarning(warning)).map((warning) => integrationError(errors, warning)).join(' ')}
                        </p>
                      ) : null}
                      <div className={cn(styles.stackTight, styles.help)}>
                        {resolveResult.resolution_trace.map((trace, index) => (
                          <div key={`${trace.step}-${index}`}>
                            {trace.matched
                              ? t('advanced.resolve.matched')
                              : t('advanced.resolve.checked')}{' '}
                            {trace.step}: {trace.reason}
                          </div>
                        ))}
                      </div>
                    </div>
                  </Card>
                ) : null}
            </PanelCard>
          </div>
        </div>
          </AccordionContent>
        </AccordionItem>
      </Accordion>
    </div>
  )
}

/** Shared primary selector for the workspace voice-input model. */
export function VoiceInputPrimaryModelSelector({
  value,
  options,
  disabled,
  onValueChange,
}: {
  value: string | null
  options: ReturnType<typeof buildVoiceInputModelOptions>
  disabled: boolean
  onValueChange: (model: string | null) => void
}) {
  const t = useTranslations('settings.aiRuntime')
  return (
    <Combobox
      size="sm"
      label={t('core.voiceInput.title')}
      searchLabel={t('shared.modelSearchPlaceholder')}
      options={options}
      value={value}
      disabled={disabled}
      onValueChange={(model) => onValueChange(model || null)}
      placeholder={t('core.voiceInput.placeholder')}
      searchPlaceholder={t('shared.modelSearchPlaceholder')}
      emptyMessage={t('shared.noModels')}
    />
  )
}
