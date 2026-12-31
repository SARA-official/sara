import { estimateTextTokensConservative } from '../../ai-employees/canonical/runtime/contextBudget'

/**
 * Context register and block classifier.
 *
 * The register documents, per call type, which blocks the real request carries: name,
 * source (file and function), trigger, format and whether the block is stable in the
 * provider cache. The classifier assigns every request part to one register block and
 * never drops a part: anything no rule matches is reported as `nicht zugeordnet` with
 * its bytes.
 */

export type ContextBlockFormat = 'text' | 'markdown' | 'json' | 'schema'

export type ContextLocation = 'system' | 'message' | 'tool'

export interface ContextBlockDefinition {
  /** File and function that build or insert the block. */
  source: string
  /** What makes the block appear. */
  trigger: string
  format: ContextBlockFormat
  /** True when the block belongs to the provider cache prefix. */
  stable: boolean
}

/** One definition per block name. Register rows and classifier share this vocabulary. */
export const BLOCK_CATALOG: Readonly<Record<string, ContextBlockDefinition>> = {
  'Werkzeugschemas': { source: 'ai-employees/canonical/tools/surfaces/resolver.ts: resolveToolSurface + runtime/toolSchemaProjection.ts: projectToolSchemas', trigger: 'jede Runde, je Chat eingefroren', format: 'schema', stable: true },
  'Systemprompt': { source: 'ai-employees/canonical/sources/chat/prompt.ts: buildChatSystemPrompt', trigger: 'jede Runde, je Chat eingefroren', format: 'text', stable: true },
  'Systemregeln': { source: 'services/today/SystemCPrompt.ts: SYSTEM_C_EDITORIAL_PROMPT', trigger: 'jeder Today-Lauf', format: 'text', stable: true },
  'Discovery': { source: 'ai-employees/canonical/sources/chat/prompt.ts: buildDiscoveryBlock', trigger: 'einmal je Turn', format: 'json', stable: false },
  'Gedächtnisblock': { source: 'ai-employees/canonical/sources/chat/chatMemoryModelView.ts: buildChatMemoryModelView', trigger: 'je Nutzernachricht ohne Werkzeug', format: 'markdown', stable: false },
  'Gedächtnis-Delta': { source: 'ai-employees/canonical/sources/chat/chatMemoryModelView.ts: buildChatMemoryModelView (mode delta)', trigger: 'je Nutzernachricht, wenn ein früherer Block im Verlauf steht', format: 'markdown', stable: false },
  'Aufgaben-Gedächtnis': { source: 'ai-employees/canonical/sources/task/adapter.ts: buildTaskMemoryBlock', trigger: 'je Aufgabenrunde', format: 'markdown', stable: false },
  'Aufgabenkontext': { source: 'ai-employees/canonical/sources/task/context.ts: buildTaskContext', trigger: 'je Aufgabenrunde', format: 'markdown', stable: false },
  'Werkzeugergebnisse': { source: 'ai-employees/canonical/runtime/toolResultBudget.ts: applyToolResultBudget', trigger: 'nur wenn das Modell ein Werkzeug ruft, bleibt im Verlauf', format: 'json', stable: false },
  'Artefakt-Lesedeckung': { source: 'ai-runtime/messages/messageConversion.ts: renderReadCoverage', trigger: 'jede Runde mit neuer Lesung', format: 'markdown', stable: false },
  'Eigene Werkzeugaufrufe': { source: 'ai-employees/canonical/runtime/loopPromptCompaction.ts: renderToolCallHistory', trigger: 'je Anfrage aus dem Verlauf', format: 'json', stable: false },
  'Denktext': { source: 'ai-runtime/adapters/shared.ts: projectReasoningContent', trigger: 'jede Runde für frühere Assistenten-Runden', format: 'text', stable: false },
  'Frühere Antworten und Nachrichten': { source: 'ai-employees/canonical/runtime/loopPromptCompaction.ts: compactTranscript', trigger: 'je Anfrage, ganzer Verlauf', format: 'text', stable: true },
  'Owner-Nachricht': { source: 'ai-employees/canonical/runtime/loopPromptCompaction.ts: renderCurrentOwnerMessage', trigger: 'je Anfrage', format: 'text', stable: false },
  'Owner-Feedback': { source: 'ai-employees/canonical/runtime/loopPromptCompaction.ts: renderOwnerFeedback', trigger: 'wenn der Owner eine Antwort bewertet', format: 'text', stable: false },
  'Vorlieben': { source: 'ai-employees/canonical/runtime/chatResponseInstructions.ts: renderActivePreferences', trigger: 'nach jedem Werkzeugergebnis neu', format: 'markdown', stable: false },
  'Lese-Diagnose': { source: 'ai-employees/canonical/runtime/loopPromptCompaction.ts: renderCompactionSkippedNotice', trigger: 'jede Werkzeugrunde', format: 'text', stable: false },
  'Laufzeit-Marker': { source: 'ai-employees/canonical/runtime/toolSchemaProjection.ts: renderLoadedCapabilities', trigger: 'jede Runde', format: 'json', stable: true },
  'Laufzeitkontext': { source: 'ai-employees/canonical/runtime/toolSchemaProjection.ts: renderRuntimeContext', trigger: 'je Runde, neu bei Änderung', format: 'json', stable: false },
  'Bilder und Anhänge': { source: 'ai-employees/canonical/runtime/loop.ts: freezeWireMessage (images)', trigger: 'nur bei einem Upload', format: 'json', stable: false },
  'Systemdiagnosen': { source: 'ai-employees/canonical/runtime/chatSourceAttachment.ts: chatReplyCitationContract', trigger: 'Zitierregel einmal je Lauf, Fehlerdiagnosen nur nach Fehlern', format: 'text', stable: false },
  'Verdichtete Vorgeschichte': { source: 'ai-employees/canonical/runtime/loopPromptCompaction.ts: summarizePriorEvidence', trigger: 'nach einer Verdichtung', format: 'text', stable: false },
  'Wecktext': { source: 'services/ProactiveWakeText.ts: buildProactiveWakeText', trigger: 'je Weckung, als Systemnachricht', format: 'markdown', stable: false },
  'Seitenkontext': { source: 'services/CompanionContextNotice.ts: buildCompanionContextNotice', trigger: 'vor jeder Companion-Nachricht', format: 'json', stable: false },
  'B-Übergaben': { source: 'services/CompanionContextNotice.ts: buildHandoverNotices', trigger: 'vor jeder Companion-Nachricht mit Übergaben', format: 'markdown', stable: false },
  'Durchgangskontext': { source: 'services/chat/memory-pass/ChatMemoryPassRequestBuilder.ts: buildMemoryPassRequest', trigger: 'je Gedächtnis-Durchgang', format: 'json', stable: false },
  'Turn-Delta': { source: 'services/chat/memory-pass/ChatMemoryPassRequestBuilder.ts: buildTurnDelta', trigger: 'je Gedächtnis-Durchgang', format: 'json', stable: false },
  'Anfrage-JSON': { source: 'ai-employees/canonical/sources/chat/chatSemanticMessages.ts: buildUtilityRequest', trigger: 'je Turn', format: 'json', stable: false },
  'Fragenkatalog': { source: 'services/chat/ChatPredecider.ts: buildPredeciderQuestions', trigger: 'je Turn vor dem Hauptaufruf', format: 'json', stable: false },
  'Zustand': { source: 'services/chat/ChatPredecider.ts: buildPredeciderState', trigger: 'je Turn vor dem Hauptaufruf', format: 'json', stable: false },
  'Quellen': { source: 'services/today/SystemCInput.ts: buildSystemCSources', trigger: 'je Today-Lauf', format: 'markdown', stable: false },
  'Wissen': { source: 'services/today/SystemCInput.ts: buildSystemCKnowledge', trigger: 'je Today-Lauf', format: 'markdown', stable: false },
  'Grenzen': { source: 'services/today/SystemCInput.ts: buildSystemCLimits', trigger: 'je Today-Lauf', format: 'markdown', stable: false },
  'Bewertungen': { source: 'services/today/SystemCInput.ts: buildSystemCJudgments', trigger: 'je Today-Lauf', format: 'json', stable: false },
  'Routinekontext': { source: 'ai-employees/canonical/sources/routine/adapter.ts: buildRoutineContext', trigger: 'je Routinenlauf', format: 'json', stable: false },
  'Empfängerstimme': { source: 'ai-employees/canonical/sources/mail-compose/compose.ts: composeRecipientVoiceBlock', trigger: 'je Mail-Entwurf', format: 'text', stable: false },
  'Mailinhalt': { source: 'ai-employees/canonical/sources/mail-compose/compose.ts: composeMailContextBlock', trigger: 'je Mail-Entwurf oder Mail-Composer', format: 'text', stable: false },
  'Korrekturauftrag': { source: 'ai-employees/canonical/sources/mail-compose/compose.ts: composeCorrectionRequest', trigger: 'nur beim Prüfen oder Reparieren', format: 'text', stable: false },
}

