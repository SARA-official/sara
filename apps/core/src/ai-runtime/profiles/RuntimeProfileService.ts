import { validateJevOutageRuntimeFlags } from '../../services/JevOutageSetting'
import { resolveRuntimeThinking, thinkingCanBeSwitchedOff, THINKING_OFF } from '../capabilities/thinkingLevel'
import {getCapturedRuntimeEnvironmentIfPresent} from '../../config/runtimeEnvironment'
import {
  DEFAULT_COMPRESSION_TRIGGER_RATIO,
  knownContextWindowTokens,
  resolveContextBudgetPolicy,
} from '../../ai-employees/canonical/runtime/contextBudget'
import { LAGEBILD_HINT_COMPOSITION_INSTRUCTION } from '../workloads/lagebildHintComposition'
import { NATIVE_JUDGMENT_RUNTIME_KEYS } from '../workloads/nativeJudgmentWorkloads'
import { CHAT_SETTING_PROFILE_KEY } from '../workloads/catalog'
import { LAGEBILD_JUDGMENT_INSTRUCTIONS } from '../workloads/lagebildHintInstructions'
import { randomUUID } from 'node:crypto'
import { Kysely, type Transaction } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { env } from '../../config/env'
import { SARA_OWNER_DEEPSEEK_TOKEN_PLAN_NATIVE_MODEL } from '../../config/ownerTenant'
import { getDatabaseTenantContext } from '../../services/DatabaseTenantContext'
import { loadRuntimeConfigurationRevision } from '../RuntimeConfigurationRevision'
import { currentStepTimingsSnapshot, recordStepTiming, timeStepAwait } from '../../ai-employees/canonical/runtime/stepTimings'
import { writeSettingsMutationAudit } from '../../settings/SettingsAuditService'
import { getCapabilityByModel, getProviderModelCapability } from '../capabilities'
import type { ProviderModelCapability } from '../capabilities/types'
import { withEndpointModelFacts } from '../../services/ModelCapabilityService'
import { RuntimeProfileValidationError, runtimeProfileValidator } from './RuntimeProfileValidator'
import type {
  RuntimeProfile,
  RuntimeProfileBinding,
  RuntimeProfileBindingInput,
  RuntimeProfileBindingPatch,
  RuntimeProfileInput,
  RuntimeProfilePatch,
  RuntimeToolMode,
} from './types'

type RuntimeProfileDatabase = Kysely<Database> | Transaction<Database>

export interface RuntimeProfileMutationAuditContext {
  actorUserId: string
  requestId: string
  correlationId?: string | null
  reason: string
}

const RUNTIME_PROFILE_MUTATION_CAPABILITY = 'workspace.ai_runtime.manage'
const RUNTIME_PROFILE_SETTING_KEY = 'ai.runtime_profiles'
const YOUTUBE_ANALYSIS_RUNTIME_KEY = 'youtube.analysis'
const YOUTUBE_ANALYSIS_PROFILE_KEY = 'youtube.analysis'

export function assertYouTubeRuntimeProfileBinding(runtimeKey: string, profileKey: string): void {
  const isYouTubeAnalysisRuntime = runtimeKey === YOUTUBE_ANALYSIS_RUNTIME_KEY
  const isYouTubeAnalysisProfile = profileKey === YOUTUBE_ANALYSIS_PROFILE_KEY
  if (isYouTubeAnalysisRuntime !== isYouTubeAnalysisProfile) {
    throw new Error('YouTube analysis must use its dedicated runtime profile.')
  }
}

/** Native Jev evaluates intent; it cannot become a chat/tool/embedding runtime binding. */
export function assertNativeIntentProfileBinding(runtimeKey: string, profile: { provider?: string; protocol?: string }): void {
  if ((profile.provider === 'typesafe' || profile.protocol === 'typesafe_systemone') && !NATIVE_JUDGMENT_RUNTIME_KEYS.includes(runtimeKey)) {
    throw Object.assign(new Error('TypeSafe/Jev profiles can bind only to native intent normalization.'), { code: 'AI_NATIVE_JUDGMENT_ONLY' })
  }
}

/** The models a NEW workspace is seeded with, one line per kind. Afterwards only the database counts. */
const TOKEN_PLAN_DEEPSEEK_BINDING = {
  provider: 'tokenplan',
  model: `tokenplan/${SARA_OWNER_DEEPSEEK_TOKEN_PLAN_NATIVE_MODEL}`,
  protocol: 'openai_chat_completions',
} as const

const NATIVE_JUDGMENT_BINDING = {
  provider: 'typesafe',
  model: 'jev-latest',
  protocol: 'typesafe_systemone',
} as const

/** What reads images and scans in a workspace that existed before this work had a setting (2026-12-29). */
const PAGE_READ_BINDING = {
  provider: 'qwen',
  model: 'qwen3.8-flash',
  protocol: 'openai_chat_completions',
} as const

/**
 * Decided 2026-10-08: seeded profiles carry no output-token limit. `max_tokens: null` means
 * "no SARA limit" — the provider's own maximum applies (capabilities/outputLimit.ts). Only the
 * owner sets a number here, on Settings → AI.
 */
