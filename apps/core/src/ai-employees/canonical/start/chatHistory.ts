import { answerServerNotes } from '../../../services/chat/chatSemanticMessages'
import { literal } from './firstInputMarkdown'
import type { BesideSnapshot } from '../../../db/operations/chatMemoryInstructions'
import { DISCLOSURE_PLAN } from '../../../db/operations/chatDisclosureRows'
import { onConnectionWithPlan } from '../../../config/tenant-context-pool'
import { removedLines } from '../runtime/chatCompactionLookup'
import { readContractWords, withoutTakenArguments } from '../runtime/withdrawnHistory'
import { readInDatabaseTransaction } from '../../../config/database-query-access'
import { historySteps, replayTurns, type HistorySteps } from './historySteps'
// The chat so far, as turns of the conversation: messages, replies and explicit gaps in order. A later
// request repeats these turns unchanged and only appends, so the provider can keep them in its cache. What a turn knows
// about its moment stands after them, in the current message. No tool returns this chat again.
import type { Kysely, Transaction } from 'kysely'
import type { ChatMessage } from '../../../ai-runtime/messages/chatTurnTypes'
import type { Database } from '../../../config/database'
import { heldHistory, readChatHistory, type ChatHistoryRow, type HeldHistory, type StoredConversation } from '../../../db/operations/chatHistory'
import type { ChatSourceKey } from '../../../db/operations/chatSource'
import { recordMoment } from '../runtime/knowledgePresentation'
import { senderName } from './instructionMarkdown'
import { disclosureReader } from '../../../db/operations/chatSource'
import { canStand, knownSources, standsAsProved, type KnownSources, type SourceDecision } from './carriedProof'
import { lostWord, readKeptConversation, stepsToAsk, type SentConversation } from './sentConversation'
import type { Original } from '../runtime/compactedTurns'
import { membershipRole } from './previousReader'
import type { HistoryProof } from './previousEvidence'
import { adoptProof, collectHistoryProof, collectingSourceDeleted, markedAnswer, noteKnownAnswers, takeOverAnswers, unmarkSources } from './previousMarks'
import { unansweredLines } from './sinceAnswer'

const CLOSED_QUESTION = 'Message withheld. It is not shown to you: deleted or closed to AI. Do not guess its words.'
// What the server says about an answer, for good. Why an answer closed can change its wording from turn to turn and stands with the current message.
const CLOSED_ANSWER = '[Your answer to the message above is not shown to you: it was deleted, is closed to AI, or rests on something that may no longer be read. Do not guess its words.]'
const CLOSED_PARTIAL = '[The user was shown a text of yours for the message above, whose turn ended before your answer. Its words are withheld from you, do not guess them.]'
const PARTIAL = '[Your answer above is incomplete: its turn ended before it was finished. It is only the part written until then.]'
// Conversations sent before 2027-01-01 had the words of the server in turns of the assistant. What was sent so is written so again.
const SENT = { closed: '[Your answer stood here. It is not shown to you: it was deleted, is closed to AI, or rests on something that may no longer be read. Do not guess its words.]',
  closedPartial: '[Partial answer interrupted, not shown.]', partial: '[Partial answer, interrupted]\n', selected: '[Selected answer]\n',
  unanswered: '[No separate answer of yours to the message above.]' }

const took = (ms: number) => ms < 60_000 ? (ms / 1000).toFixed(1) + ' s' : Math.floor(ms / 60_000) + ' min ' + Math.round(ms % 60_000 / 1000) + ' s'

/**
 * `lines` says why a message got no answer. `closed` are the answers somebody's check refused: the joint check, and for the
 * preceding and the selected answer also their own. A check can only close. A turn of the assistant holds her own words and
 * calls only. What the server says about an exchange stands at the beginning of the next turn of the user, before the line
 * that every such turn has: when the message was written, when it was answered and how long that took. What is still to say
 * after the last row is left in `state.pending`, for the current message.
 */