export const UNASSIGNED_BLOCK = 'nicht zugeordnet'

export interface ContextSystemBlock extends ContextBlockDefinition {
  block: string
}

export interface ContextSystem {
  id: string
  /** ai_provider_attempt.workload of this call type. */
  workload: string
  /** Source as recorded in ai_provider_attempt (runtime key, run type or lane). */
  source: string
  label: string
  blocks: ContextSystemBlock[]
}

function row(block: string, trigger?: string): ContextSystemBlock {
  const definition = BLOCK_CATALOG[block]
  if (!definition) throw new Error(`context block missing in BLOCK_CATALOG: ${block}`)
  return { block, ...definition, ...(trigger ? { trigger } : {}) }
}

/** One entry per call type of the offline context card (sections 2 to 8). */
export const CONTEXT_SYSTEMS: readonly ContextSystem[] = [
  { id: 'chat.main', workload: 'canonical_agent.chat', source: 'canonical_agent.chat', label: 'Chat-Hauptlauf, jede Runde', blocks: [
    row('Werkzeugschemas'), row('Systemprompt'), row('Discovery'), row('Gedächtnisblock'), row('Gedächtnis-Delta'),
    row('Werkzeugergebnisse'), row('Artefakt-Lesedeckung'), row('Eigene Werkzeugaufrufe'), row('Denktext'),
    row('Frühere Antworten und Nachrichten'), row('Owner-Nachricht'), row('Owner-Feedback'), row('Vorlieben'),
    row('Laufzeit-Marker'), row('Lese-Diagnose'), row('Laufzeitkontext'), row('Verdichtete Vorgeschichte'),
    row('Bilder und Anhänge'), row('Systemdiagnosen'),
  ] },
  { id: 'chat.followup', workload: 'canonical_agent.chat', source: 'canonical_agent.chat (run_type heartbeat)', label: 'Chat-Folgelauf nach Ereignis', blocks: [
    row('Werkzeugschemas'), row('Systemprompt'), row('Discovery'), row('Gedächtnis-Delta'), row('Werkzeugergebnisse'),
    row('Wecktext'), row('Artefakt-Lesedeckung'), row('Denktext'), row('Frühere Antworten und Nachrichten'),
  ] },
  { id: 'chat.companion', workload: 'chat.companion', source: 'canonical_agent.chat', label: 'A Companion', blocks: [
    row('Werkzeugschemas'), row('Systemprompt'), row('Discovery'), row('Seitenkontext'), row('B-Übergaben'),
    row('Gedächtnisblock'), row('Werkzeugergebnisse'), row('Frühere Antworten und Nachrichten'),
  ] },
  { id: 'chat.memory_pass', workload: 'chat.memory_pass', source: 'canonical_agent.chat', label: 'Gedächtnis-Durchgang', blocks: [
    row('Werkzeugschemas'), row('Systemprompt'), row('Durchgangskontext'), row('Turn-Delta'),
  ] },
  { id: 'chat.utility', workload: 'chat.utility', source: 'global.default', label: 'Verstehenszeile', blocks: [
    row('Systemprompt'), row('Anfrage-JSON'),
  ] },
  { id: 'chat.tool_intent_normalizer', workload: 'chat.tool_intent_normalizer', source: 'canonical_agent.tool_intent_normalizer', label: 'Jev-Vorentscheider und Lesefilter', blocks: [
    row('Fragenkatalog'), row('Zustand'),
  ] },
  { id: 'chat.memory_write_judgment', workload: 'chat.memory_write_judgment', source: 'canonical_agent.tool_intent_normalizer', label: 'Jev-Gedächtnisurteile', blocks: [
    row('Fragenkatalog'), row('Zustand'),
  ] },
  { id: 'chat.primary', workload: 'chat.primary', source: 'canonical_agent.chat', label: 'Schlanke Antwort', blocks: [
    row('Systemprompt'), row('Frühere Antworten und Nachrichten', 'Verlauf des Chats'),
  ] },
  { id: 'chat.title', workload: 'chat.title', source: 'chat.title', label: 'Titel', blocks: [
    row('Systemprompt'), row('Frühere Antworten und Nachrichten', 'Verlauf des Chats'),
  ] },
  { id: 'today.system_c', workload: 'today.system_c', source: 'today.system_c', label: 'C Today-Aufbereitung', blocks: [
    row('Systemregeln'), row('Quellen'), row('Wissen'), row('Grenzen'), row('Bewertungen'),
  ] },
  { id: 'task', workload: 'global.default', source: 'global.default', label: 'Aufgabenläufe', blocks: [
    row('Werkzeugschemas'), row('Systemprompt'), row('Aufgabenkontext'), row('Aufgaben-Gedächtnis'),
    row('Werkzeugergebnisse', 'nur wenn das Modell ein Werkzeug ruft'),
  ] },
  { id: 'routine', workload: 'global.default', source: 'global.default (lane routine)', label: 'Routinen', blocks: [
    row('Werkzeugschemas'), row('Systemprompt'), row('Routinekontext'), row('Werkzeugergebnisse'),
  ] },
  { id: 'mail.compose', workload: 'mail.compose', source: 'mail.compose', label: 'Mail-Entwurf', blocks: [
    row('Systemprompt'), row('Anfrage-JSON'), row('Empfängerstimme'), row('Mailinhalt'), row('Korrekturauftrag'),
  ] },
  { id: 'mail.composer', workload: 'mail.composer', source: 'mail.composer', label: 'Mail-Composer', blocks: [
    row('Systemprompt'), row('Empfängerstimme'), row('Mailinhalt'), row('Korrekturauftrag'),
  ] },
  { id: 'b.wake', workload: 'canonical_agent.chat', source: 'canonical_agent.chat (proactive heartbeat)', label: 'B Wecklauf', blocks: [
    row('Werkzeugschemas'), row('Systemprompt'), row('Wecktext'), row('Werkzeugergebnisse'), row('Denktext'),
    row('Frühere Antworten und Nachrichten'), row('Eigene Werkzeugaufrufe'), row('Artefakt-Lesedeckung'),
    row('Verdichtete Vorgeschichte'),
  ] },
  { id: 'b.system', workload: 'canonical_agent.chat', source: 'canonical_agent.chat (run_type system)', label: 'B Läufe system', blocks: [
    row('Werkzeugschemas'), row('Systemprompt'), row('Wecktext'), row('Werkzeugergebnisse'), row('Denktext'),
    row('Frühere Antworten und Nachrichten'), row('Eigene Werkzeugaufrufe'),
  ] },
]

