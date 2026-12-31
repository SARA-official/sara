import { AI_WORKLOAD_CATALOG, isAIWorkloadKey, type AIWorkloadKey } from '../ai-runtime/workloads/catalog'
import type { AIWorkloadDefinition } from '../ai-runtime/workloads/types'
import type { FunctionDefinition } from '../services/ProcessCatalogService'

/**
 * Every piece of work that calls a model, on `/automations`.
 *
 * An entry whose `model_adjust` points at itself holds the model setting of its workload; any other
 * link names the entry that does. `modelWork.test.ts` fails when a catalog workload has neither.
 */
export const modelSettingHref = (entryId: string): string => `/automations?process=${entryId}`

/** Entry of the workspace default model, the setting behind every workload without its own. */
export const DEFAULT_MODEL_ENTRY_ID = 'model.default'
/** Not a catalog workload: tasks, routines and everything without a setting run on this binding. */
export const DEFAULT_MODEL_WORKLOAD = 'global.default'

/** Set in a card of its own on the same page (`TodayEditorialCard`), together with its schedule. */
export const MODEL_WORK_IN_OTHER_CARDS: readonly AIWorkloadKey[] = ['today.system_c']
/** Tests the model somebody picked in the provider settings; it has no model of its own to set. */
export const MODEL_WORK_WITHOUT_OWN_MODEL: readonly AIWorkloadKey[] = ['provider.model_probe']

type ModelWork = Omit<FunctionDefinition, 'workload' | 'model_adjust' | 'instruction'> & {
  workload: AIWorkloadKey | typeof DEFAULT_MODEL_WORKLOAD
}

const work = (definition: ModelWork): FunctionDefinition => ({
  ...definition,
  model_adjust: MODEL_WORK_WITHOUT_OWN_MODEL.includes(definition.workload as AIWorkloadKey)
    ? { mode: 'none' }
    : { mode: 'link', href: modelSettingHref(definition.id) },
  instruction: { source: 'code', adjust: { mode: 'code' } },
})