export function chatTurns(rows: readonly ChatHistoryRow[], lines: ReadonlyMap<string, string>, closed: ReadonlySet<string>, selected?: string,
  render: (text: string) => string = text => text, deleted: ReadonlySet<string> = new Set(), steps?: HistorySteps, positions?: Map<string, number>,
  state: { intact?: boolean; pending?: string[] } = {}): ChatMessage[] {
  const sent = (steps as { sent?: SentConversation } | undefined)?.sent, before = sent?.rows.length ?? 0
  const replay = steps && replayTurns(steps, closed, before ? rows.slice(before) : rows, sent?.intact)
  // What was sent before goes on unchanged.
  const turns: ChatMessage[] = [...sent?.turns ?? []]
  for (const [question, at] of sent?.positions ?? []) positions?.set(question, at)
  const pending: string[] = [...sent?.pending ?? []]
  // For every row: did the request that first showed what stands before it still write in the former way?
  const former: boolean[] = new Array(rows.length + 1).fill(false)
  for (let i = rows.length - 1; i >= 0; i--) {
    const own = rows[i]!.role === 'user' ? steps?.views?.turns.get(rows[i]!.id)?.sent : undefined
    former[i] = own ? !own.front : former[i + 1]!
  }
  const add = (role: 'user' | 'assistant', content: string, filled?: boolean) => {
    const last = turns.at(-1)
    if (role === 'assistant' && last?.role === role) last.content += '\n\n' + content
    else {
      if (filled && last?.role === role) turns.push({ role: 'assistant', content: SENT.unanswered })
      turns.push({ role, content })
    }
  }
  const moment = (row: ChatHistoryRow) => recordMoment(row.at.toISOString())!
  rows.forEach((row, index) => {
    if (index < before) return
    const gap = !row.open || closed.has(row.id)
    if (row.role === 'assistant') {
      // Every model wants the user to speak first. A greeting has no question.
      if (!turns.length) add('user', '[This chat began with your message of ' + moment(row) + '.]')
      const words = () => markedAnswer(render(row.content || '(no text)'), deleted.has(row.id))
      if (former[index + 1]) {
        const marker = row.id === selected && !steps?.views?.turns.size ? SENT.selected : ''
        add('assistant', gap ? row.partial ? SENT.closedPartial : SENT.closed : (row.partial ? SENT.partial : '') + marker + words())
        return
      }
      if (gap) { pending.push(row.partial ? CLOSED_PARTIAL : CLOSED_ANSWER); return }
      const topic = row.said?.proactive_topic_title
      if (topic) add('user', '[' + moment(row) + ': your background work on ' + literal(topic) + ' sent the following message. Nobody asked for it here.]')
      if (row.content) add('assistant', words())
      if (row.partial) pending.push(PARTIAL)
      const notes = answerServerNotes(row.said ?? {}, 'en')
      if (notes.length) pending.push(unmarkSources('[About your answer above, the server told the user: ' + notes.join(' ') + ']'))
      return
    }
    const next = rows[index + 1]
    const header = '[' + moment(row) + (next?.role === 'assistant' ? (next.partial ? ' · interrupted ' : ' · answered ') + moment(next) +
      (next.tookMs == null ? '' : ' after ' + took(next.tookMs)) : '') +
      (!gap && row.sender && row.sender !== 'owner' && row.sender !== 'unclassified' ? ' · ' + senderName(row.sender) + ', not the owner' : '') +
      (!gap && row.feedback ? ' · feedback click, not typed' : '') +
      (!gap && row.attachments ? ' · attachments: ' + row.attachments + ', see files by send time' : '') +
      (gap ? ' · ' + CLOSED_QUESTION : '') + ']'
    const fallback = unmarkSources(header + (gap || !row.content ? '' : '\n' + row.content))
    const [first, ...more] = !gap && replay ? replay(row, fallback) : [{ role: 'user' as const, content: fallback }]
    add('user', [...pending.splice(0), first!.content].join('\n\n'), former[index])
    positions?.set(row.id, turns.length - 1)
    turns.push(...more)
    const line = lines.get(row.id)
    if (!line || gap) return
    if (former[index + 1]) add('assistant', unmarkSources('[' + line + ']'))
    else pending.push(unmarkSources('[' + line + ']'))
  })
  state.intact = replay ? replay.intact() : !closed.size && rows.every(row => row.open)
  state.pending = pending
  return turns
}