export function findContextSystem(id: string): ContextSystem | undefined {
  return CONTEXT_SYSTEMS.find(system => system.id === id)
}

/** Ordered markers. The first match names the block; order matters for near-duplicates. */
const MARKERS: ReadonlyArray<{ marker: string; block: string }> = [
  { marker: 'SARA MEMORY for this task', block: 'Aufgaben-Gedächtnis' },
  { marker: 'SARA MEMORY, changes since the previous memory block', block: 'Gedächtnis-Delta' },
  { marker: 'SARA MEMORY', block: 'Gedächtnisblock' },
  { marker: '[BEGIN CURRENT OWNER MESSAGE', block: 'Owner-Nachricht' },
  { marker: '[OWNER FEEDBACK', block: 'Owner-Feedback' },
  { marker: '[RUNTIME WAKE CAUSE]', block: 'Wecktext' },
  { marker: '[SERVER TASK CONTEXT]', block: 'Aufgabenkontext' },
  { marker: '[System Summary of Prior Evidence]', block: 'Verdichtete Vorgeschichte' },
  { marker: 'READ COMPACTION SKIPPED', block: 'Lese-Diagnose' },
  { marker: 'Read coverage (server metadata', block: 'Artefakt-Lesedeckung' },
  { marker: 'Native workspace reply citations', block: 'Systemdiagnosen' },
  { marker: '"loaded_capabilities"', block: 'Laufzeit-Marker' },
  { marker: 'Active preferences', block: 'Vorlieben' },
  { marker: 'COMPANION CONTEXT', block: 'Seitenkontext' },
  { marker: 'B HANDOVERS', block: 'B-Übergaben' },
  { marker: 'memory_pass_delta', block: 'Turn-Delta' },
  { marker: '"memory_pass"', block: 'Durchgangskontext' },
  { marker: 'Recipient voice and author identity', block: 'Empfängerstimme' },
  { marker: 'Complete authorized mail context', block: 'Mailinhalt' },
  { marker: 'Current draft:', block: 'Mailinhalt' },
  { marker: 'Canonical correction request', block: 'Korrekturauftrag' },
  { marker: 'Current authenticated owner instruction', block: 'Anfrage-JSON' },
  { marker: 'Owner writing rules', block: 'Systemprompt' },
  { marker: 'Owner adaptation prompt', block: 'Systemprompt' },
  { marker: 'Routine context', block: 'Routinekontext' },
  { marker: 'QUESTION CATALOGUE', block: 'Fragenkatalog' },
  { marker: '"state"', block: 'Zustand' },
  { marker: '"quote"', block: 'Zustand' },
  { marker: 'You are System C', block: 'Systemregeln' },
  { marker: '## Quellen', block: 'Quellen' },
  { marker: '## Wissen', block: 'Wissen' },
  { marker: '## Grenzen', block: 'Grenzen' },
  { marker: '## Bewertungen', block: 'Bewertungen' },
  { marker: '### [', block: 'Quellen' },
]