/** Work that had no entry before 2026-12-29. German and English names are the page's own texts. */
export const MODEL_WORK_DEFINITIONS: readonly FunctionDefinition[] = [
  work({
    id: DEFAULT_MODEL_ENTRY_ID, workload: DEFAULT_MODEL_WORKLOAD,
    label: 'Default model',
    purpose: 'Used by tasks, routines and every process without a model of its own.',
    defined_in: 'apps/core/src/ai-runtime/profiles/RuntimeProfileResolver.ts',
    trigger: { kind: null, detail: 'default_model' }, executor: { kind: 'caller' }, sources: null, writes: 'none',
  }),
  work({
    id: 'chat.companion', workload: 'chat.companion',
    label: 'Companion', purpose: 'Answers in the SARA panel beside a page. Follows the chat until it has its own model.',
    defined_in: 'apps/core/src/ai-runtime/profiles/companionProfile.ts',
    trigger: { kind: 'manual', detail: 'chat_message' }, executor: { kind: 'request' }, sources: null, writes: 'per_policy',
  }),
  work({
    id: 'chat.memory_pass', workload: 'chat.memory_pass',
    label: 'Work around an answer', purpose: 'Remembers after an answer, keeps notes on long readings and explains a stopped answer.',
    defined_in: 'apps/core/src/services/chat/memory-pass/ChatMemoryPassModel.ts',
    trigger: { kind: 'event', detail: 'chat_turn' }, executor: { kind: 'worker' }, sources: ['authorized_chat_context'], writes: 'direct',
  }),
  work({
    id: 'chat.utility', workload: 'chat.utility',
    label: 'Small chat helpers', purpose: 'Short work beside an answer: the understanding line, checks of a source claim, the Review Center prediction.',
    defined_in: 'apps/core/src/services/chat/chatSemanticMessages.ts',
    trigger: { kind: 'event', detail: 'chat_turn' }, executor: { kind: 'request' }, sources: ['authorized_chat_context'], writes: 'none',
  }),
  work({
    id: 'chat.title', workload: 'chat.title',
    label: 'Conversation titles', purpose: 'Names a conversation after its first answer.',
    defined_in: 'apps/core/src/services/chat/ChatThreadTitleService.ts',
    trigger: { kind: 'event', detail: 'chat_turn' }, executor: { kind: 'request' }, sources: ['authorized_chat_context'], writes: 'direct',
  }),
  work({
    id: 'chat.tool_intent_normalizer', workload: 'chat.tool_intent_normalizer',
    label: 'Judgments in the chat', purpose: 'Yes/no judgments beside an answer: does a tool fit the request, may a memory be stored.',
    defined_in: 'apps/core/src/ai-runtime/gateway/AIModelGateway.ts',
    trigger: { kind: 'event', detail: 'chat_turn' }, executor: { kind: 'request' }, sources: ['authorized_chat_context'], writes: 'none',
  }),
  work({
    id: 'toolbroker.opportunity_query_planning', workload: 'toolbroker.opportunity_query_planning',
    label: 'Opportunities in mail: search plan', purpose: 'Plans which mail to look for when you ask for opportunities.',
    defined_in: 'apps/core/src/services/retrieval/OpportunitySemanticReviewService.ts',
    trigger: { kind: 'event', detail: 'chat_or_tool' }, executor: { kind: 'request' }, sources: ['email'], writes: 'none',
  }),
  work({
    id: 'toolbroker.opportunity_semantic_review', workload: 'toolbroker.opportunity_semantic_review',
    label: 'Opportunities in mail: review', purpose: 'Reads the mail found and decides whether it holds an opportunity.',
    defined_in: 'apps/core/src/services/retrieval/OpportunitySemanticReviewService.ts',
    trigger: { kind: 'event', detail: 'chat_or_tool' }, executor: { kind: 'request' }, sources: ['email'], writes: 'none',
  }),
  work({
    id: 'email.index_classification', workload: 'email.index_classification',
    label: 'Mail index: noise or signal', purpose: 'Judges stored mail and names of contacts for the mail index.',
    defined_in: 'apps/core/src/services/email-index/EmailIndexClassifier.ts',
    trigger: { kind: 'heartbeat', detail: null }, executor: { kind: 'worker' }, sources: ['email', 'contact'], writes: 'direct',
  }),
  work({
    id: 'hat.mail_suggestion', workload: 'hat.mail_suggestion',
    label: 'Hats: suggestions from mail', purpose: 'Suggests a hat for mail that belongs together.',
    defined_in: 'apps/core/src/services/HatMailSuggestionService.ts',
    trigger: { kind: 'manual', detail: null }, executor: { kind: 'request' }, sources: ['email'], writes: 'proposes',
  }),
  work({
    id: 'hat.discovery', workload: 'hat.discovery',
    label: 'Hats: discovery', purpose: 'Finds roles in your mail and calendar that could become a hat.',
    defined_in: 'apps/core/src/services/HatDiscoveryService.ts',
    trigger: { kind: 'manual', detail: null }, executor: { kind: 'worker' }, sources: ['email', 'calendar'], writes: 'proposes',
  }),
  work({
    id: 'hat.context_hub', workload: 'hat.context_hub',
    label: 'Hats: mandate proposal', purpose: 'Drafts the mandate of a hat from its sources. The model chosen for one draft wins over this setting.',
    defined_in: 'apps/core/src/services/HatContextHubService.ts',
    trigger: { kind: 'manual', detail: null }, executor: { kind: 'request' }, sources: null, writes: 'proposes',
  }),
  work({
    id: 'notes.ai_action', workload: 'notes.ai_action',
    label: 'AI actions in notes', purpose: 'Rewrites, shortens or continues the text of a note when you ask for it.',
    defined_in: 'apps/core/src/routes/notes.ts',
    trigger: { kind: 'manual', detail: null }, executor: { kind: 'request' }, sources: ['note'], writes: 'none',
  }),
  work({
    id: 'telegram.conversation', workload: 'telegram.conversation',
    label: 'Telegram', purpose: 'Answers messages that arrive through Telegram.',
    defined_in: 'apps/core/src/routes/integrations-telegram.ts',
    trigger: { kind: 'event', detail: 'chat_message' }, executor: { kind: 'request' }, sources: null, writes: 'none',
  }),
  work({
    id: 'semantic_memory.wiki_projection', workload: 'semantic_memory.wiki_projection',
    label: 'Knowledge pages', purpose: 'Writes and checks the page about a person, a company, a project or you.',
    defined_in: 'apps/core/src/services/atomic-units/ObjectWikiProjectionRuntime.ts',
    trigger: { kind: 'event', detail: 'object_changed' }, executor: { kind: 'worker' }, sources: ['contact', 'company', 'email'], writes: 'direct',
  }),
  work({
    id: 'prepared_metadata.agentic_enrichment', workload: 'prepared_metadata.agentic_enrichment',
    label: 'Metadata of objects', purpose: 'Prepares short descriptions and labels of objects. A published prompt revision can name its own model.',
    defined_in: 'apps/core/src/services/prepared-metadata/PreparedMetadataPromptRuntimeService.ts',
    trigger: { kind: 'event', detail: 'object_changed' }, executor: { kind: 'worker' }, sources: null, writes: 'direct',
  }),
  work({
    id: 'prepared.embedding.chunk', workload: 'prepared.embedding.chunk',
    label: 'Embeddings of content', purpose: 'Turns stored text into vectors for the search.',
    defined_in: 'apps/core/src/services/prepared-work/PreparedEmbeddingService.ts',
    trigger: { kind: 'event', detail: 'object_changed' }, executor: { kind: 'worker' }, sources: null, writes: 'direct',
  }),
  work({
    id: 'prepared.embedding.query', workload: 'prepared.embedding.query',
    label: 'Embeddings of search queries', purpose: 'Turns a question into a vector. It must be the model that wrote the stored vectors.',
    defined_in: 'apps/core/src/services/prepared-work/PreparedEmbeddingService.ts',
    trigger: { kind: 'event', detail: 'chat_or_tool' }, executor: { kind: 'request' }, sources: null, writes: 'none',
  }),
  work({
    id: 'capability.reasoning', workload: 'capability.reasoning',
    label: 'Planning a new capability', purpose: 'Drafts the data plan of a capability SARA is asked to build.',
    defined_in: 'apps/core/src/capabilities/CapabilityReasoningService.ts',
    trigger: { kind: 'manual', detail: null }, executor: { kind: 'request' }, sources: null, writes: 'none',
  }),
  work({
    id: 'uconnector.setup_assistant', workload: 'uconnector.setup_assistant',
    label: 'Connector setup', purpose: 'Helps to set up a connection to another system.',
    defined_in: 'apps/core/src/services/uconnector/UniversalConnectorSetupAssistantService.ts',
    trigger: { kind: 'manual', detail: null }, executor: { kind: 'request' }, sources: null, writes: 'none',
  }),
  work({
    id: 'provider.model_probe', workload: 'provider.model_probe',
    label: 'Model probe', purpose: 'Checks what a model can do. It calls the model you test, so there is none to set here.',
    defined_in: 'apps/core/src/services/ApiKeyService.ts',
    trigger: { kind: 'manual', detail: null }, executor: { kind: 'request' }, sources: null, writes: 'none',
  }),
]