/** What the database says about the chat so far. It needs nothing of the rest of the start and can run beside it. */
export async function readChatHistoryParts(db: Kysely<Database>, key: ChatSourceKey, beside?: BesideSnapshot, held = heldHistory(),
  /** True builds the conversation from its stored steps, also when it could be taken over as it was sent. */
  whole = false) {
  const reader = disclosureReader(key) ? await membershipRole(db, key.tenantId, key.actorId) : undefined
  const sent = reader ? await readKeptConversation(db, key) : undefined
  const stored: StoredConversation = { steps: [], checkpoints: [], held }
  let known: KnownSources | undefined
  if (sent && !whole && canStand(key, reader, sent.proof)) {
    // The new exchange does not wait for the comparison of what stood before it. It is read as if everything still stood,
    // and used only when the comparison finds exactly that: then no decision it took over has changed.
    const comparing = await onConnectionWithPlan(DISCLOSURE_PLAN, undefined, () => beside?.(tx => knownSources(tx, key, reader, sent.proof)))
    const exchange = () => collectHistoryProof(async () => {
      const next = await readChatHistory(db, key, true, stored, { since: sent.proof.message })
      return next.length && next[0]!.role === 'user' ? { next, parts: await readExchanges(db, key, next, stored, held, standsAsProved(sent.proof), beside, sent) } : undefined
    })
    const read = comparing && await exchange().then(value => ({ value }), (error: unknown) => ({ error }))
    known = comparing ? (await comparing.take())?.value ?? await knownSources(db, key, reader, sent.proof) : await knownSources(db, key, reader, sent.proof)
    const asked = known && stepsToAsk(sent, known)
    if (asked && (!asked.length || await stillSame(db, key, sent, asked, known!))) {
      const found = read ?? { value: await exchange() }
      if ('error' in found) throw found.error
      if (found.value.value) {
        const { next, parts } = found.value.value
        // A withdrawal in the new exchange also decides what the older calls may still show.
        const refused = new Set(parts.refused.map(ref => ref.slice('chat_message:'.length))), closed = new Set(sent.closed)
        for (const id of stoppedClosed(parts.rows, parts.originals, refused)) refused.add(id)
        const same = sent.rows.every(row => refused.has(row.id) === closed.has(row.id)) &&
          sent.rows.every(row => parts.sourceDeleted.has(row.id) === sent.deleted.has(row.id))
        // Words of a result that is withheld in the new exchange cannot stand in a call written before it.
        if (same && (!sent.intact || next.every(row => row.open) && !parts.refused.length)) {
          adoptProof(found.value)
          return { ...parts, known }
        }
      }
    }
  } else if (sent) known = await knownSources(db, key, reader, sent.proof)
  const all: StoredConversation = { steps: [], checkpoints: [], held }
  return readExchanges(db, key, await readChatHistory(db, key, true, all), all, held, known, beside)
}