const byteLength = (value: string) => Buffer.byteLength(value, 'utf8')

function markerBlock(content: string): string | null {
  for (const entry of MARKERS) if (content.includes(entry.marker)) return entry.block
  return null
}

/** Flatten a message content (string or provider part array) for marker inspection. */
function contentText(value: unknown): string {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) return value.map(part => {
    if (typeof part === 'string') return part
    const entry = part !== null && typeof part === 'object' ? part as Record<string, unknown> : {}
    return typeof entry.text === 'string' ? entry.text : JSON.stringify(entry)
  }).join('\n')
  if (value === undefined || value === null) return ''
  return JSON.stringify(value)
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

interface RawUnit {
  block: string
  bytes: number
  content: string
  location: ContextLocation
  messageIndex: number | null
}

function unitForContent(content: string, role: string | null, location: ContextLocation, messageIndex: number | null, reasoning: string | null): RawUnit {
  const marked = markerBlock(content)
  let block = marked
  if (!block) {
    if (location === 'tool' || role === 'tool') block = 'Werkzeugergebnisse'
    else if (role === 'system' || role === 'developer') block = 'Systemprompt'
    else if (role === 'assistant') block = reasoning ? 'Denktext' : 'Frühere Antworten und Nachrichten'
    else if (role === 'user') {
      const trimmed = content.trimStart()
      block = trimmed.startsWith('{') || trimmed.startsWith('[') ? 'Anfrage-JSON' : 'Frühere Antworten und Nachrichten'
    } else block = UNASSIGNED_BLOCK
  }
  return { block, bytes: byteLength(content), content, location, messageIndex }
}

