import { AI_WORKLOAD_CONTRACT_VERSION, type AIWorkloadDefinition } from './types'

export const AI_WORKLOAD_CATALOG_VERSION = '2026-11-10.v2' as const

export interface ReservedDisabledAIWorkload {
  readonly key: string
  readonly state: 'reserved_disabled'
  readonly family: 'knowledge'
  readonly description: string
  readonly intended_runtime_key: string
}

const reservedDisabledAIWorkloads = [
  {
    key: 'semantic_memory.extract.chat',
    state: 'reserved_disabled',
    family: 'knowledge',
    description: 'Reserved semantic-memory extraction workload for terminal Chat sources.',
    intended_runtime_key: 'semantic_memory.extract.chat',
  },
  {
    key: 'semantic_memory.extract.email_message',
    state: 'reserved_disabled',
    family: 'knowledge',
    description: 'Reserved semantic-memory extraction workload for canonical email messages.',
    intended_runtime_key: 'semantic_memory.extract.email_message',
  },
  {
    key: 'semantic_memory.extract.email_thread',
    state: 'reserved_disabled',
    family: 'knowledge',
    description: 'Reserved semantic-memory extraction workload for canonical email threads.',
    intended_runtime_key: 'semantic_memory.extract.email_thread',
  },
  {
    key: 'semantic_memory.extract.email_attachment',
    state: 'reserved_disabled',
    family: 'knowledge',
    description:
      'Reserved semantic-memory extraction workload for ready canonical email attachments.',
    intended_runtime_key: 'semantic_memory.extract.email_attachment',
  },
  {
    key: 'semantic_memory.wiki_edit',
    state: 'reserved_disabled',
    family: 'knowledge',
    description: 'Reserved semantic-memory workload for statement-level Wiki edit proposals.',
    intended_runtime_key: 'semantic_memory.wiki_edit',
  },
  {
    key: 'semantic_memory.person_intelligence',
    state: 'reserved_disabled',
    family: 'knowledge',
    description: 'Reserved semantic-memory workload for governed Contact intelligence.',
    intended_runtime_key: 'semantic_memory.person_intelligence',
  },
  {
    key: 'semantic_memory.reranking',
    state: 'reserved_disabled',
    family: 'knowledge',
    description: 'Reserved semantic-memory workload for governed retrieval reranking.',
    intended_runtime_key: 'semantic_memory.reranking',
  },
] as const satisfies readonly ReservedDisabledAIWorkload[]

export type ReservedDisabledAIWorkloadKey = (typeof reservedDisabledAIWorkloads)[number]['key']

/**
 * Canonical names reserved for later gated promotion. Reservations are deliberately
 * separate from the active catalog and cannot be parsed or resolved as workloads.
 */
export const AI_WORKLOAD_RESERVATIONS: readonly ReservedDisabledAIWorkload[] = Object.freeze(
  reservedDisabledAIWorkloads.map((workload) => Object.freeze({ ...workload }))
)

/** The stored setting of the chat: model and thinking of a conversation without its own choice. */
export const CHAT_SETTING_PROFILE_KEY = 'chat_preset.auto'

const defineWorkload = <TKey extends string>(
  definition: Omit<AIWorkloadDefinition<TKey>, 'contract_version'>
): AIWorkloadDefinition<TKey> => ({
  ...definition,
  contract_version: AI_WORKLOAD_CONTRACT_VERSION,
})

/**
 * Closed production workload vocabulary. `runtime_key` names the setting a workload runs on: its own
 * wherever its caller lets it have one, a shared one where several steps are the same job. A key
 * without a stored setting follows the workspace default (`global.default`).
 * Additions require a catalog-version change,
 * a runtime-profile binding decision, and caller coverage evidence.
 */