/** The steps that no row alone decides about, by their own readers. */
async function stillSame(db: Kysely<Database>, key: ChatSourceKey, sent: SentConversation, asked: readonly Original[], known: KnownSources) {
  const stored: StoredConversation = { steps: [], checkpoints: [] }
  const rows = await readChatHistory(db, key, false, stored, { questions: [...new Set(asked.map(row => row.messageId!))] })
  const { value } = await collectHistoryProof(() => historySteps(db, key, stored, rows, new Set(asked.map(row => row.stepId!)),
    { known: known.sources, decisions: new Map() }, sent.signs), undefined, known.answers)
  return sameDecisions(asked, value.originals)
}
const sameDecisions = (before: readonly Original[], now: HistorySteps['originals']) => {
  const fresh = new Map(now?.flatMap(row => row.kind === 'tool_result' ? [[row.stepId, row] as const] : []))
  return before.every(row => {
    const next = fresh.get(row.stepId)
    return next && Boolean(next.closed) === Boolean(row.closed) && next.disclosure === row.disclosure && JSON.stringify(next.sourceRefs) === JSON.stringify(row.sourceRefs)
  })
}

async function readExchanges(db: Kysely<Database>, key: ChatSourceKey, own: ChatHistoryRow[], stored: StoredConversation, held: HeldHistory,
  known: KnownSources | undefined, beside?: BesideSnapshot, sent?: SentConversation) {
  const rows = sent ? [...sent.rows, ...own] : own
  const needsLine = own.some((row, i) => row.role === 'user' && row.open &&
    (own[i + 1]?.role !== 'assistant' || own[i + 1]?.partial))
  const named = new Set<string>(sent?.named)
  const lines = new Map([...sent?.lines ?? [], ...needsLine ? await historyLines(db, key, own, named) : []])
  // The caller already bound the private thread, owner and thread object, and
  // readChatHistory checked role, semantic type, replacement, words, message
  // object and AI visibility on this same registered snapshot. Only the
  // originals behind the nonempty assistant messages are still outstanding.
  const answers = rows.filter(row => row.open && row.content && row.role === 'assistant' && !row.stopped).map(row => row.id)
  // The decisions of the last turn, as far as every row behind them still has its version in this snapshot.
  takeOverAnswers(known?.answers)
  const decisions = new Map<string, SourceDecision>(sent ? known?.sources : undefined)
  const readSteps = (tx: Kysely<Database>) => collectHistoryProof(async () => {
    if (sent) noteKnownAnswers([...known?.answers.keys() ?? []])
    return historySteps(tx, key, stored, own, undefined, { known: known?.sources, decisions, beside }, sent?.signs)
  }, undefined, known?.answers)
  const pending = answers.length && stored.steps.some(row => row.id && row.tool_key !== 'chat_message_create')
    ? await beside?.(readSteps) : undefined
  const { value: refused, sourceDeleted } = await collectingSourceDeleted(async () => {
    if (!answers.length) return []
    const { withheldHistoryAnswers } = await import('./previousEvidence')
    const hidden = await withheldHistoryAnswers(db as Transaction<Database>, key.tenantId, key.actorId, answers)
    return [...hidden.keys()].map(id => 'chat_message:' + id)
  }).catch(async error => {
    await pending?.take().catch(() => undefined)
    throw error
  })
  if (sent?.lost.size) await readContractWords()
  const checked = sent || stored.steps.length || stored.checkpoints.length ? (await pending?.take())?.value ?? await readSteps(db) : undefined
  // Keep the addresses of quoted answers. Their text and lookup caches do
  // not belong to the proof of the surrounding conversation.
  return { rows, lines, named: named as ReadonlySet<string>, refused, sourceDeleted, held, decisions, known, ...checked?.value,
    ...sent && { sent, originals: [...sent.originals, ...checked?.value.originals ?? []], lostInExchange: checked?.value.lost },
    ...checked?.all && { originalProof: checked.all } }
}

async function historyLines(db: Kysely<Database>, key: ChatSourceKey, rows: ChatHistoryRow[], named?: Set<string>) {
  const questions = new Set(rows.filter(row => row.role === 'user' && row.open).map(row => row.id))
  if (!questions.size) return new Map<string, string>()
  const lines = await unansweredLines(db, key, named)
  return new Map([...lines].filter(([id]) => questions.has(id)))
}