const DEFAULT_PROFILE_TEMPLATES: Array<Omit<RuntimeProfileInput, 'id'>> = [
  {
    profile_key:'today.system_c', label:'Heute-Redaktion',
    description:'System C: grounded editorial structure, with the shared owner voice only for the greeting.',
    // 10.84 explicitly requests the measured provider output capacity for System C.
    ...TOKEN_PLAN_DEEPSEEK_BINDING,
    is_enabled:true, is_system:true, max_tokens:393_216, temperature:null, top_p:null,
    presence_penalty:null, frequency_penalty:null, response_format:{type:'json_object'},
    reasoning_enabled:true, reasoning_effort:'medium', thinking_enabled:true, thinking_config:{}, tool_mode:'none',
    runtime_flags:{purpose:'Today editorial',schedule:{enabled:process.env.SARA_DEPLOYMENT_MODE==='foss',morning_lead_minutes:15,
      hourly:getCapturedRuntimeEnvironmentIfPresent()!=='production',extra_times:[],
      max_runs_per_day:getCapturedRuntimeEnvironmentIfPresent()==='production'?6:16,
      max_tokens_per_day:getCapturedRuntimeEnvironmentIfPresent()==='demo'?700000:400000,
      daily_limit_usd:5,debounce_minutes:5,min_interval_minutes:10}},
  },
  {
    profile_key: 'lagebild.hint_semantics',
    label: 'Heute: Hinweise formulieren',
    description: 'Context-aware grouping and phrasing of protected hint facts through Token Plan.',
    ...TOKEN_PLAN_DEEPSEEK_BINDING,
    is_enabled: true,
    is_system: true,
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
    runtime_flags: { purpose: 'Heute: saved hint composition', instructions:LAGEBILD_HINT_COMPOSITION_INSTRUCTION },
  },
  {
    profile_key: 'lagebild.hint_judgment',
    label: 'Heute: Hinweisprüfung',
    description: 'Once-per-input calendar and mail meaning judgments through native Jev.',
    ...NATIVE_JUDGMENT_BINDING,
    is_enabled: true,
    is_system: true,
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
    runtime_flags: { purpose: 'Heute: cached native meaning', judgment_instructions: LAGEBILD_JUDGMENT_INSTRUCTIONS },
  },
  {
    profile_key: 'email.index_classification',
    label: 'Mail index: noise/signal',
    description: 'Independent pre-cutoff mail index judgments through native Jev.',
    ...NATIVE_JUDGMENT_BINDING,
    is_enabled: true,
    is_system: true,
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
    runtime_flags: { purpose: 'Mail index classification only' },
  },
  {
    profile_key: 'default.fast_chat',
    label: 'Default Fast Chat',
    description: 'Normal chat and low-latency agent turns. Tools are allowed when supported.',
    ...TOKEN_PLAN_DEEPSEEK_BINDING,
    is_enabled: true,
    is_system: true,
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
    tool_mode: 'auto',
    runtime_flags: { purpose: 'normal chat' },
  },
  {
    profile_key: 'youtube.analysis',
    label: 'YouTube-Analyse',
    description: 'Strukturierte Analyse von Transkripten und Metadaten aus YouTube-Videos.',
    ...TOKEN_PLAN_DEEPSEEK_BINDING,
    is_enabled: true,
    is_system: true,
    max_tokens: null,
    temperature: 0,
    top_p: null,
    presence_penalty: null,
    frequency_penalty: null,
    response_format: { type: 'json_object' },
    reasoning_enabled: false,
    reasoning_effort: null,
    thinking_enabled: false,
    thinking_config: {},
    tool_mode: 'none',
    runtime_flags: { purpose: 'youtube analysis' },
  },
  {
    profile_key: 'default.json_small',
    label: 'Default JSON Small',
    description: 'Cheap deterministic classification and small JSON outputs.',
    ...TOKEN_PLAN_DEEPSEEK_BINDING,
    is_enabled: true,
    is_system: true,
    max_tokens: null,
    temperature: 0,
    top_p: null,
    presence_penalty: null,
    frequency_penalty: null,
    response_format: { type: 'json_object' },
    reasoning_enabled: false,
    reasoning_effort: null,
    thinking_enabled: false,
    thinking_config: {},
    tool_mode: 'none',
    runtime_flags: { purpose: 'small structured output' },
  },
  {
    profile_key: 'canonical_agent.tool_intent_normalizer',
    label: 'Judgments in the chat',
    description:
      'Native Jev judgments beside an answer: which statement is meant, what may be remembered, what fits.',
    ...NATIVE_JUDGMENT_BINDING,
    is_enabled: true,
    is_system: true,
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
    runtime_flags: { purpose: 'canonical runtime semantic tool intent normalization' },
  },
  {
    profile_key: 'canonical_agent.relationship_research',
    label: 'Canonical agent runtime Relationship Research',
    description: 'Tool-heavy read-only relationship and people/company research.',
    ...TOKEN_PLAN_DEEPSEEK_BINDING,
    is_enabled: true,
    is_system: true,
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
    tool_mode: 'auto',
    runtime_flags: { advanced_reasoning_blocked_until_native_transcript: true },
  },
  {
    profile_key: 'prepared_metadata.agentic_enrichment',
    label: 'Prepared Metadata Agentic Enrichment',
    description: 'Prompt 2 metadata enrichment with read-only evidence/tool context.',
    ...TOKEN_PLAN_DEEPSEEK_BINDING,
    is_enabled: true,
    is_system: true,
    max_tokens: null,
    temperature: null,
    top_p: null,
    presence_penalty: null,
    frequency_penalty: null,
    response_format: { type: 'json_object' },
    reasoning_enabled: false,
    reasoning_effort: null,
    thinking_enabled: false,
    thinking_config: {},
    tool_mode: 'auto',
    runtime_flags: { prompt_2_live_enabled: false },
  },
  {
    profile_key: 'knowledge.generation',
    label: 'Knowledge Generation',
    description: 'AI Knowledge generation and structured canonical summaries.',
    ...TOKEN_PLAN_DEEPSEEK_BINDING,
    is_enabled: true,
    is_system: true,
    max_tokens: null,
    temperature: null,
    top_p: null,
    presence_penalty: null,
    frequency_penalty: null,
    response_format: { type: 'json_object' },
    reasoning_enabled: false,
    reasoning_effort: null,
    thinking_enabled: false,
    thinking_config: {},
    tool_mode: 'none',
    runtime_flags: { purpose: 'knowledge generation' },
  },
  {
    profile_key: 'semantic_memory.wiki_projection',
    label: 'Object Wiki Projection',
    description: 'Evidence-bound object wiki page generation over Atomic Units (JSON, ids only).',
    ...TOKEN_PLAN_DEEPSEEK_BINDING,
    is_enabled: true,
    is_system: true,
    max_tokens: null,
    temperature: null,
    top_p: null,
    presence_penalty: null,
    frequency_penalty: null,
    response_format: { type: 'json_object' },
    reasoning_enabled: false,
    reasoning_effort: null,
    thinking_enabled: false,
    thinking_config: {},
    tool_mode: 'none',
    runtime_flags: { purpose: 'object wiki projection' },
  },
  {
    profile_key: 'email_triage.step_b',
    label: 'Email Triage Step B',
    description: 'Email semantic routing and classification JSON output.',
    ...TOKEN_PLAN_DEEPSEEK_BINDING,
    is_enabled: true,
    is_system: true,
    max_tokens: null,
    temperature: 0,
    top_p: null,
    presence_penalty: null,
    frequency_penalty: null,
    response_format: { type: 'json_object' },
    reasoning_enabled: false,
    reasoning_effort: null,
    thinking_enabled: false,
    thinking_config: {},
    tool_mode: 'none',
    runtime_flags: { purpose: 'email triage step b' },
  },
  {
    profile_key: 'uconnector.setup_assistant',
    label: 'uConnector Setup Assistant',
    description: 'Small JSON classifications for generic API resource setup proposals.',
    ...TOKEN_PLAN_DEEPSEEK_BINDING,
    is_enabled: true,
    is_system: true,
    max_tokens: null,
    temperature: 0,
    top_p: null,
    presence_penalty: null,
    frequency_penalty: null,
    response_format: { type: 'json_object' },
    reasoning_enabled: false,
    reasoning_effort: null,
    thinking_enabled: false,
    thinking_config: {},
    tool_mode: 'none',
    runtime_flags: { purpose: 'uconnector setup assistant' },
  },
  {
    profile_key: 'openrouter.glm52_novita_fp8',
    label: 'OpenRouter GLM 5.2 Novita FP8',
    description:
      'Optional OpenRouter GLM 5.2 profile pinned to NovitaAI FP8. Not bound as the core default.',
    provider: 'openrouter',
    model: 'z-ai/glm-5.2',
    protocol: 'openrouter_chat_completions',
    is_enabled: true,
    is_system: true,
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
    tool_mode: 'auto',
    runtime_flags: {
      purpose: 'optional OpenRouter GLM 5.2 via Novita FP8',
      openrouter_provider: {
        only: ['novita'],
        quantizations: ['fp8'],
        allow_fallbacks: false,
      },
    },
  },
]