/** Split a markdown packet at its `## ` headings; every slice keeps its own bytes. */
function sectionUnits(content: string, role: string | null, location: ContextLocation, messageIndex: number | null): RawUnit[] | null {
  const lines = content.split('\n')
  const starts = lines.reduce<number[]>((indexes, line, index) => {
    if (line.startsWith('## ')) indexes.push(index)
    return indexes
  }, [])
  if (starts.length < 2) return null
  const slices: string[] = []
  const preamble = lines.slice(0, starts[0]).join('\n')
  for (const [index, start] of starts.entries()) {
    const end = starts[index + 1] ?? lines.length
    slices.push(lines.slice(start, end).join('\n'))
  }
  const units = slices.map(slice => unitForContent(slice, role, location, messageIndex, null))
  if (preamble.trim()) units.unshift(unitForContent(preamble, role, location, messageIndex, null))
  return units
}

function collectUnits(system: string | null | undefined, requestBody: string): RawUnit[] {
  let body: Record<string, unknown>
  try {
    const parsed: unknown = JSON.parse(requestBody)
    body = object(parsed) ?? {}
  } catch {
    return system ? [unitForContent(system, 'system', 'system', null, null)] : []
  }
  const units: RawUnit[] = []
  const systemValue = system ?? (body.system ?? body.instructions)
  if (systemValue !== undefined && systemValue !== null) {
    const raw = typeof systemValue === 'string' ? systemValue : JSON.stringify(systemValue)
    units.push(unitForContent(raw, 'system', 'system', null, null))
  }
  const messages = Array.isArray(body.messages) ? body.messages : Array.isArray(body.input) ? body.input : []
  for (const [index, message] of messages.entries()) {
    const entry = object(message)
    if (!entry) {
      units.push(unitForContent(contentText(message), null, 'message', index, null))
      continue
    }
    const role = typeof entry.role === 'string' ? entry.role : null
    const content = contentText(entry.content)
    const reasoning = typeof entry.reasoning_content === 'string' && entry.reasoning_content ? entry.reasoning_content : null
    const sections = canSplitSections(role) ? sectionUnits(content, role, 'message', index) : null
    if (sections) { units.push(...sections); continue }
    units.push(unitForContent(content, role, role === 'tool' ? 'tool' : 'message', index, reasoning))
    if (reasoning) units.push({ block: 'Denktext', bytes: byteLength(reasoning), content: reasoning, location: 'message', messageIndex: index })
    if (Array.isArray(entry.images) && entry.images.length > 0) {
      const carriers = JSON.stringify(entry.images)
      units.push({ block: 'Bilder und Anhänge', bytes: byteLength(carriers), content: carriers, location: 'message', messageIndex: index })
    }
  }
  const tools = Array.isArray(body.tools) ? body.tools : []
  for (const tool of tools) {
    const raw = JSON.stringify(tool)
    units.push({ block: 'Werkzeugschemas', bytes: byteLength(raw), content: raw, location: 'tool', messageIndex: null })
  }
  return units
}