/** A changed title among the records of the chat says nothing yet about the lines on its unanswered turns. */
export async function linesStillSame(db: Kysely<Database>, key: ChatSourceKey, { parts }: ChatHistory) {
  const lines = await historyLines(db, key, [...parts.rows])
  return lines.size === parts.lines.size && [...lines].every(([id, line]) => parts.lines.get(id) === line)
}

async function checkShown(db: Kysely<Database>, key: ChatSourceKey, rows: ChatHistoryRow[], closed?: ReadonlySet<string>) {
  const recordRefs = rows.filter(row => row.open && row.content && !closed?.has(row.id) && !row.stopped).map(row => 'chat_message:' + row.id)
  return collectingSourceDeleted(async () => {
    if (!recordRefs.length) return []
    const { ChatReadGatewayService } = await import('../../../services/retrieval/ChatReadGatewayService')
    return new ChatReadGatewayService(db).refusedSourceRefs({ tenantId: key.tenantId, userId: key.actorId, recordRefs })
  })
}

type Parts = Awaited<ReturnType<typeof readExchanges>> & { sent?: SentConversation; lostInExchange?: readonly string[] }

/**
 * A stopped turn has no checked answer. The text it left was written from what the turn had read, or is the beginning
 * that the reader saw, and it cites nothing that would say which of it rests on what. She wrote it with the whole chat
 * before her. So it stands only while nothing up to it was withdrawn: no message and no answer is closed, no result has
 * lost a source, no file of a message is gone (`lostFiles`), and every result of its own turn that did not fail can still be shown. Returns the ones that do not.
 */
function stoppedClosed(rows: readonly ChatHistoryRow[], originals: readonly Original[] = [], closed: ReadonlySet<string>,
  lostFiles: ReadonlySet<string> = new Set()) {
  const questions = new Set(rows.flatMap(row => row.role === 'user' && row.open ? [row.id] : []))
  const result: string[] = []
  let withdrawn = false
  for (const row of rows) {
    if (!row.stopped) {
      withdrawn ||= !row.open || closed.has(row.id) ||
        row.role === 'user' && (lostFiles.has(row.id) || originals.some(part => part.messageId === row.id && part.withdrawn))
      continue
    }
    const reads = originals.filter(part => part.kind === 'tool_result' && part.messageId === row.stopped!.question)
    const shown = new Set(reads.flatMap(part => part.closed ? [] : part.sourceRefs))
    if (!withdrawn && row.open && !closed.has(row.id) && row.stopped.own && questions.has(row.stopped.question) &&
        !reads.some(part => part.closed && !part.failed) && row.stopped.cites.every(ref => shown.has(ref))) continue
    result.push(row.id)
    withdrawn = true
  }
  return result
}