// Every message reads its model from this profile (resolveChatSettings). It starts as a copy of the
// workspace chat model (in a workspace that already has one: of its own), so a new workspace can answer before anyone opens the settings.
DEFAULT_PROFILE_TEMPLATES.push({
  ...DEFAULT_PROFILE_TEMPLATES.find((template) => template.profile_key === 'default.fast_chat')!,
  profile_key: CHAT_SETTING_PROFILE_KEY,
  label: 'Chat: Auto',
  description: 'Model and thinking of a conversation without its own choice.',
  runtime_flags: { purpose: 'chat preset' },
})

/** The "Fast" choice of the composer: the workspace chat model, without thinking. */
export const CHAT_FAST_PROFILE_KEY = 'chat_preset.fast'
DEFAULT_PROFILE_TEMPLATES.push({
  ...DEFAULT_PROFILE_TEMPLATES.find((template) => template.profile_key === 'default.fast_chat')!,
  profile_key: CHAT_FAST_PROFILE_KEY,
  label: 'Chat: Fast',
  description: 'The workspace chat model without thinking.',
  runtime_flags: { purpose: 'chat preset' },
})

DEFAULT_PROFILE_TEMPLATES.push({
  ...DEFAULT_PROFILE_TEMPLATES.find((template) => template.profile_key === 'default.fast_chat')!,
  ...PAGE_READ_BINDING,
  profile_key: 'document.page_read',
  label: 'Images and scans',
  description: 'Reads an original page or image. Needs a model that sees images.',
  tool_mode: 'none',
  runtime_flags: { purpose: 'page image reading' },
})

for (const profile_key of ['prepared.embedding.chunk', 'prepared.embedding.query']) {
  DEFAULT_PROFILE_TEMPLATES.push({
    profile_key,
    label: profile_key === 'prepared.embedding.chunk' ? 'Prepared Chunk Embedding' : 'Prepared Query Embedding',
    description: 'Prepared-work embeddings through the workspace runtime profile.',
    provider: 'openai',
    model: 'text-embedding-3-small',
    protocol: 'openai_embeddings',
    is_enabled: true,
    is_system: true,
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
    runtime_flags: { purpose: 'prepared-work embedding' },
  })
}

const DEFAULT_GLOBAL_BINDINGS = [
  {runtime_key:'today.system_c',profile_key:'today.system_c'},
  {runtime_key:'email.index_classification',profile_key:'email.index_classification'},
  {runtime_key:'lagebild.hint_semantics',profile_key:'lagebild.hint_semantics'},
  { runtime_key: 'lagebild.hint_judgment', profile_key: 'lagebild.hint_judgment' },
  { runtime_key: 'prepared.embedding.chunk', profile_key: 'prepared.embedding.chunk' },
  { runtime_key: 'prepared.embedding.query', profile_key: 'prepared.embedding.query' },
  { runtime_key: 'global.default', profile_key: 'default.fast_chat' },
  { runtime_key: 'canonical_agent.chat', profile_key: 'default.fast_chat' },
  { runtime_key: 'youtube.analysis', profile_key: 'youtube.analysis' },
  // Bound once, when a workspace is created (`BOUND_AT_CREATION`): deleting it later means OFF.
  { runtime_key: 'canonical_agent.tool_intent_normalizer', profile_key: 'canonical_agent.tool_intent_normalizer' },
  {
    runtime_key: 'canonical_agent.relationship_research',
    profile_key: 'canonical_agent.relationship_research',
  },
  {
    runtime_key: 'prepared_metadata.agentic_enrichment',
    profile_key: 'prepared_metadata.agentic_enrichment',
  },
  { runtime_key: 'knowledge.generation', profile_key: 'knowledge.generation' },
  {
    runtime_key: 'semantic_memory.wiki_projection',
    profile_key: 'semantic_memory.wiki_projection',
  },
  { runtime_key: 'email_triage.step_b', profile_key: 'email_triage.step_b' },
  { runtime_key: 'uconnector.setup_assistant', profile_key: 'uconnector.setup_assistant' },
  { runtime_key: 'document.page_read', profile_key: 'document.page_read' },
]

/**
 * Seeded work that needs no particular model. A new workspace gets the profile (instructions,
 * schedule, output format) but no binding: the work follows the workspace default model until
 * somebody picks one for it, so one choice makes a new workspace usable. A profile without a binding
 * means "follows the default" and stays that way.
 */
export const FOLLOWER_PROFILE_KEYS: ReadonlySet<string> = new Set([
  'today.system_c',
  'lagebild.hint_semantics',
  'youtube.analysis',
  'canonical_agent.relationship_research',
  'prepared_metadata.agentic_enrichment',
  'knowledge.generation',
  'semantic_memory.wiki_projection',
  'email_triage.step_b',
  'uconnector.setup_assistant',
  'document.page_read',
])

/**
 * Work that may be switched off. A new workspace starts with it, because the chat needs it (
 * without it "forget that" withdrew nothing). An existing workspace is never bound behind its back.
 */
const BOUND_AT_CREATION: ReadonlySet<string> = new Set(['canonical_agent.tool_intent_normalizer'])

/** What a person picks when they pick a model: the model, its route and how it thinks. */
const MODEL_CHOICE_FIELDS = ['provider', 'model', 'protocol', 'reasoning_enabled', 'reasoning_effort',
  'thinking_enabled', 'thinking_config'] as const

/** Whether a profile still names the model it was created with, so nobody has chosen one yet. */
export function carriesSeededModel(profile: Pick<RuntimeProfile, 'profile_key' | 'provider' | 'model'>): boolean {
  return DEFAULT_PROFILE_TEMPLATES.some((template) => template.profile_key === profile.profile_key &&
    template.provider === profile.provider && template.model === profile.model)
}

const DEFAULT_PROFILE_KEYS = DEFAULT_PROFILE_TEMPLATES.map((template) => template.profile_key)

function jsonObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function nullableNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return null
    const numeric = Number(trimmed)
    return Number.isFinite(numeric) ? numeric : null
  }
  return null
}

function nullableInteger(value: unknown): number | null {
  const numeric = nullableNumber(value)
  if (numeric === null) return null
  return Math.trunc(numeric)
}

/**
 * What `ensureTenantDefaults` wrote into `max_tokens` before 2026-10-08. Rows seeded back then
 * still carry these numbers; nobody chose them.
 */