/** Reading order inside the page's existing group: the same kind of work stands together. */
const ORDER: readonly string[] = [
  DEFAULT_MODEL_ENTRY_ID,
  // Chat
  'chat', 'chat.companion', 'chat.memory_pass', 'chat.utility', 'chat.title', 'chat.tool_intent_normalizer', 'telegram.conversation', 'proactive',
  // Today
  'lagebild.hint_judgment', 'lagebild.hint_semantics',
  // AI employees and research
  'agent.task_work', 'agent.research_subprocess', 'evidence_research',
  'toolbroker.opportunity_query_planning', 'toolbroker.opportunity_semantic_review', 'company.setup',
  // Mail
  'mail.compose', 'mail.composer', 'email.triage_ai_step', 'email.index_classification',
  // Notes, recordings, documents
  'notes.ai_action', 'work.capture_triage', 'voice_input.transcription', 'audio.presentation', 'youtube.analysis', 'document.page_read',
  // Knowledge
  'knowledge.generation', 'semantic_memory.wiki_projection', 'prepared_metadata.agentic_enrichment',
  'prepared.embedding.chunk', 'prepared.embedding.query',
  // Hats
  'hat.discovery', 'hat.mail_suggestion', 'hat.context_hub',
  // Decisions and setup
  'review_center.prediction', 'capability.reasoning', 'uconnector.setup_assistant', 'provider.model_probe',
]

export function inReadingOrder(definitions: readonly FunctionDefinition[]): FunctionDefinition[] {
  const position = (id: string) => (ORDER.includes(id) ? ORDER.indexOf(id) : ORDER.length)
  return [...definitions].sort((left, right) => position(left.id) - position(right.id))
}

/** The stored setting a workload reads: a profile by its key, or the binding of its runtime key. */
export function workloadSettingKey(workload: AIWorkloadKey): string {
  const definition: AIWorkloadDefinition = AI_WORKLOAD_CATALOG[workload]
  return definition.setting_profile_key ?? definition.runtime_key
}

/** Catalog workloads whose setting nobody can reach from these entries. Must stay empty. */
export function modelWorkWithoutSetting(definitions: readonly FunctionDefinition[]): AIWorkloadKey[] {
  const keys = Object.keys(AI_WORKLOAD_CATALOG) as AIWorkloadKey[]
  const editable = new Set(
    definitions
      .filter((entry) => entry.model_adjust.mode === 'link' && entry.model_adjust.href === modelSettingHref(entry.id))
      .flatMap((entry) => (entry.workload && isAIWorkloadKey(entry.workload) ? [workloadSettingKey(entry.workload)] : []))
  )
  return keys.filter((key) =>
    !editable.has(workloadSettingKey(key)) &&
    !MODEL_WORK_IN_OTHER_CARDS.includes(key) && !MODEL_WORK_WITHOUT_OWN_MODEL.includes(key))
}