/** `render` turns her stored answers into what she is shown. */
export function chatHistory(parts: Parts, closed: ReadonlySet<string> = new Set(), render: (text: string) => string = text => text, selected?: string, profile = '') {
  const refused = new Set([...closed, ...parts.refused.map(ref => ref.slice('chat_message:'.length))])
  // Files are checked after the first writing of the conversation. From then on a missing one counts.
  const { fileVersions } = parts
  const lostFiles = new Set(!fileVersions ? [] : [...parts.views?.turns ?? []].flatMap(([question, view]) =>
    view.sent?.files?.versions.some(version => !fileVersions.has(version)) ? [question] : []))
  const gone = new Set([...refused, ...stoppedClosed(parts.rows, parts.originals, refused, lostFiles)])
  const { sent } = parts
  // Only a conversation of which nothing was withdrawn since goes on as it was sent. Every other one is loaded first.
  if (sent) {
    const kept = new Set(parts.originals), older = new Set(sent.closed)
    if (!sent.originals.every(row => kept.has(row)) || parts.lost?.length && parts.lost !== parts.lostInExchange || sent.rows.some(row => gone.has(row.id) !== older.has(row.id)) ||
        parts.fileVersions && !sent.shown.every(version => parts.fileVersions!.has(version))) throw new Error('CHAT_HISTORY_NOT_LOADED')
  }
  const positions = new Map<string, number>()
  // A later call can quote what a withdrawn result had shown. Its arguments go with it, unless something still open says the same.
  const said = () => parts.rows.flatMap(row => row.open && row.content && !gone.has(row.id) ? [row.content] : [])
  const own = sent ? parts.originals?.slice(sent.originals.length) : parts.originals
  const steps = own && (parts.lost?.length || sent?.lost.size) ? { ...parts, originals: withoutTakenArguments(own, parts.lost ?? [], said(),
    sent && { lost: word => lostWord(sent, word), originals: sent.originals }) } : sent ? { ...parts, originals: own } : parts
  const state: { intact?: boolean; pending?: string[] } = {}
  const turns = chatTurns(parts.rows, parts.lines, gone, selected, render, parts.sourceDeleted, steps, positions, state)
  if (turns[0]) turns[0] = { ...turns[0], content: profile + turns[0].content }
  return Object.freeze({
    turns, profile, positions, intact: state.intact!,
    /** What the server has to say since the last turn: the current message begins with it. */
    pending: state.pending!,
    /** What was open when the turns were written. A message that is closed or changed since must not leave again. */
    open: parts.rows.flatMap(row => row.open ? [row.id + ':' + row.digest] : []),
    refused: [...gone].sort(),
    parts, closed: gone, render, selected,
  })
}

/**
 * Before anything leaves, the answers that are still shown are asked again, together. One that is refused now loses its
 * words and the request is written again; the turn goes on. The same history when nothing changed.
 */
export async function chatHistoryAsAllowed(db: Kysely<Database>, key: ChatSourceKey, history: ChatHistory, affected?: ReadonlySet<string>): Promise<ChatHistory> {
  const { rows } = history.parts
  const lines = history.parts.lines.size ? await historyLines(db, key, rows) : history.parts.lines
  const changed = affected ? rows.filter(row => affected.has(row.id)) : rows
  const { value: refused, sourceDeleted } = await checkShown(db, key, changed, history.closed)
  const before = history.parts.sourceDeleted
  if (affected) for (const id of before) if (!affected.has(id)) sourceDeleted.add(id)
  if (!refused.length && before.size === sourceDeleted.size && [...before].every(id => sourceDeleted.has(id)) &&
      lines.size === history.parts.lines.size && [...lines].every(([id, line]) => history.parts.lines.get(id) === line)) return history
  return chatHistory({ ...history.parts, rows, lines, refused, sourceDeleted }, history.closed, history.render, history.selected, history.profile)
}

export type ChatHistory = ReturnType<typeof chatHistory>

/** What the database says now, for both halves of a check: which messages are still open and, with `steps`, what the
 * stored steps may still show. One statement. It brings a body only for a row that is new or changed. */
export function readHistoryNow(db: Kysely<Database>, key: ChatSourceKey, held: HeldHistory, steps: boolean | ReadonlySet<string>) {
  if (!steps) return readChatHistory(db, key, false).then(rows => ({ rows, value: undefined, proof: undefined }))
  return readInDatabaseTransaction(db, async tx => {
    const stored: StoredConversation = { steps: [], checkpoints: [], held }
    const rows = await readChatHistory(tx, key, false, stored)
    const { value, all: proof } = await collectHistoryProof(() => historySteps(tx, key, stored, rows, steps === true ? undefined : steps))
    return { rows, value, proof }
  }, 'repeatable read')
}
export type HistoryNow = ReturnType<typeof readHistoryNow>

/** Before anything leaves: every message that was open when the turns were written still is, with the same words. */
export async function chatHistoryStillOpen(db: Kysely<Database>, key: ChatSourceKey, history: ChatHistory, read?: HistoryNow) {
  if (!history.open.length) return true as const
  const { rows } = await (read ?? readHistoryNow(db, key, history.parts.held, false))
  const now = new Set(rows.flatMap(row => row.open ? [row.id + ':' + row.digest] : []))
  const lost = history.open.filter(entry => !now.has(entry)).map(entry => entry.split(':')[0]!)
  return lost.length ? lost : true as const
}