export const LEGACY_SEEDED_PROFILE_MAX_TOKENS: Readonly<Record<string, number>> = Object.freeze({
  'default.fast_chat': 4096,
  'default.json_small': 2048,
  'canonical_agent.tool_intent_normalizer': 2048,
  'canonical_agent.relationship_research': 8192,
  'prepared_metadata.agentic_enrichment': 8192,
  'knowledge.generation': 4096,
  'semantic_memory.wiki_projection': 4096,
  'email_triage.step_b': 2048,
  'uconnector.setup_assistant': 2048,
  'openrouter.glm52_novita_fp8': 8192,
})

function timestampMs(value: unknown): number | null {
  if (value instanceof Date) return value.getTime()
  if (typeof value === 'string' || typeof value === 'number') {
    const ms = new Date(value).getTime()
    return Number.isFinite(ms) ? ms : null
  }
  return null
}

/**
 * A legacy seeded limit is read as "unset" only when it can be told apart from an owner's choice:
 * a system row that was never written after its insert (`updated_at` = `created_at`; every update
 * path stamps a new `updated_at`) and that still holds exactly the number the old seed wrote for
 * its key. A row the owner edited — even without touching the limit — is left alone, because from
 * then on the number may be one he saw and kept. The stored row is not rewritten here; the first
 * save of such a profile persists the null.
 */
export function effectiveProfileMaxTokens(
  profile: Pick<
    RuntimeProfile,
    'profile_key' | 'is_system' | 'max_tokens' | 'created_at' | 'updated_at'
  >
): number | null {
  const stored = nullableInteger(profile.max_tokens)
  if (stored === null || !profile.is_system) return stored
  if (LEGACY_SEEDED_PROFILE_MAX_TOKENS[profile.profile_key] !== stored) return stored
  const created = timestampMs(profile.created_at)
  const updated = timestampMs(profile.updated_at)
  return created !== null && created === updated ? null : stored
}

function normalizeRuntimeProfileRow(profile: RuntimeProfile): RuntimeProfile {
  let flags = jsonObject(profile.runtime_flags)
  // Older self-hosted installations seeded Today before the worker prepared it.
  // As with seeded token limits, even an explicit save of the old value wins.
  if (process.env.SARA_DEPLOYMENT_MODE === 'foss' && profile.profile_key === 'today.system_c' && profile.is_system &&
    timestampMs(profile.created_at) !== null && timestampMs(profile.created_at) === timestampMs(profile.updated_at)) {
    const schedule = jsonObject(flags.schedule)
    if (schedule.enabled === false) flags = { ...flags, schedule: { ...schedule, enabled: true } }
  }
  return {
    ...profile,
    max_tokens: effectiveProfileMaxTokens(profile),
    temperature: nullableNumber(profile.temperature),
    top_p: nullableNumber(profile.top_p),
    presence_penalty: nullableNumber(profile.presence_penalty),
    frequency_penalty: nullableNumber(profile.frequency_penalty),
    response_format: jsonObject(profile.response_format),
    thinking_config: jsonObject(profile.thinking_config),
    runtime_flags: flags,
  }
}

function assertJevOutageSetting(input: RuntimeProfileInput, validation: ReturnType<typeof runtimeProfileValidator.validateForPersistence>): void {
  const issue=validateJevOutageRuntimeFlags(input.profile_key,jsonObject(input.runtime_flags))
  if(issue)throw new RuntimeProfileValidationError({...validation,valid:false,issues:[...validation.issues,issue],errors:[...validation.errors,issue]})
}

function normalizeProfileInput(input: RuntimeProfileInput): RuntimeProfileInput {
  const validation = runtimeProfileValidator.validateForPersistence(input)
  assertJevOutageSetting(input,validation)
  return {
    ...input,
    provider: validation.normalized.provider,
    protocol: validation.normalized.protocol || validation.capability?.protocol || input.protocol,
    response_format: jsonObject(input.response_format),
    thinking_config: jsonObject(input.thinking_config),
    runtime_flags: jsonObject(input.runtime_flags),
    tool_mode: validation.normalized.tool_mode as RuntimeToolMode,
  }
}

function normalizePatch(merged: RuntimeProfileInput): RuntimeProfileInput {
  const validation = runtimeProfileValidator.validateForPersistence(merged)
  assertJevOutageSetting(merged,validation)
  return {
    ...merged,
    provider: validation.normalized.provider,
    protocol: validation.normalized.protocol || validation.capability?.protocol || merged.protocol,
    response_format: jsonObject(merged.response_format),
    thinking_config: jsonObject(merged.thinking_config),
    runtime_flags: jsonObject(merged.runtime_flags),
    tool_mode: validation.normalized.tool_mode as RuntimeToolMode,
  }
}

function profileAuditValue(profile: RuntimeProfile): Record<string, unknown> {
  return {
    resource_type: 'profile',
    id: profile.id,
    profile_key: profile.profile_key,
    label: profile.label,
    description: profile.description,
    provider: profile.provider,
    model: profile.model,
    protocol: profile.protocol,
    is_enabled: profile.is_enabled,
    is_system: profile.is_system,
    max_tokens: profile.max_tokens,
    temperature: profile.temperature,
    top_p: profile.top_p,
    presence_penalty: profile.presence_penalty,
    frequency_penalty: profile.frequency_penalty,
    response_format: profile.response_format,
    reasoning_enabled: profile.reasoning_enabled,
    reasoning_effort: profile.reasoning_effort,
    thinking_enabled: profile.thinking_enabled,
    thinking_config: profile.thinking_config,
    tool_mode: profile.tool_mode,
    runtime_flags: profile.runtime_flags,
  }
}

function bindingAuditValue(binding: RuntimeProfileBinding): Record<string, unknown> {
  return {
    resource_type: 'binding',
    id: binding.id,
    runtime_key: binding.runtime_key,
    scope_type: binding.scope_type,
    scope_id: binding.scope_id,
    profile_id: binding.profile_id,
    priority: binding.priority,
    condition: binding.condition,
    is_active: binding.is_active,
  }
}

async function writeRuntimeProfileMutationAudit(
  db: RuntimeProfileDatabase,
  input: {
    tenantId: string
    audit: RuntimeProfileMutationAuditContext
    operation: 'create' | 'update' | 'delete'
    beforeValue?: Record<string, unknown>
    afterValue?: Record<string, unknown>
  }
): Promise<void> {
  await writeSettingsMutationAudit(db, {
    tenantId: input.tenantId,
    actorUserId: input.audit.actorUserId,
    actorKind: 'user',
    scope: 'tenant',
    capability: RUNTIME_PROFILE_MUTATION_CAPABILITY,
    settingKey: RUNTIME_PROFILE_SETTING_KEY,
    operation: input.operation,
    beforeValue: input.beforeValue,
    afterValue: input.afterValue,
    reason: input.audit.reason,
    requestId: input.audit.requestId,
    correlationId: input.audit.correlationId,
  })
}

