import { markedAnswer } from './previousMarks'
// The model receives applicability and source status. The runtime keeps object addresses,
// immutable assessment receipts, source hashes and continuation handles for revalidation.
import type { ChatSourceKey } from '../../../db/operations/chatSource'
import type { readChatContinuity } from '../../../db/operations/chatContinuity'
import type { activeUserResponseInstructions } from '../../../services/atomic-units/KnowledgePreferenceService'
import type { FixedRuleReceipt } from '../../../services/chat/memory-pass/ChatMemoryPassReceipt'
import { viennaInstants } from '../runtime/knowledgePresentation'
import { literal, quoted } from './firstInputMarkdown'

type Preferences = ReturnType<typeof activeUserResponseInstructions>
type Constraint = {
  scope?: { type: string; id: string }
  candidate_only: boolean; authority?: string; speaker?: string; confirmation_line?: string
  exposure_state: string; observed_at: string; valid_from?: string; valid_until?: string
  value: { value?: string; fields?: { statement?: string; constraint?: string; value?: string } }
  fixed_rule?: FixedRuleReceipt
  assessment: { support_state: string; confirmation_state: string; limitations: string[] }
}
type Evidence = {
  status: string; complete: boolean; omitted_count: number; omissions: Record<string, number>
  origin_filtered: Record<string, number>; limitations: string[]; rules: Constraint[]
  factual_memory: { status: string; complete: boolean; negative_claims_allowed: boolean; read: string }
}

/** The day a statement was made. A bound keeps its clock, because a day alone would move it. */
function since(observed: string, from?: string | null, until?: string | null) {
  return [viennaInstants(observed).slice(0, 10), from && 'valid from ' + viennaInstants(from),
    until && 'valid until ' + viennaInstants(until)].filter(Boolean).join(', ')
}

type Preference = Preferences['preferences'][number]
const preferenceLine = (entry: Preference) => '- ' + since(entry.observed_at, null, entry.valid_until) + ', ' +
  entry.label_key.replace(/^user\./, '').replaceAll('_', ' ') + ': ' + quoted(entry.instruction)

export function preferenceSection(p: Preferences) {
  const { complete, omitted_count: omitted } = p.completeness
  const lines = [
    ...(p.preferences.length ? ['The owner’s own words from earlier chats, with date and kind. They override defaults and working notes. Safety, permissions and owner settings take precedence. An instruction about one document or task applied to that one.',
      ...p.preferences.map(preferenceLine)] : []),
    ...(p.weekly_priorities.items.length ? ['Weekly priorities. They only order valid suggestions.', ...p.weekly_priorities.items.map(preferenceLine)] : []),
    ...(!complete || omitted ? [(omitted ? omitted + ' more preferences are' : 'Part of the preferences is') +
      ' missing here. workspace_read domain knowledge, read_mode about_me has them.'] : []),
  ]
  return ['## Preferences', ...(lines.length ? lines : ['None stored.'])].join('\n')
}

// This notice only describes how correction links are read. It never means that a rule is missing.
const relationNotice = 'OWNER_CORRECTION_EVIDENCE_LINKS_ARE_PROVENANCE_NOT_SUPERSESSION'

/** What an assessment tells the reader about a statement. Writer bookkeeping says nothing about it. */
function reservations(limitations: string[]) {
  const contradictions = limitations.filter(item => item.startsWith('KNOWLEDGE_CONTRADICTION:')).length
  const bookkeeping = /^(?:OWNER_CORRECTION$|memory_write_judgment=|CHAT_RULE_SCOPE_REINTERPRETATION_V1:|KNOWLEDGE_CONTRADICTION:)/
  const other = limitations.filter(item => !bookkeeping.test(item))
  return [contradictions && 'contradicted by ' + contradictions + ' other stored statements',
    other.includes('POSSIBLY_OUTDATED') && 'possibly outdated',
    other.some(item => item !== 'POSSIBLY_OUTDATED') && 'not fully verified']
}

type Reader = Pick<ChatSourceKey, 'actorId' | 'threadId'>