export function withoutMessages(history: ChatHistory, lost: string[]) {
  if (lost.every(id => history.closed.has(id))) return history
  return chatHistory(history.parts, new Set([...history.closed, ...lost]), history.render, history.selected, history.profile)
}

/** The steps of a conversation that was taken over, asked again by their own readers. Nothing when one of them changed. */
export function stepsStillSame(db: Kysely<Database>, key: ChatSourceKey, history: ChatHistory, ids: ReadonlySet<string>) {
  const asked = history.parts.originals!.filter(row => !row.closed && row.stepId && ids.has(row.stepId) && row.kind === 'tool_result')
  return readInDatabaseTransaction(db, async tx => {
    const stored: StoredConversation = { steps: [], checkpoints: [] }
    const rows = await readChatHistory(tx, key, false, stored, { questions: [...new Set(asked.map(row => row.messageId!))] })
    const { value, all: proof } = await collectHistoryProof(() => historySteps(tx, key, stored, rows, new Set(ids), undefined, history.parts.sent?.signs))
    return sameDecisions(asked, value.originals) ? { proof, originals: value.originals } : undefined
  }, 'repeatable read')
}

/** The same for its answers that rest on a source no row decides about. Nothing when one of them is refused now. */
export async function answersStillSame(db: Kysely<Database>, key: ChatSourceKey, history: ChatHistory, ids: ReadonlySet<string>, unchanged?: ReadonlyMap<string, string>) {
  const { value: { value: refused, sourceDeleted }, proof } = await collectHistoryProof(() => checkShown(db, key, history.parts.rows.filter(row => ids.has(row.id)), history.closed), unchanged)
  return !refused.length && [...ids].every(id => sourceDeleted.has(id) === history.parts.sourceDeleted.has(id)) ? { value: history, proof } : undefined
}

/** The same conversation from its stored steps, when something of it was withdrawn or its files changed. Nothing is
 * added that this turn did not show: what is open only now stays closed until the next turn. */
export async function historyInFull(db: Kysely<Database>, key: ChatSourceKey, history: ChatHistory, now?: ChatHistory): Promise<ChatHistory> {
  const { sent } = history.parts
  if (!sent) return history
  const parts = now?.parts ?? (await readInDatabaseTransaction(db, tx => collectHistoryProof(() => readChatHistoryParts(tx, key, undefined, history.parts.held, true)), 'repeatable read')).value
  const open = new Set(history.open.map(entry => entry.split(':')[0]!)), closed = new Set([...history.closed, ...now?.closed ?? []])
  for (const row of parts.rows) if (row.open && !open.has(row.id)) closed.add(row.id)
  const before = new Map(history.parts.originals!.flatMap(row => row.kind === 'tool_result' ? [[row.stepId, row] as const] : []))
  const lost = [...parts.lost ?? []]
  let changed = false
  const originals = (parts.originals ?? []).map((row): Original => {
    const shown = before.get(row.stepId)
    const same = shown && Boolean(shown.closed) === Boolean(row.closed) && shown.disclosure === row.disclosure && JSON.stringify(shown.sourceRefs) === JSON.stringify(
      row.kind === 'tool_result' ? row.sourceRefs : shown.sourceRefs)
    if (same) return row
    if (shown && !shown.closed) {
      changed = true
      if (row.kind === 'tool_result') lost.push(removedLines(shown.content, row.closed ? undefined : row.content))
      if (row.closed || row.disclosure && row.sourceRefs.every(ref => shown.sourceRefs.includes(ref))) return row
    }
    return { ...row, closed: true, withdrawn: true, content: '', sourceRefs: [], ...row.call && { call: { name: row.call.name, payload: {} } } }
  })
  if (lost.length) await readContractWords()
  return chatHistory({ ...parts, originals, lost, fileVersions: history.parts.fileVersions, changes: (history.parts.changes ?? 0) + Number(changed) },
    closed, history.render, history.selected, history.profile)
}