type DefaultsInitialization = { revision: string; promise: Promise<void>; complete: boolean }
// Only successful initialization DATA is memoized, never profile values or authorization decisions.
// Reuse spans service instances but not databases, actors, tenant scopes or transaction snapshots.
const defaultsInitialization = new WeakMap<object, Map<string, DefaultsInitialization>>()

function recordDefaultsCounter(metric: string, amount = 1): void {
  const key = `runtime_profile.defaults_${metric}`
  recordStepTiming(key, (currentStepTimingsSnapshot()[key] ?? 0) + amount)
}

function isTenantRevisionMismatch(error: unknown): boolean {
  return error instanceof Error && error.message === 'POLICY_TENANT_MISMATCH'
}

export class RuntimeProfileService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  normalizeProfile(profile: RuntimeProfile): RuntimeProfile {
    return normalizeRuntimeProfileRow(profile)
  }

  /**
   * Initialize once per authoritative configuration revision. Bootstrap and existing readers/writers
   * share the marker; a warm read no longer probes both default tables. Commit notifications and the
   * existing revision reader detect outside-process edits/deletes. No fixed lifetime can outlive an
   * epoch change, and a failed/in-flight/changed-generation initialization is never a success marker.
   */
  async ensureTenantDefaults(tenantId: string): Promise<void> {
    return timeStepAwait('runtime_profile.defaults_ms', async () => {
      if (env.CAPABILITY_GRAPH_SNAPSHOT_VERIFICATION_TTL_MS === 0 ||
          !(this.db instanceof Kysely) || this.db.isTransaction || this.db !== getDatabase()) {
        recordDefaultsCounter('bypass_calls')
        await timeStepAwait('runtime_profile.defaults_seed_ms', () => this.seedTenantDefaults(tenantId))
        return
      }
      const entries = defaultsInitialization.get(this.db) ?? new Map<string, DefaultsInitialization>()
      defaultsInitialization.set(this.db, entries)
      const key = JSON.stringify([tenantId, getDatabaseTenantContext()])
      const readRevision = (fresh = false) => timeStepAwait('runtime_profile.defaults_revision_ms', () =>
        loadRuntimeConfigurationRevision(this.db, tenantId, 'model', { fresh }))
      let revision: string
      try {
        revision = await readRevision()
      } catch (error) {
        entries.delete(key)
        if (isTenantRevisionMismatch(error)) throw error
        // Missing/unavailable revision infrastructure disables only this optimization. Keep the
        // original seed/read path and its actual RLS/DB failures; never borrow an earlier success.
        recordDefaultsCounter('revision_fallback_calls')
        await timeStepAwait('runtime_profile.defaults_seed_ms', () => this.seedTenantDefaults(tenantId))
        return
      }
      const cached = entries.get(key)
      if (cached?.revision === revision) {
        recordDefaultsCounter(cached.complete ? 'hit_calls' : 'join_calls')
        await cached.promise
        return
      }
      recordDefaultsCounter('miss_calls')
      if (cached) recordDefaultsCounter('invalidated_calls')
      entries.delete(key)
      // Match the existing runtime-cache bound. Eviction merely repeats idempotent initialization.
      while (entries.size >= 256) entries.delete(entries.keys().next().value!)
      const entry: DefaultsInitialization = { revision, complete: false, promise: Promise.resolve() }
      entry.promise = timeStepAwait('runtime_profile.defaults_seed_ms', () => this.seedTenantDefaults(tenantId))
        .then(async () => {
          let currentRevision: string
          try {
            currentRevision = await readRevision(true)
          } catch (error) {
            if (entries.get(key) === entry) entries.delete(key)
            if (isTenantRevisionMismatch(error)) throw error
            recordDefaultsCounter('revision_fallback_calls')
            return
          }
          if (entries.get(key) !== entry) return
          if (currentRevision === revision) entry.complete = true
          else {
            entries.delete(key)
            recordDefaultsCounter('invalidated_calls')
          }
        }).catch(error => {
          if (entries.get(key) === entry) entries.delete(key)
          throw error
        })
      entries.set(key, entry)
      await entry.promise
    }).catch(error => {
      recordDefaultsCounter('failed_calls')
      throw error
    })
  }

  /** Cold initialization retains the existing bulk reads and concurrent-insert conflict handling. */
  private async seedTenantDefaults(tenantId: string): Promise<void> {
    recordDefaultsCounter('native_probe_calls', 2)
    const [existingProfiles, existingBindings] = await timeStepAwait('runtime_profile.defaults_probe_ms', () => Promise.all([
      this.db
        .selectFrom('ai_runtime_profile')
        .select(['id', 'profile_key', ...MODEL_CHOICE_FIELDS])
        .where('tenant_id', '=', tenantId)
        .where('profile_key', 'in', DEFAULT_PROFILE_KEYS)
        .execute(),
      this.db
        .selectFrom('ai_runtime_profile_binding')
        .select(['runtime_key', 'scope_type', 'is_active'])
        .where('tenant_id', '=', tenantId)
        .execute(),
    ]))
    // New means: no assignment at all yet, not even a switched-off one. A creation that stopped after its
    // profiles is still new, so the next run completes it. One removed assignment never makes a workspace new.
    const isNew = existingBindings.length === 0

    const profileIdByKey = new Map<string, string>(
      existingProfiles.map((row) => [row.profile_key, row.id])
    )
    // One default template the capability map rejects must not abort every profile resolve
    // (R112: today.system_c took down all turns on the new workers); it is skipped and its
    // bindings are skipped with it, as for any missing profile.
    const chatChoice = existingProfiles.find((row) => row.profile_key === 'default.fast_chat')
    const missingTemplates = DEFAULT_PROFILE_TEMPLATES.filter(
      (template) => !profileIdByKey.has(template.profile_key)
    ).flatMap((template) => {
      try {
        // A workspace from before this profile keeps the chat model it already has.
        const fast = template.profile_key === CHAT_FAST_PROFILE_KEY
        const own = (fast || template.profile_key === CHAT_SETTING_PROFILE_KEY) && chatChoice
          ? { ...template, ...Object.fromEntries(MODEL_CHOICE_FIELDS.map((field) => [field, chatChoice[field]])) } : template
        const capability = fast ? getCapabilityByModel(own.model) : null
        // A model that only thinks keeps its own setting: there is no "off" to write for it.
        return [normalizeProfileInput(capability && thinkingCanBeSwitchedOff(capability) ? { ...own, ...THINKING_OFF } : own)]
      } catch (error) {
        console.error(
          `[RuntimeProfileService] default profile "${template.profile_key}" skipped: ${error instanceof Error ? error.message : String(error)}`
        )
        return []
      }
    })
    if (missingTemplates.length > 0) {
      const now = new Date()
      const inserted = await this.db
        .insertInto('ai_runtime_profile')
        .values(
          missingTemplates.map((template) => ({
            id: randomUUID(),
            tenant_id: tenantId,
            ...template,
            created_at: now,
            updated_at: now,
          }))
        )
        .onConflict((oc) => oc.columns(['tenant_id', 'profile_key']).doNothing())
        .returning(['id', 'profile_key'])
        .execute()
      for (const row of inserted) {
        profileIdByKey.set(row.profile_key, row.id)
      }
    }

    const activeRuntimeKeys = new Set(existingBindings
      .filter((row) => row.scope_type === 'global' && row.is_active).map((row) => row.runtime_key))
    // Follower work is bound only where an existing workspace meets its profile for the first time:
    // there the seeded model keeps today's behavior.
    const existingKeys = new Set(existingProfiles.map((row) => row.profile_key))
    const missingBindings = DEFAULT_GLOBAL_BINDINGS.filter(
      (binding) => !activeRuntimeKeys.has(binding.runtime_key) &&
        (!BOUND_AT_CREATION.has(binding.runtime_key) || isNew) &&
        (!FOLLOWER_PROFILE_KEYS.has(binding.runtime_key) ||
          (!isNew && !existingKeys.has(binding.profile_key)))
    )
    if (missingBindings.length === 0) return

    // A concurrent seeder can win the insert above, in which case the conflicting
    // rows are not returned and their ids are still unknown. Re-read only those.
    const unresolvedProfileKeys = [
      ...new Set(
        missingBindings
          .map((binding) => binding.profile_key)
          .filter((profileKey) => !profileIdByKey.has(profileKey))
      ),
    ]
    if (unresolvedProfileKeys.length > 0) {
      const rows = await this.db
        .selectFrom('ai_runtime_profile')
        .select(['id', 'profile_key', 'provider', 'protocol'])
        .where('tenant_id', '=', tenantId)
        .where('profile_key', 'in', unresolvedProfileKeys)
        .execute()
      for (const row of rows) {
        profileIdByKey.set(row.profile_key, row.id)
      }
    }

    const now = new Date()
    const bindingRows = missingBindings.flatMap((binding) => {
      const profileId = profileIdByKey.get(binding.profile_key)
      // A binding whose profile does not exist is skipped, as before.
      if (!profileId) return []
      return [
        {
          id: randomUUID(),
          tenant_id: tenantId,
          runtime_key: binding.runtime_key,
          scope_type: 'global' as const,
          scope_id: null,
          profile_id: profileId,
          priority: 100,
          condition: {},
          is_active: true,
          created_at: now,
          updated_at: now,
        },
      ]
    })
    if (bindingRows.length === 0) return

    const insertedBindings = await this.db
      .insertInto('ai_runtime_profile_binding')
      .values(bindingRows)
      .onConflict((oc) => oc.doNothing())
      .returning(['runtime_key', 'profile_id'])
      .execute()
    const insertedKeys = new Set(insertedBindings.map((row) => `${row.runtime_key}:${row.profile_id}`))
    for (const binding of bindingRows) {
      if (insertedKeys.has(`${binding.runtime_key}:${binding.profile_id}`)) continue
      // A concurrent lazy seeder won. Read its canonical row instead of inserting another default.
      await this.db
        .selectFrom('ai_runtime_profile_binding')
        .select('id')
        .where('tenant_id', '=', tenantId)
        .where('runtime_key', '=', binding.runtime_key)
        .where('scope_type', '=', 'global')
        .where('scope_id', 'is', null)
        .where('profile_id', '=', binding.profile_id)
        .where('is_active', '=', true)
        .executeTakeFirstOrThrow()
    }
  }

  async listProfiles(tenantId: string, keys?: readonly string[]): Promise<RuntimeProfile[]> {
    await this.ensureTenantDefaults(tenantId)
    const rows = await this.db
      .selectFrom('ai_runtime_profile')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .$if(keys !== undefined, query => query.where('profile_key', 'in', keys!))
      .orderBy('profile_key', 'asc')
      .execute()
    return rows.map((row) => normalizeRuntimeProfileRow(row as RuntimeProfile))
  }

  async getProfile(tenantId: string, profileId: string): Promise<RuntimeProfile | null> {
    await this.ensureTenantDefaults(tenantId)
    const row =
      (await this.db
        .selectFrom('ai_runtime_profile')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', profileId)
        .executeTakeFirst()) ?? null
    return row ? normalizeRuntimeProfileRow(row as RuntimeProfile) : null
  }

  async getProfileByKey(tenantId: string, profileKey: string): Promise<RuntimeProfile | null> {
    await this.ensureTenantDefaults(tenantId)
    const row =
      (await this.db
        .selectFrom('ai_runtime_profile')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('profile_key', '=', profileKey)
        .executeTakeFirst()) ?? null
    return row ? normalizeRuntimeProfileRow(row as RuntimeProfile) : null
  }

  async createProfile(
    tenantId: string,
    input: RuntimeProfileInput,
    audit?: RuntimeProfileMutationAuditContext
  ): Promise<RuntimeProfile> {
    const profile = normalizeProfileInput(input)
    return this.runMutation(audit, async (db) => {
      const row = await db
        .insertInto('ai_runtime_profile')
        .values({
          id: input.id ?? randomUUID(),
          tenant_id: tenantId,
          ...profile,
          is_system: profile.is_system ?? false,
          is_enabled: profile.is_enabled ?? true,
          created_at: new Date(),
          updated_at: new Date(),
        })
        .returningAll()
        .executeTakeFirstOrThrow()
      const created = normalizeRuntimeProfileRow(row as RuntimeProfile)
      if (audit) {
        await writeRuntimeProfileMutationAudit(db, {
          tenantId,
          audit,
          operation: 'create',
          afterValue: profileAuditValue(created),
        })
      }
      return created
    })
  }

  async updateProfile(
    tenantId: string,
    profileId: string,
    input: RuntimeProfilePatch,
    audit?: RuntimeProfileMutationAuditContext
  ): Promise<RuntimeProfile> {
    if (!audit) {
      const existing = await this.getProfile(tenantId, profileId)
      if (!existing) {
        throw new Error('Runtime profile not found')
      }
      return this.persistProfileUpdate(this.db, tenantId, profileId, existing, input)
    }

    await this.ensureTenantDefaults(tenantId)
    return this.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('ai_runtime_profile')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', profileId)
        .forUpdate()
        .executeTakeFirst()
      if (!row) {
        throw new Error('Runtime profile not found')
      }
      const existing = normalizeRuntimeProfileRow(row as RuntimeProfile)
      const updated = await this.persistProfileUpdate(trx, tenantId, profileId, existing, input)
      await writeRuntimeProfileMutationAudit(trx, {
        tenantId,
        audit,
        operation: 'update',
        beforeValue: profileAuditValue(existing),
        afterValue: profileAuditValue(updated),
      })
      return updated
    })
  }

  private async persistProfileUpdate(
    db: RuntimeProfileDatabase,
    tenantId: string,
    profileId: string,
    existing: RuntimeProfile,
    input: RuntimeProfilePatch
  ): Promise<RuntimeProfile> {
    const merged = normalizePatch({
      ...existing,
      ...input,
      profile_key: input.profile_key ?? existing.profile_key,
      label: input.label ?? existing.label,
      description: input.description === undefined ? existing.description : input.description,
      provider: input.provider ?? existing.provider,
      model: input.model ?? existing.model,
      protocol: input.protocol ?? existing.protocol,
      is_enabled: input.is_enabled ?? existing.is_enabled,
      is_system: existing.is_system,
      max_tokens: input.max_tokens === undefined ? existing.max_tokens : input.max_tokens,
      temperature: input.temperature === undefined ? existing.temperature : input.temperature,
      top_p: input.top_p === undefined ? existing.top_p : input.top_p,
      presence_penalty:
        input.presence_penalty === undefined ? existing.presence_penalty : input.presence_penalty,
      frequency_penalty:
        input.frequency_penalty === undefined
          ? existing.frequency_penalty
          : input.frequency_penalty,
      response_format: input.response_format ?? existing.response_format,
      reasoning_enabled: input.reasoning_enabled ?? existing.reasoning_enabled,
      reasoning_effort:
        input.reasoning_effort === undefined ? existing.reasoning_effort : input.reasoning_effort,
      thinking_enabled: input.thinking_enabled ?? existing.thinking_enabled,
      thinking_config: input.thinking_config ?? existing.thinking_config,
      tool_mode: input.tool_mode ?? existing.tool_mode,
      runtime_flags: input.runtime_flags ?? existing.runtime_flags,
    })

    if (merged.provider === 'typesafe' || merged.protocol === 'typesafe_systemone') {
      const bindings = await db.selectFrom('ai_runtime_profile_binding').select('runtime_key')
        .where('tenant_id', '=', tenantId).where('profile_id', '=', profileId).execute()
      for (const binding of bindings) assertNativeIntentProfileBinding(binding.runtime_key, merged)
    }

    const row = await db
      .updateTable('ai_runtime_profile')
      .set({
        profile_key: merged.profile_key,
        label: merged.label,
        description: merged.description,
        provider: merged.provider,
        model: merged.model,
        protocol: merged.protocol,
        is_enabled: merged.is_enabled,
        max_tokens: merged.max_tokens,
        temperature: merged.temperature,
        top_p: merged.top_p,
        presence_penalty: merged.presence_penalty,
        frequency_penalty: merged.frequency_penalty,
        response_format: merged.response_format,
        reasoning_enabled: merged.reasoning_enabled,
        reasoning_effort: merged.reasoning_effort,
        thinking_enabled: merged.thinking_enabled,
        thinking_config: merged.thinking_config,
        tool_mode: merged.tool_mode,
        runtime_flags: merged.runtime_flags,
        updated_at: new Date(),
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', profileId)
      .returningAll()
      .executeTakeFirstOrThrow()
    return normalizeRuntimeProfileRow(row as RuntimeProfile)
  }

  async deleteProfile(
    tenantId: string,
    profileId: string,
    force = false,
    audit?: RuntimeProfileMutationAuditContext
  ): Promise<void> {
    if (!audit) {
      const existing = await this.getProfile(tenantId, profileId)
      if (!existing) return
      await this.deleteProfileRecord(this.db, tenantId, profileId, existing, force)
      return
    }

    await this.ensureTenantDefaults(tenantId)
    await this.db.transaction().execute(async (trx) => {
      const row = await trx
        .selectFrom('ai_runtime_profile')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', profileId)
        .forUpdate()
        .executeTakeFirst()
      if (!row) return
      const existing = normalizeRuntimeProfileRow(row as RuntimeProfile)
      await this.deleteProfileRecord(trx, tenantId, profileId, existing, force)
      await writeRuntimeProfileMutationAudit(trx, {
        tenantId,
        audit,
        operation: 'delete',
        beforeValue: profileAuditValue(existing),
      })
    })
  }

  private async deleteProfileRecord(
    db: RuntimeProfileDatabase,
    tenantId: string,
    profileId: string,
    existing: RuntimeProfile,
    force: boolean
  ): Promise<void> {
    if (existing.is_system && !force) {
      throw new Error('System runtime profiles cannot be deleted without force.')
    }

    const activeBinding = await db
      .selectFrom('ai_runtime_profile_binding')
      .select('id')
      .where('tenant_id', '=', tenantId)
      .where('profile_id', '=', profileId)
      .where('is_active', '=', true)
      .executeTakeFirst()

    if (activeBinding && !force) {
      throw new Error('Runtime profile has active bindings and cannot be deleted.')
    }

    await db
      .deleteFrom('ai_runtime_profile')
      .where('tenant_id', '=', tenantId)
      .where('id', '=', profileId)
      .execute()
  }

  async listBindings(tenantId: string): Promise<RuntimeProfileBinding[]> {
    await this.ensureTenantDefaults(tenantId)
    return await this.db
      .selectFrom('ai_runtime_profile_binding')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .orderBy('runtime_key', 'asc')
      .orderBy('priority', 'asc')
      .execute()
  }

  async createBinding(
    tenantId: string,
    input: RuntimeProfileBindingInput,
    audit?: RuntimeProfileMutationAuditContext
  ): Promise<RuntimeProfileBinding> {
    if (!audit) {
      const profile = await this.getProfile(tenantId, input.profile_id)
      if (!profile) {
        throw new Error('Runtime profile not found for binding.')
      }
      assertYouTubeRuntimeProfileBinding(input.runtime_key, profile.profile_key)
      assertNativeIntentProfileBinding(input.runtime_key, profile)
      return this.persistBindingCreate(this.db, tenantId, input)
    }

    await this.ensureTenantDefaults(tenantId)
    return this.db.transaction().execute(async (trx) => {
      const profile = await trx
        .selectFrom('ai_runtime_profile')
        .select(['id', 'profile_key', 'provider', 'protocol'])
        .where('tenant_id', '=', tenantId)
        .where('id', '=', input.profile_id)
        .executeTakeFirst()
      if (!profile) {
        throw new Error('Runtime profile not found for binding.')
      }
      assertYouTubeRuntimeProfileBinding(input.runtime_key, profile.profile_key)
      assertNativeIntentProfileBinding(input.runtime_key, profile)
      const created = await this.persistBindingCreate(trx, tenantId, input)
      await writeRuntimeProfileMutationAudit(trx, {
        tenantId,
        audit,
        operation: 'create',
        afterValue: bindingAuditValue(created),
      })
      return created
    })
  }

  private async persistBindingCreate(
    db: RuntimeProfileDatabase,
    tenantId: string,
    input: RuntimeProfileBindingInput
  ): Promise<RuntimeProfileBinding> {
    return (await db
      .insertInto('ai_runtime_profile_binding')
      .values({
        id: input.id ?? randomUUID(),
        tenant_id: tenantId,
        runtime_key: input.runtime_key,
        scope_type: input.scope_type,
        scope_id: input.scope_type === 'global' ? null : (input.scope_id ?? null),
        profile_id: input.profile_id,
        priority: input.priority ?? 100,
        condition: jsonObject(input.condition),
        is_active: input.is_active ?? true,
        created_at: new Date(),
        updated_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow()) as RuntimeProfileBinding
  }

  async updateBinding(
    tenantId: string,
    bindingId: string,
    input: RuntimeProfileBindingPatch,
    audit?: RuntimeProfileMutationAuditContext
  ): Promise<RuntimeProfileBinding> {
    if (!audit) {
      const existing = await this.db
        .selectFrom('ai_runtime_profile_binding')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', bindingId)
        .executeTakeFirst()

      if (!existing) {
        throw new Error('Runtime profile binding not found')
      }
      await this.ensureTenantDefaults(tenantId)
      return this.persistBindingUpdate(this.db, tenantId, bindingId, existing, input)
    }

    await this.ensureTenantDefaults(tenantId)
    return this.db.transaction().execute(async (trx) => {
      const existing = await trx
        .selectFrom('ai_runtime_profile_binding')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', bindingId)
        .forUpdate()
        .executeTakeFirst()

      if (!existing) {
        throw new Error('Runtime profile binding not found')
      }
      const updated = await this.persistBindingUpdate(trx, tenantId, bindingId, existing, input)
      await writeRuntimeProfileMutationAudit(trx, {
        tenantId,
        audit,
        operation: 'update',
        beforeValue: bindingAuditValue(existing as RuntimeProfileBinding),
        afterValue: bindingAuditValue(updated),
      })
      return updated
    })
  }

  private async persistBindingUpdate(
    db: RuntimeProfileDatabase,
    tenantId: string,
    bindingId: string,
    existing: RuntimeProfileBinding,
    input: RuntimeProfileBindingPatch
  ): Promise<RuntimeProfileBinding> {
    const nextProfileId = input.profile_id ?? existing.profile_id
    const profile = await db
      .selectFrom('ai_runtime_profile')
      .select(['id', 'profile_key', 'provider', 'protocol'])
      .where('tenant_id', '=', tenantId)
      .where('id', '=', nextProfileId)
      .executeTakeFirst()
    if (!profile) {
      throw new Error('Runtime profile not found for binding.')
    }
    assertYouTubeRuntimeProfileBinding(
      input.runtime_key ?? existing.runtime_key,
      profile.profile_key
    )
    assertNativeIntentProfileBinding(input.runtime_key ?? existing.runtime_key, profile)

    const scopeType = input.scope_type ?? existing.scope_type

    return (await db
      .updateTable('ai_runtime_profile_binding')
      .set({
        runtime_key: input.runtime_key ?? existing.runtime_key,
        scope_type: scopeType,
        scope_id:
          scopeType === 'global'
            ? null
            : input.scope_id === undefined
              ? existing.scope_id
              : input.scope_id,
        profile_id: nextProfileId,
        priority: input.priority ?? existing.priority,
        condition: input.condition === undefined ? existing.condition : jsonObject(input.condition),
        is_active: input.is_active ?? existing.is_active,
        updated_at: new Date(),
      })
      .where('tenant_id', '=', tenantId)
      .where('id', '=', bindingId)
      .returningAll()
      .executeTakeFirstOrThrow()) as RuntimeProfileBinding
  }

  async deleteBinding(
    tenantId: string,
    bindingId: string,
    audit?: RuntimeProfileMutationAuditContext
  ): Promise<void> {
    if (!audit) {
      await this.db
        .deleteFrom('ai_runtime_profile_binding')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', bindingId)
        .execute()
      return
    }

    await this.db.transaction().execute(async (trx) => {
      const existing = await trx
        .selectFrom('ai_runtime_profile_binding')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('id', '=', bindingId)
        .forUpdate()
        .executeTakeFirst()
      if (!existing) return
      await trx
        .deleteFrom('ai_runtime_profile_binding')
        .where('tenant_id', '=', tenantId)
        .where('id', '=', bindingId)
        .execute()
      await writeRuntimeProfileMutationAudit(trx, {
        tenantId,
        audit,
        operation: 'delete',
        beforeValue: bindingAuditValue(existing as RuntimeProfileBinding),
      })
    })
  }

  private async runMutation<T>(
    audit: RuntimeProfileMutationAuditContext | undefined,
    mutation: (db: RuntimeProfileDatabase) => Promise<T>
  ): Promise<T> {
    if (!audit) return mutation(this.db)
    return this.db.transaction().execute((trx) => mutation(trx))
  }

  /** `enrichProfile` with what was observed on the operator's own server, for what the settings show. */
  async enrichObservedProfiles(profiles: readonly RuntimeProfile[]) {
    const readings = new Map<string, Promise<ProviderModelCapability | undefined>>()
    return Promise.all(profiles.map(async profile => {
      let reading = readings.get(profile.model)
      if (!reading) {
        const named = getCapabilityByModel(profile.model)
        reading = named
          ? withEndpointModelFacts(profile.tenant_id, named, this.db).then(seen => seen === named ? undefined : seen)
          : Promise.resolve(undefined)
        readings.set(profile.model, reading)
      }
      return this.enrichProfile(profile, await reading)
    }))
  }

  enrichProfile(profile: RuntimeProfile, observed?: ProviderModelCapability) {
    const normalizedProfile = normalizeRuntimeProfileRow(profile)
    const capability = observed ?? getProviderModelCapability({
      provider: normalizedProfile.provider, model: normalizedProfile.model,
    }) ?? getCapabilityByModel(normalizedProfile.model)
    const thinking = resolveRuntimeThinking(normalizedProfile, capability)
    const validation = runtimeProfileValidator.validate({
      ...normalizedProfile,
      ...thinking.fields,
      is_system: normalizedProfile.is_system,
      is_enabled: normalizedProfile.is_enabled,
    })
    const budget = resolveContextBudgetPolicy({
      frozenChat: true, runtimeFlags: normalizedProfile.runtime_flags, capability,
      maxOutputTokens: normalizedProfile.max_tokens,
      thinkingEnabled: thinking.fields.thinking_enabled,
    })
    return {
      ...normalizedProfile,
      capability,
      // Project the same policy the main request uses, without persisting defaults.
      context_budget_resolution: {
        context_window_tokens: knownContextWindowTokens(normalizedProfile.runtime_flags, capability),
        default_compression_trigger_ratio: DEFAULT_COMPRESSION_TRIGGER_RATIO,
        compression_trigger_ratio: budget.compressionTriggerRatio,
        compression_trigger_tokens: budget.compressionTriggerTokens,
        effective_prompt_trigger_tokens: budget.effectivePromptTriggerTokens,
        model_input_limit_tokens: budget.modelInputLimitTokens ?? budget.contextWindowTokens,
        output_reserve_tokens: budget.outputReserveTokens,
      },
      warnings: [...thinking.warnings, ...validation.warnings],
      disabled_parameters: validation.disabled_parameters,
    }
  }
}

export const runtimeProfileService = new RuntimeProfileService()
export { RuntimeProfileValidationError }