export const AI_WORKLOAD_CATALOG = {
  'lagebild.hint_semantics': defineWorkload({
    key:'lagebild.hint_semantics',runtime_key:'lagebild.hint_semantics',family:'prepared_work',
    description:'Background context-aware grouping and phrasing of stored Heute hint facts.',
    model_override:'forbidden',default_max_tokens:null,completion_timeout_ms:30_000,
  }),
  'email.index_classification': defineWorkload({
    key:'email.index_classification',runtime_key:'email.index_classification',family:'email',
    description:'Independent native Jev noise/signal classification of authorized pre-cutoff stored mails.',
    model_override:'forbidden',default_max_tokens:null,completion_timeout_ms:20_000,
  }),
  'today.system_c': defineWorkload({
    key:'today.system_c', runtime_key:'today.system_c', family:'prepared_work',
    description:'System C editorial structure over saved Today sources and admitted knowledge.',
    model_override:'forbidden', default_max_tokens:393_216, completion_timeout_ms:600_000,
  }),
  'lagebild.hint_judgment': defineWorkload({
    key: 'lagebild.hint_judgment', runtime_key: 'lagebild.hint_judgment',
    family: 'prepared_work', description: 'Cached native Jev calendar meaning and mail-to-event judgments for Heute.',
    model_override: 'forbidden', default_max_tokens: null, completion_timeout_ms: 20_000,
  }),
  'agent.execution': defineWorkload({
    key: 'agent.execution',
    runtime_key: 'canonical_agent.chat',
    family: 'agent',
    description: 'Primary canonical agent execution and tool loop.',
    model_override: 'allowed',
    default_max_tokens: null,
    completion_timeout_ms: null,
  }),
  'agent.relationship_research': defineWorkload({
    key: 'agent.relationship_research',
    runtime_key: 'canonical_agent.relationship_research',
    family: 'agent',
    description: 'Canonical agent relationship research.',
    model_override: 'forbidden',
    default_max_tokens: null,
    completion_timeout_ms: null,
  }),
  'chat.primary': defineWorkload({
    key: 'chat.primary',
    runtime_key: 'canonical_agent.chat',
    family: 'chat',
    description: 'Primary interactive chat response.',
    // Every message freezes model and thinking from this profile, or from the thread's own choice
    // (`resolveChatSettings`). The binding above only supplies temperature, limits and budget.
    setting_profile_key: CHAT_SETTING_PROFILE_KEY,
    model_override: 'forbidden',
    default_max_tokens: null,
    // Streaming liveness replaces the total clock; capacity wait/lease remain independent.
    completion_timeout_ms: null,
    stream_silence_ms: 180_000,
  }),
  'chat.companion': defineWorkload({
    key: 'chat.companion',
    runtime_key: 'chat.companion',
    family: 'chat',
    description: 'Companion panel chat response; follows the setting of the chat until it has its own binding.',
    model_override: 'allowed',
    default_max_tokens: null,
    completion_timeout_ms: null,
    stream_silence_ms: 180_000,
  }),
  'chat.memory_pass': defineWorkload({
    key: 'chat.memory_pass',
    runtime_key: 'canonical_agent.chat',
    family: 'chat',
    description: 'Detached post-reply memory-pass workload.',
    model_override: 'forbidden',
    default_max_tokens: null,
    completion_timeout_ms: 180_000,
    stream_silence_ms: 60_000,
  }),
  'chat.utility': defineWorkload({
    key: 'chat.utility',
    runtime_key: 'chat.utility',
    family: 'chat',
    description:
      'Bounded chat-side utility generation, including the parallel non-terminal understanding line.',
    model_override: 'allowed',
    default_max_tokens: 600,
  }),
  'work.capture_triage': defineWorkload({
    key: 'work.capture_triage',
    runtime_key: 'work.capture_triage',
    family: 'chat',
    description: 'Owner-requested private capture classification and first-step proposal.',
    model_override: 'forbidden',
    default_max_tokens: 700,
    inherited_thinking: 'off',
  }),
  'chat.tool_intent_normalizer': defineWorkload({
    key: 'chat.tool_intent_normalizer',
    runtime_key: 'canonical_agent.tool_intent_normalizer',
    family: 'toolbroker',
    description: 'Tool Broker chat intent normalization.',
    model_override: 'forbidden',
    default_max_tokens: null,
  }),
  'chat.memory_write_judgment': defineWorkload({
    key: 'chat.memory_write_judgment',
    runtime_key: 'canonical_agent.tool_intent_normalizer',
    family: 'toolbroker',
    description: 'Native Jev judgment of proposed chat memory writes.',
    model_override: 'forbidden',
    default_max_tokens: null,
  }),
  'chat.title': defineWorkload({
    key: 'chat.title',
    runtime_key: 'chat.title',
    family: 'chat',
    description:
      'Independent short conversation-title generation, fired once a turn has real signal ' +
      '(a completed reply or a second message) — never the primary chat response path.',
    model_override: 'allowed',
    default_max_tokens: 40,
    inherited_thinking: 'off',
  }),
  'capability.reasoning': defineWorkload({
    key: 'capability.reasoning',
    runtime_key: 'capability.reasoning',
    family: 'agent',
    description: 'Capability reasoning and build-plan assistance.',
    model_override: 'allowed',
    default_max_tokens: 2_400,
  }),
  'provider.model_probe': defineWorkload({
    key: 'provider.model_probe', runtime_key: 'provider.model_probe', family: 'agent',
    description: 'Explicit credential/model capability probes with fictional image and inert tool.',
    model_override: 'allowed', default_max_tokens: null,
  }),
  'document.page_read': defineWorkload({
    key: 'document.page_read',
    runtime_key: 'document.page_read',
    family: 'knowledge',
    description: 'Read an original document page image for dual-reading OCR.',
    model_override: 'allowed',
    default_max_tokens: null,
  }),
  'mail.composer': defineWorkload({
    key: 'mail.composer',
    runtime_key: 'mail.composer',
    family: 'email',
    description: 'One explicit composer request to write or revise an unsent email in the recipient voice.',
    model_override: 'allowed',
    default_max_tokens: null,
  }),
  'mail.compose': defineWorkload({
    key: 'mail.compose',
    runtime_key: 'mail.compose',
    family: 'email',
    description: 'Recipient-specific mail voice, preview and unsent draft composition.',
    model_override: 'allowed',
    default_max_tokens: null,
  }),
  'email.triage': defineWorkload({
    key: 'email.triage',
    runtime_key: 'email_triage.step_b',
    family: 'email',
    description: 'Email triage model classification step.',
    model_override: 'allowed',
    default_max_tokens: 500,
    inherited_thinking: 'off',
  }),
  'evidence_research.planning': defineWorkload({
    key: 'evidence_research.planning',
    runtime_key: 'evidence_research',
    family: 'toolbroker',
    description: 'Evidence Research semantic retrieval planning.',
    model_override: 'forbidden',
    default_max_tokens: null,
    completion_timeout_ms: null,
    inherited_thinking: 'off',
  }),
  'evidence_research.frontier': defineWorkload({
    key: 'evidence_research.frontier',
    runtime_key: 'evidence_research',
    family: 'toolbroker',
    description: 'Evidence-derived frontier discovery.',
    model_override: 'forbidden',
    default_max_tokens: null,
    completion_timeout_ms: null,
    inherited_thinking: 'off',
  }),
  'evidence_research.evaluation': defineWorkload({
    key: 'evidence_research.evaluation',
    runtime_key: 'evidence_research',
    family: 'toolbroker',
    description: 'Evidence relevance and claim evaluation.',
    model_override: 'forbidden',
    default_max_tokens: null,
    completion_timeout_ms: null,
    inherited_thinking: 'off',
  }),
  'evidence_research.reduction': defineWorkload({
    key: 'evidence_research.reduction',
    runtime_key: 'evidence_research',
    family: 'toolbroker',
    description: 'Evidence dossier reduction.',
    model_override: 'forbidden',
    default_max_tokens: null,
    completion_timeout_ms: null,
    inherited_thinking: 'off',
  }),
  'evidence_research.synthesis': defineWorkload({
    key: 'evidence_research.synthesis',
    runtime_key: 'evidence_research',
    family: 'toolbroker',
    description: 'Evidence-backed user answer synthesis.',
    model_override: 'forbidden',
    default_max_tokens: null,
    completion_timeout_ms: null,
    inherited_thinking: 'off',
  }),
  'evidence_research.review': defineWorkload({
    key: 'evidence_research.review',
    runtime_key: 'evidence_research',
    family: 'toolbroker',
    description: 'Independent Evidence Research answer review.',
    model_override: 'forbidden',
    default_max_tokens: null,
    completion_timeout_ms: null,
    inherited_thinking: 'off',
  }),
  'knowledge.generation': defineWorkload({
    key: 'knowledge.generation',
    runtime_key: 'knowledge.generation',
    family: 'knowledge',
    description: 'Knowledge extraction and generation.',
    model_override: 'allowed',
    default_max_tokens: null,
    thinking_locked: 'off',
  }),
  // Promoted out of AI_WORKLOAD_RESERVATIONS on 2026-08-29 (AU6 object wiki, design doc
  // docs/atomic-units/au-llm-wiki-e2e-design-2026-08-28.md section C). Mirrors knowledge.generation:
  // the flash tier, JSON object output, the server validates every field. `wiki_edit` stays reserved.
  'semantic_memory.wiki_projection': defineWorkload({
    key: 'semantic_memory.wiki_projection',
    runtime_key: 'semantic_memory.wiki_projection',
    family: 'knowledge',
    description: 'Evidence-bound object wiki page generation over Atomic Units.',
    model_override: 'allowed',
    default_max_tokens: 4_096,
    // Undeclared, the provider dispatcher applied its shared 120 s default to every page call.
    // Calibration: see WIKI_MODEL_TIMEOUT_MS in ObjectWikiProjectionRuntime.
    completion_timeout_ms: 600_000,
  }),
  'hat.discovery': defineWorkload({
    key: 'hat.discovery',
    runtime_key: 'hat.discovery',
    family: 'agent',
    description: 'Hat discovery model assistance.',
    model_override: 'forbidden',
    default_max_tokens: null,
  }),
  'hat.context_hub': defineWorkload({
    key: 'hat.context_hub',
    runtime_key: 'hat.context_hub',
    family: 'agent',
    description: 'Hat context-hub summarization and relationship assistance.',
    model_override: 'allowed',
    default_max_tokens: null,
  }),
  'hat.mail_suggestion': defineWorkload({
    key: 'hat.mail_suggestion',
    runtime_key: 'hat.mail_suggestion',
    family: 'email',
    description: 'Hat-scoped email suggestion generation.',
    model_override: 'forbidden',
    default_max_tokens: null,
  }),
  'notes.ai_action': defineWorkload({
    key: 'notes.ai_action',
    runtime_key: 'notes.ai_action',
    family: 'knowledge',
    description: 'User-triggered note AI actions.',
    model_override: 'forbidden',
    default_max_tokens: null,
  }),
  'prepared.embedding.chunk': defineWorkload({
    key: 'prepared.embedding.chunk',
    runtime_key: 'prepared.embedding.chunk',
    family: 'prepared_work',
    description: 'Prepared-work document chunk embedding.',
    model_override: 'forbidden',
    default_max_tokens: null,
  }),
  'prepared.embedding.query': defineWorkload({
    key: 'prepared.embedding.query',
    runtime_key: 'prepared.embedding.query',
    family: 'prepared_work',
    description: 'Prepared-work query embedding.',
    model_override: 'forbidden',
    default_max_tokens: null,
  }),
  'prepared_metadata.agentic_enrichment': defineWorkload({
    key: 'prepared_metadata.agentic_enrichment',
    runtime_key: 'prepared_metadata.agentic_enrichment',
    family: 'prepared_work',
    description: 'Prepared metadata prompt and agentic enrichment.',
    model_override: 'allowed',
    default_max_tokens: null,
  }),
  'prepared_metadata.object_prompt': defineWorkload({
    key: 'prepared_metadata.object_prompt',
    runtime_key: 'prepared_metadata.agentic_enrichment',
    family: 'prepared_work',
    description: 'Versioned prepared-metadata object prompt execution.',
    model_override: 'allowed',
    default_max_tokens: null,
  }),
  'prepared_metadata.prompt_runtime': defineWorkload({
    key: 'prepared_metadata.prompt_runtime',
    runtime_key: 'prepared_metadata.agentic_enrichment',
    family: 'prepared_work',
    description: 'Prepared-metadata prompt runtime.',
    model_override: 'allowed',
    default_max_tokens: null,
  }),
  'telegram.conversation': defineWorkload({
    key: 'telegram.conversation',
    runtime_key: 'telegram.conversation',
    family: 'chat',
    description: 'Conversational Telegram integration replies.',
    model_override: 'forbidden',
    default_max_tokens: null,
  }),
  'toolbroker.opportunity_query_planning': defineWorkload({
    key: 'toolbroker.opportunity_query_planning',
    runtime_key: 'toolbroker.opportunity_query_planning',
    family: 'toolbroker',
    description: 'Opportunity research query planning.',
    model_override: 'forbidden',
    default_max_tokens: null,
    inherited_thinking: 'off',
  }),
  'toolbroker.opportunity_semantic_review': defineWorkload({
    key: 'toolbroker.opportunity_semantic_review',
    runtime_key: 'toolbroker.opportunity_semantic_review',
    family: 'toolbroker',
    description: 'Opportunity research semantic review.',
    model_override: 'forbidden',
    default_max_tokens: null,
    inherited_thinking: 'off',
  }),
  'youtube.analysis': defineWorkload({
    key: 'youtube.analysis',
    runtime_key: 'youtube.analysis',
    family: 'toolbroker',
    description: 'Source-grounded YouTube transcript analysis and synthesis.',
    model_override: 'forbidden',
    default_max_tokens: null,
  }),
  'uconnector.setup_assistant': defineWorkload({
    key: 'uconnector.setup_assistant',
    runtime_key: 'uconnector.setup_assistant',
    family: 'uconnector',
    description: 'Universal Connector setup assistant.',
    model_override: 'forbidden',
    default_max_tokens: null,
  }),
} as const satisfies Record<string, AIWorkloadDefinition>