/** A changed dependency must be checked against the stored page again. Preserve
 * every other step and never add a newly visible result to an in-flight turn. */
export async function refreshHistoryOriginals(db: Kysely<Database>, key: ChatSourceKey, history: ChatHistory,
  affected?: ReadonlySet<string>, checked?: ChatHistory, read?: HistoryNow, proven?: (found: { proof?: Pick<HistoryProof, 'answers' | 'seen'>; originals?: HistorySteps['originals'] }) => void): Promise<ChatHistory> {
  const prior = history.parts.originals
  if (!prior?.some(row => !row.closed && row.stepId && (!affected || affected.has(row.stepId)))) return history
  // A result can cite an earlier step of the chat. That one is part of its check.
  const asked = affected && new Set(affected)
  if (asked) for (const row of prior) if (asked.has(row.stepId!)) for (const ref of row.sourceRefs)
    if (ref.startsWith('agent_session_step:')) asked.add(ref.slice(19))
  const now = checked ? undefined : await (read ?? readHistoryNow(db, key, history.parts.held, asked ?? true))
  const value = checked ? checked.parts : now!.value!
  proven?.({ proof: now?.proof, originals: value.originals })
  if (value.lost?.length || history.parts.lost?.length || value.originals?.some(row => row.closed)) await readContractWords()
  return withCheckedOriginals(history, value.originals, affected)
}

/** The steps of this turn as a newer check left them. It closes and shrinks, and never adds a result that the turn did
 * not already show. */
export function withCheckedOriginals(history: ChatHistory, checked: HistorySteps['originals'], affected?: ReadonlySet<string>): ChatHistory {
  const fresh = new Map(checked?.map(row => [row.stepId + ':' + row.kind, row]))
  let changed = false
  const lost = [...history.parts.lost ?? []]
  const originals = history.parts.originals!.map(row => {
    if (row.closed || !row.stepId || affected && !affected.has(row.stepId)) return row
    const next = fresh.get(row.stepId + ':' + row.kind)
    if (next && next.runId === row.runId && next.callId === row.callId && next.content === row.content &&
        next.disclosure === row.disclosure && next.closed === row.closed && JSON.stringify(next.sourceRefs) === JSON.stringify(row.sourceRefs)) return row
    changed = true
    if (row.kind === 'tool_result') lost.push(removedLines(row.content, next?.closed ? undefined : next?.content))
    if (next?.disclosure && next.runId === row.runId && next.callId === row.callId &&
        next.sourceRefs.every(ref => row.sourceRefs.includes(ref))) return next
    return { ...row, closed: true, withdrawn: true, content: '', sourceRefs: [], ...(row.call && { call: { name: row.call.name, payload: {} } }) }
  })
  return changed ? chatHistory({ ...history.parts, originals, lost, changes: (history.parts.changes ?? 0) + 1 },
    history.closed, history.render, history.selected, history.profile) : history
}

export async function withHistoryFiles(db: Kysely<Database>, key: ChatSourceKey, shown: ChatHistory, fileVersions: ReadonlySet<string>, withdrawn = false) {
  const { sent } = shown.parts, before = new Set(sent?.shown)
  // A file that is gone, or one that is readable again.
  const history = sent && (!sent.shown.every(version => fileVersions.has(version)) || sent.files.some(([, versions]) => versions.some(version => fileVersions.has(version) !== before.has(version))))
    ? await historyInFull(db, key, { ...shown, parts: { ...shown.parts, fileVersions } }) : shown
  return chatHistory({ ...history.parts, fileVersions, changes: (history.parts.changes ?? 0) + Number(withdrawn) },
    history.closed, history.render, history.selected, history.profile)
}
