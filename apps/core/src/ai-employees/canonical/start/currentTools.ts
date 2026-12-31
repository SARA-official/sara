// Expose SDK and direct reads from a single broker surface. The broker owns action grants.
// No search or write request is used to infer which operation to expose.
import type { Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import type { readChatSource } from '../../../db/operations/chatSource'
import { resolveOnboardingChatContext } from '../../../onboarding/onboardingChatContext'
import { onboardingToolOffered, sharedOnboardingUrls } from '../../../onboarding/onboardingChatRuntime'
import { admitProactiveSnapshot, proactiveToolAllowed, readProactiveBinding } from '../../../services/ProactivePolicy'
import type { NativeToolDefinition } from '../sources/types'
import { latestMailTool } from '../round/latestMail'
import { chatProgramTool } from '../sdk/chatProgram'
import { inChatWording } from './chatCatalogue'
import { workspaceReadShapes } from './workspaceReadShapes'
import { getCanonicalAgentChatToolSurface } from '../tools/surfaces/chat'
import { readChatToolSurface } from '../tools/surfaces/resolver'
import type { loadChatCapabilities } from '../sources/chat/capabilities'

const responsePolicy = [
  'Resolve workspace questions from authorized source data. Keep evidence, time, coverage and continuation information with results.',
  'Report missing, partial and denied data honestly. A deadline or incomplete result cannot prove absence.',
  'Never claim that a write or external action succeeded without its receipt. Sending mail requires the owner’s approval in the existing action flow.',
  'A schema is a contract, never a grant. The runtime verifies each operation against the current actor, source and permissions.',
]

/** The first wave of a combined question. The test parses it with the reader's own schema. */
export const directReadExample = { reads: [
  { domain: 'current_state', read_mode: 'changes_digest', answer_contract: 'list', stores: ['development'],
    date_range: { from: '2026-03-01T00:00:00+01:00', to: 'now' } },
  { domain: 'chat', read_mode: 'topic_search', answer_contract: 'research', question: 'What did we say about the fixes?' },
] }

// Reading comes first. With the program in front, whose text names sara.workspace_read, SARA took the read for
// part of it and worked nine rounds in programs. A tool without a place here follows at the end.
const order = ['workspace_read', 'mail_latest', 'chat_message_create', 'knowledge_remember', 'get_my_capabilities', 'execute', 'sara_code_mode']
const place = ({ name }: NativeToolDefinition) => order.includes(name) ? order.indexOf(name) : order.length

/** Chat resolves "now" to the current message time in every time window of a read. */
function acceptsNow(tool: NativeToolDefinition): NativeToolDefinition {
  return { ...tool, inputSchema: JSON.parse(JSON.stringify(tool.inputSchema), (_key, value) =>
    value?.format === 'date-time' ? { type: 'string', description: 'ISO time with offset, or "now".' } : value) }
}

const execute: NativeToolDefinition = {
  name: 'execute',
  description: 'Perform a named action using the exact contract returned by get_my_capabilities. Call offered native tools directly for reads and knowledge_remember.',
  inputSchema: { type: 'object', additionalProperties: false, required: ['operation', 'arguments'],
    properties: { operation: { type: 'string' }, arguments: { type: 'object', additionalProperties: true } } },
}

type Source = Awaited<ReturnType<typeof readChatSource>>
type Capabilities = Awaited<ReturnType<typeof loadChatCapabilities>>

export async function readCurrentToolScope(db: Kysely<Database>, source: Source) {
  const { tenantId, actorId: userId, threadId, turnId } = source.key
  const surface = await readChatToolSurface(db, tenantId, { chatTurnId: turnId, threadId, userId })
  const onboarding = await resolveOnboardingChatContext(db, { tenantId, userId }, threadId)
  const proactive = !onboarding && Boolean(await readProactiveBinding(db, tenantId, threadId, userId))
  return { surface, onboarding, proactive }
}

// Admission locks and pins the policy in its own transaction. A lost binding must
// never silently turn a Proactive conversation into an unrestricted chat.
export async function readCurrentTools(db: Kysely<Database>, source: Source, capabilities: Capabilities,
  scope: Awaited<ReturnType<typeof readCurrentToolScope>>) {
  const { tenantId, actorId: userId, threadId, turnId, messageId, sessionId } = source.key
  const { surface, onboarding } = scope
  if (scope.proactive && db.isTransaction) throw new Error('PROACTIVE_ADMISSION_REQUIRES_CONNECTION')
  const proactive = scope.proactive ? await admitProactiveSnapshot(db, {
    tenantId, threadId, userId, turnId, sessionId, sourceMessageId: messageId,
  }) : null
  if (scope.proactive && !proactive) throw new Error('PROACTIVE_ADMISSION_BINDING_REQUIRED')
  const catalog = getCanonicalAgentChatToolSurface(capabilities, tenantId, surface)
  const urls = onboarding ? sharedOnboardingUrls(source.content) : undefined
  const allowed = (name: string) => {
    if (onboarding) return onboardingToolOffered(name, urls)
    if (name === 'memory_commit') return false
    return !proactive || proactiveToolAllowed(name, proactive, proactive)
  }
  const authorizedTools = catalog.tools.filter(tool => allowed(tool.name))
  const toolNames = authorizedTools.map(tool => tool.name)
  const sdk = !onboarding && !proactive ? chatProgramTool(toolNames) : null
  const registered: NativeToolDefinition[] = sdk ? [sdk] : []
  const direct = new Set(['workspace_read', 'get_my_capabilities', 'knowledge_remember', 'chat_message_create'])
  for (const tool of authorizedTools) {
    if (!onboarding && !direct.has(tool.name)) continue
    registered.push(tool.name === 'workspace_read' ? acceptsNow(tool) : tool)
  }
  if (!onboarding && !proactive && toolNames.includes('workspace_read')) registered.push(latestMailTool)
  if (!onboarding && toolNames.includes('get_my_capabilities')) registered.push(execute)
  // Every round carries this list. The registry texts serve all task types and are twice as long.
  const wireTools = onboarding ? registered : registered.sort((a, b) => place(a) - place(b)).map(tool => inChatWording(tool, workspaceReadShapes()))
  const policy = [...responsePolicy]
  if (sdk) policy.push(
    'Use the full selected answer when supplied. An unavailable selection cannot be replaced by a guess. When reviewing an answer, distinguish its wording and original evidence from later checks. A revalidated replaced entry supports its historical wording only. Distinguish it from the current version. Do not infer the earlier checking process from the answer. A pasted quote has no source binding. Attribute it only after a unique match, or state the ambiguity. For a missing original of another chat use a distinctive passage in chat topic_search, then its exact message path. Never reconstruct timestamps.',
    'Use numbered evidence for the claims it supports. Group further reads for missing facts, required original checks or requested coverage. Do not reopen an available original merely to cite it. Separate observed behavior, release reports and comparable timings. Use supplied measurements within their stated scope. The previous turn of this chat is measured under "Previous turn". For a missing measurement of another chat use chat run_summary on the specific completed answer, never broad text searches for missing timings. A checked but unavailable value is settled for that scope. Compare speed only for the same task, measurement boundary, data and quality. Unknowns stay unknown.',
    'Request all independent reads directly and together in one response, also for a combined question: one workspace_read with reads:[...]. For latest mail use mail_latest alone unless another fact is requested or the sender is ambiguous. All calls of one response that only read run together, also capability lookups, connected systems, web pages and programs. Up to four at the same time, more follow. A call that changes something runs alone, in the order given. Each has its own time limit and returns its own section: numbered source headings [n] with date and text, coverage, limits, and page next if more is available. Example: workspace_read(' + JSON.stringify(directReadExample) + '). Use Code Mode only when a read depends on the result of another, or to join, filter or calculate over results. With sync gaps qualify the first claim as latest visible imported mail. Search each intent once. What is new in the product or Harness: changes_digest alone, no knowledge search beside it. Other product and Harness questions: knowledge category "dev". Resume an incomplete search before rephrasing. Return original evidence with its coverage.',
  )
  return {
    surface, authorizedTools, gatedTools: catalog.gatedTools, toolNames, wireTools, onboarding, proactive,
    wireNames: wireTools.map(tool => tool.name),
    safetyAndEvidence: policy.join('\n'),
    currentGrantStatus: 'broker_recheck_required' as const,
    executionAuthorized: false as const,
  }
}