export type AIWorkloadKey = keyof typeof AI_WORKLOAD_CATALOG

export class UnknownAIWorkloadError extends Error {
  readonly code = 'UNKNOWN_AI_WORKLOAD'

  constructor(readonly workload: string) {
    super(`Unknown AI workload: ${workload}`)
    this.name = 'UnknownAIWorkloadError'
  }
}

export function isAIWorkloadKey(value: string): value is AIWorkloadKey {
  return Object.prototype.hasOwnProperty.call(AI_WORKLOAD_CATALOG, value)
}

export function assertAIWorkloadKey(value: string): asserts value is AIWorkloadKey {
  if (!isAIWorkloadKey(value)) throw new UnknownAIWorkloadError(value)
}

export function getAIWorkloadDefinition<TKey extends AIWorkloadKey>(
  workload: TKey
): (typeof AI_WORKLOAD_CATALOG)[TKey] {
  return AI_WORKLOAD_CATALOG[workload]
}

export function parseAIWorkloadKey(value: string): AIWorkloadKey {
  const normalized = value.trim()
  assertAIWorkloadKey(normalized)
  return normalized
}

/** Workload generation policy, never the shared capacity wait or crash-recovery lease TTL. */
export function aiWorkloadCompletionTimeoutMs(input: {
  workload: string | null
  runtimeKey: string
  lane: string
  defaultTimeoutMs: number
}): number | null {
  if (input.workload && isAIWorkloadKey(input.workload) && input.workload !== 'agent.execution') {
    const timeout = getAIWorkloadDefinition(input.workload).completion_timeout_ms
    return timeout === undefined ? input.defaultTimeoutMs : timeout
  }
  // Older canonical callers declare the runtime key rather than the named workload.
  if (input.lane === 'task' || input.lane === 'research') {
    return AI_WORKLOAD_CATALOG['agent.execution'].completion_timeout_ms ?? null
  }
  if (input.runtimeKey === 'canonical_agent.chat' && input.lane === 'chat' &&
      (!input.workload || input.workload === 'canonical_agent.chat' || input.workload === 'agent.execution')) {
    return AI_WORKLOAD_CATALOG['chat.primary'].completion_timeout_ms ?? null
  }
  if (input.workload === 'agent.execution' ||
      input.runtimeKey === 'canonical_agent.relationship_research') return null
  return input.defaultTimeoutMs
}

/** Only interactive Chat streams have a silence window; background work remains heartbeat-governed. */
export function aiWorkloadStreamSilenceMs(input: {
  workload: string | null
  runtimeKey: string
  lane: string
}): number | null {
  if (input.workload && isAIWorkloadKey(input.workload) && input.workload !== 'agent.execution') {
    return getAIWorkloadDefinition(input.workload).stream_silence_ms ?? null
  }
  if (input.runtimeKey === 'canonical_agent.chat' && input.lane === 'chat' &&
      (!input.workload || input.workload === 'canonical_agent.chat' || input.workload === 'agent.execution')) {
    return AI_WORKLOAD_CATALOG['chat.primary'].stream_silence_ms ?? null
  }
  return null
}