function canSplitSections(role: string | null): boolean {
  return role === 'user' || role === 'system' || role === 'developer'
}

export interface ContextUnit {
  block: string
  bytes: number
  tokens: number
  /** Ordinal position of the part in the request. */
  position: number
  stable: boolean
  format: ContextBlockFormat
  location: ContextLocation
  message_index: number | null
}

export interface ContextBlockUsage {
  block: string
  source: string | null
  trigger: string | null
  format: ContextBlockFormat
  stable: boolean
  bytes: number
  tokens: number
  /** Position of the first part of this block. */
  position: number
}

export interface ContextClassification {
  /** Aggregated per block name, first appearance order, always includes `nicht zugeordnet` when any byte is unassigned. */
  blocks: ContextBlockUsage[]
  /** One entry per request part, never dropped. */
  units: ContextUnit[]
  covered_bytes: number
  unassigned_bytes: number
}

function definitionOf(block: string): ContextBlockDefinition {
  return BLOCK_CATALOG[block] ?? { source: '', trigger: '', format: 'text', stable: false }
}

/**
 * Assign every system part, message and tool schema of one request to a context block.
 * Bytes are the content bytes of the part; tokens use the conservative estimator.
 */
export function classifyContextBlocks(system: string | null | undefined, requestBody: string): ContextClassification {
  const rawUnits = collectUnits(system, requestBody)
  const units: ContextUnit[] = rawUnits.map((unit, position) => {
    const definition = definitionOf(unit.block)
    return {
      block: unit.block, bytes: unit.bytes, tokens: estimateTextTokensConservative(unit.content),
      position, stable: definition.stable, format: definition.format,
      location: unit.location, message_index: unit.messageIndex,
    }
  })
  const aggregated = new Map<string, ContextBlockUsage>()
  for (const unit of units) {
    const definition = definitionOf(unit.block)
    const existing = aggregated.get(unit.block)
    if (existing) {
      existing.bytes += unit.bytes
      existing.tokens += unit.tokens
      continue
    }
    aggregated.set(unit.block, { block: unit.block, source: definition.source || null,
      trigger: definition.trigger || null, format: definition.format, stable: definition.stable,
      bytes: unit.bytes, tokens: unit.tokens, position: unit.position })
  }
  const covered = units.filter(unit => unit.block !== UNASSIGNED_BLOCK).reduce((sum, unit) => sum + unit.bytes, 0)
  const unassigned = units.filter(unit => unit.block === UNASSIGNED_BLOCK).reduce((sum, unit) => sum + unit.bytes, 0)
  return { blocks: [...aggregated.values()], units, covered_bytes: covered, unassigned_bytes: unassigned }
}