/** One stored statement as the reader sees it, and whether it is a rule here, only a hint, or meant for another chat. */
function constraintLine(rule: Constraint, key: Reader) {
  const scope = rule.scope?.type === 'user' && rule.scope.id === key.actorId ? 'everywhere'
    : rule.scope?.type === 'chat_thread' && rule.scope.id === key.threadId ? 'in this chat' : rule.scope ? null : 'scope unknown'
  const fixed = !rule.candidate_only && rule.scope && rule.authority === 'fixed_owner_rule' && rule.exposure_state === 'active'
  const fields = rule.value.fields
  const wording = fields?.statement ?? fields?.constraint ?? fields?.value ?? rule.value.value ?? rule.fixed_rule?.wording
  if (typeof wording !== 'string') throw new Error('CHAT_START_CONSTRAINT_WORDING_UNAVAILABLE')
  const notes = [rule.fixed_rule && 'rule ' + rule.fixed_rule.rule_number, rule.speaker && 'said by ' + literal(rule.speaker),
    rule.confirmation_line && 'confirmation ' + literal(rule.confirmation_line),
    rule.exposure_state !== 'active' && rule.exposure_state.replaceAll('_', ' '),
    rule.assessment.support_state !== 'supported' && rule.assessment.support_state.replaceAll('_', ' '),
    ...reservations(rule.assessment.limitations)].filter(Boolean)
  const line = '- ' + since(rule.observed_at, rule.valid_from ?? rule.fixed_rule?.valid_from,
    rule.valid_until ?? rule.fixed_rule?.valid_until) + (scope ? ', ' + scope : '') + (notes.length ? ' (' + notes.join(', ') + ')' : '') +
    ': ' + quoted(wording)
  // A statement bound to another chat or object is no rule here, whatever its own state.
  return { line, wording, standing: !scope ? 'elsewhere' as const : fixed ? 'rule' as const : 'hint' as const }
}

/** A stored rule or preference of this start: its line, its words, and whether it applies here. A preference always does. */
export function storedRule(stored: string, key: Reader) {
  const entry = JSON.parse(stored) as Preference | Constraint
  if ('instruction' in entry) return { line: preferenceLine(entry), wording: entry.instruction, applies: true }
  const { line, wording, standing } = constraintLine(entry, key)
  return { line, wording, applies: standing === 'rule' }
}

const PREVIEW = 120

/** The one line that tells the reader what somebody else changed above while this answer was in the making. */
export function changedRulesNote(wordings: readonly string[]) {
  return 'New or changed above since you started on this message: ' + wordings.map(wording => {
    const words = wording.replace(/\s+/g, ' ')
    return literal(words.length > PREVIEW ? words.slice(0, PREVIEW) + '…' : words)
  }).join('; ') + '. Follow the lists above as they are now.'
}

export function constraintSection(e: Evidence, key: Reader) {
  const lines = e.rules.map(rule => constraintLine(rule, key))
  const [rules, open, elsewhere] = (['rule', 'hint', 'elsewhere'] as const)
    .map(standing => lines.filter(entry => entry.standing === standing).map(entry => entry.line)) as [string[], string[], string[]]
  const omitted = e.omitted_count
  const unread = omitted > 0 || Object.values(e.omissions).some(count => count > 0) ||
    e.limitations.some(item => item !== relationNotice) || (!e.complete && !e.limitations.length)
  const { planner = 0, test = 0, development = 0 } = e.origin_filtered
  const origins = [planner && planner + ' from planner chats', test && test + ' from test chats',
    development && development + ' about development'].filter(Boolean)
  return ['## Owner rules', ...(rules.length ? rules : ['None stored for this chat.']),
    ...(open.length ? ['Stored but unconfirmed. They are hints, not rules.', ...open] : []),
    ...(elsewhere.length ? ['Said in other chats. No rules here, at most hints.', ...elsewhere] : []),
    ...(origins.length ? ['Left out as not meant for this chat: ' + origins.join(', ') + '.'] : []),
    ...(unread ? [(omitted ? omitted + ' more rules' : 'Part of the rules') + ' could not be read. Say so if a rule matters for the answer.'] : []),
  ].join('\n')
}

/** The message before this one, in the user's own words. */
export const precedingRequest = (exchange: Awaited<ReturnType<typeof readChatContinuity>>) =>
  exchange?.request ? senderName(exchange.request.sender) + ' wrote:\n' + quoted(exchange.request.text, true) : ''

/** `withheld` says why an answer that exists is not shown. */
export function precedingExchange(exchange: Awaited<ReturnType<typeof readChatContinuity>>, withheld?: string, sourceDeleted = false) {
  if (!exchange) return '## Preceding exchange\nNone available.'
  const { answer } = exchange
  return ['## Preceding exchange',
    precedingRequest(exchange) || (exchange.unasked ? 'You wrote first, nobody had asked.' : 'The preceding message is not available.'),
    answer ? 'You answered:\n' + markedAnswer(quoted(answer.text, true), sourceDeleted)
      : withheld ? 'You answered, but that answer is no longer shown to you: ' + withheld + '. Do not guess its words. What it rested on and is still open to you stands below. Read again what you need.'
      : 'Your answer to it is not available.',
    ...(exchange.earlierTurnsUnread ? ['Earlier turns of this chat exist and are not shown. workspace_read domain chat, read_mode transcript, record_ref "this chat" reads them without a search.'] : []),
  ].join('\n')
}

/** Who wrote a message. A delegate speaks for the owner without being the owner. */
export function senderName(sender: string | null) {
  return sender === 'owner' ? 'The owner' : sender === 'owner_delegate' ? 'A delegate of the owner'
    : !sender || sender === 'unclassified' ? 'An unnamed sender' : 'Sender ' + literal(sender.replaceAll('_', ' '))
}
