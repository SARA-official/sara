import { isRedacted, readContractWords, withoutTakenArguments } from './withdrawnHistory'
import { expandWorkspaceReadCalls } from './loopToolSupport'
import { stepPair, collectViews } from './chatStepViews'
import { createHash } from 'node:crypto'
import { DEFAULT_TIME_ZONE, isValidTimeZone } from '@sara/contracts'
import type { ChatMessage } from '../../../ai-runtime/messages/chatTurnTypes'
import type { Database } from '../../../config/database'
import type { ChatStart } from '../start/prepareChatStart'
import { chatHistory, type ChatHistory } from '../start/chatHistory'
import { currentStartForTurn } from '../start/liveInput'
import { markedAnswer, unmarkSources } from '../start/previousMarks'
import { compactTurnOriginals, openOriginalSources, readCompactionOriginals } from './chatCompactionLookup'
import { answerServerNotes } from '../../../services/chat/chatSemanticMessages'
import { asTheReader } from '../start/previousReader'
import { readTranscriptEnvelope } from './readWorkingSummary'
import { compactClock, compactEntry, compactToolText, heldWhole, RECENT_TOKENS, recentCompactPositions, recentTokens, renderCompactHistory,
  toolDocumentation } from './compactProjection'
import { estimateCompactionTokens, estimateTextTokensConservative } from './contextBudget'
import { withheldStep, type CompactScope, type Original } from './compactedTurns'
import type { Db } from './loopHelpers'

/** Only the addresses, the cut and the private note are durable. Rebuild from the
 * actual words and the current source grants, including for a subsequent compact. */
export type CompactCut = {
  user: string; thread: string; keys: string[]; recent: number[]; fingerprint: string; note: string | null
  /** No words of the server under the role of the assistant. A note written before keeps its history as it was sent. */
  front?: true
  /** What the note had seen beyond the numbered places: the recent steps of its own turn, its question, and the records
   * of the start block. When one of them is withdrawn, the note goes. */
  seen?: { steps: string[]; fingerprint: string; question?: string; refs: string[]; withdrawn?: boolean }
}
export type CompactTurn = {
  load(scope: CompactScope, messages: ChatMessage[]): Promise<Conversation | undefined>
  mechanical?: boolean
  progress?(running: boolean): void
  /** A signal that ends a long call when the turn is stopped, until it is released. */
  watchStop?(): { signal: AbortSignal; release(): void }
  projected(history: ChatMessage[]): void
}

/** A batch stays native if even one result has not settled, is an image or is not bound to a stored step. */
export function liveBatches(messages: readonly ChatMessage[]) {
  const groups = new Map<string, { first: number; ids: string[] }>()
  for (let i = 1; i + 1 < messages.length; i++) {
    const call = messages[i]!, result = messages[i + 1]!
    if (call.role !== 'assistant' || call.imageInput || result.imageInput || messages[i + 2]?.imageInput) continue
    const a = readTranscriptEnvelope(call), b = readTranscriptEnvelope(result)
    if (a?.type !== 'tool_calls' || b?.type !== 'tool_results' || !Array.isArray(a.tool_calls) || !Array.isArray(b.tool_results)) continue
    // A redacted receipt stays in the live tail. Reopening its stored step
    // would restore the withdrawn arguments during this same request.
    if (isRedacted(a.tool_calls, b.tool_results)) continue
    const ids: string[] = a.tool_calls.map(item => item.tool_use_id)
    if (!ids.length || new Set(ids).size !== ids.length || b.tool_results.length !== ids.length ||
        !ids.every(id => id && b.tool_results.some((item: { tool_use_id: string }) => item.tool_use_id === id))) continue
    const leaves = expandWorkspaceReadCalls(a.tool_calls.map(item => ({
      id: item.tool_use_id as string, name: item.tool as string, payload: item.payload ?? {},
    })))
    const batch = { first: i, ids: leaves.map(leaf => leaf.id) }
    for (const id of batch.ids) groups.set(id, batch)
    i++
  }
  return groups
}

export function conversationWords(history: ChatHistory) {
  const words: Original[] = []
  let turn = 0
  for (const row of history.parts.rows) {
    if (row.role === 'user' || !turn) turn++
    const closed = !row.open || history.closed.has(row.id)
    const at = row.at.toISOString()
    const content = closed ? '' : row.role === 'assistant'
      ? markedAnswer(history.render(row.content ?? ''), history.parts.sourceDeleted.has(row.id))
      : unmarkSources(row.content ?? '')
    const sender = row.feedback ? 'Feedback click' : row.sender ?? undefined
    words.push({ kind: row.role, turn, at, position: 0, messageId: row.id, content, closed, sender,
      sourceRefs: [], partial: row.partial, label: row.id === history.selected ? 'Selected answer' : undefined })
    const notes = !closed && row.said ? answerServerNotes(row.said, 'en') : []
    for (const line of [!closed && history.parts.lines.get(row.id), notes.length && 'About your answer above, the server told the user: ' + notes.join(' ')])
      if (line) words.push({ kind: 'event', turn, at, position: 0, messageId: row.id, content: unmarkSources(line), sourceRefs: [] })
  }
  return words
}

/** One call with several reads: its stored steps share the id of the call. */
const batchOf = (row: Original) => {
  const call = row.kind === 'tool_result' && /^(.+)\/read\/\d+$/.exec(row.callId ?? '')?.[1]
  return call ? row.runId + ':' + call : undefined
}

/** What the history turns of this request hold of each earlier file and result. A file block stands whole between two
 * blank lines: its text is quoted line by line. */
export function carryForward(rows: readonly Original[], history: ChatHistory, messages: readonly ChatMessage[], end: number, current: string) {
  const starts = [...history.positions?.values() ?? []].sort((a, b) => a - b)
  const exchange = (question: string) => {
    const at = history.positions?.get(question)
    return at === undefined ? [] : messages.slice(at, starts.find(next => next > at) ?? end)
  }
  const views = new Map<string, string>(), collected = new Set<string>()
  const files = new Map<string, Map<string, string>>()
  const blocksOf = (question: string) => {
    let blocks = files.get(question)
    if (blocks) return blocks
    files.set(question, blocks = new Map())
    const content = exchange(question)[0]?.content ?? ''
    const to = content.indexOf('\n\n## Current user message\n'), from = content.lastIndexOf('\n\n## Files attached to ', to)
    const versions = history.parts.views?.turns.get(question)?.sent?.files?.versions ??
      history.parts.sent?.files.find(([id]) => id === question)?.[1] ?? []
    const open = versions.filter(version => history.parts.fileVersions?.has(version))
    const found = to < 0 || from < 0 ? [] : content.slice(from, to).split('\n\n').filter(part => part.startsWith('### '))
    // A picture stood beside its block. The history has no picture, so the block alone would say what is not so.
    if (found.length === open.length) found.forEach((block, i) => {
      if (!block.includes('\nYou see this image after the current message.')) blocks!.set(open[i]!, block)
    })
    return blocks
  }
  for (const row of rows) {
    if (row.closed || !row.messageId) continue
    if (row.kind === 'file') {
      const version = row.sourceRefs.find(ref => ref.startsWith('asset_version:'))?.slice('asset_version:'.length)
      row.carried = version && blocksOf(row.messageId).get(version) || null
      // The current message can carry it again, under another number and sign: the same name over the same text.
      const [, name, text] = /^### (?:\[\d+\] )?([^\n]*?) · [^\n]*(\n[\s\S]+)$/.exec(row.carried ?? '') ?? []
      if (name && text && current.includes(name) && current.includes(text)) row.here = true
    } else if (row.kind === 'tool_result' && row.runId) {
      if (!collected.has(row.messageId + row.runId)) {
        collected.add(row.messageId + row.runId)
        collectViews(views, row.runId, exchange(row.messageId))
      }
      row.carried = views.get(row.runId + ':' + (row.callId ?? row.stepId))
    }
  }
  // Several reads of one call can have been sent as one result under that call. The last of its steps stands for it and
  // the others point there, only while every one of them is open.
  const batches = new Map<string, Original[]>()
  for (const row of rows) {
    const batch = batchOf(row)
    if (batch) batches.set(batch, [...batches.get(batch) ?? [], row])
  }
  for (const [batch, steps] of batches) {
    const view = views.get(batch)
    if (!view || steps.some(row => row.closed || row.disclosure || row.carried != null)) continue
    steps.forEach((row, i) => { row.carried = i === steps.length - 1 ? view : '' })
  }
}

const key = (part: Original) => part.kind + ':' + (part.stepId ?? part.messageId) +
  (part.kind === 'file' ? ':' + part.sourceRefs.find(ref => ref.startsWith('asset_version:')) : '')
const digest = (rows: Original[]) => {
  const hash = createHash('sha256')
  for (const part of rows) hash.update(JSON.stringify([key(part), part.closed === true, part.content, part.sourceRefs]))
  return hash.digest('hex')
}

export async function chatOriginals(db: Db, scope: CompactScope, runId: string, start: ChatStart, messages: ChatMessage[]) {
  const receipt = currentStartForTurn()
  if (!receipt || receipt.key.sessionId !== scope.sessionId || receipt.key.messageId !== start.key.messageId) return
  const zone = receipt.prepared.source?.timeZone
  scope = { ...scope, timeZone: isValidTimeZone(zone) ? zone : DEFAULT_TIME_ZONE }
  const clock = compactClock(scope.timeZone!)
  const history = receipt.prepared.history || chatHistory({ rows: [], lines: new Map(), refused: [], sourceDeleted: new Set() })
  const words = conversationWords(history)
  const tail = messages.slice(start.history.length)
  const groups = liveBatches(tail)
  // On the very first turn the application profile precedes the question itself.
  if (!start.history.length && history.profile && tail[0]?.content.startsWith(history.profile))
    tail[0] = { ...tail[0], content: tail[0].content.slice(history.profile.length) }
  const earlier = start.files?.earlier ?? []
  const versions = earlier.map(file => file.versionId)
  const texts = new Map(versions.length ? (await db.selectFrom('asset_text').select(['asset_version_id', 'text_plain', 'coverage_status'])
    .where('asset_version_id', 'in', versions).execute()).map(row => [row.asset_version_id, row] as const) : [])
  const questions = new Map(words.filter(row => row.kind === 'user').map(row => [row.messageId!, row]))
  const last = (words.at(-1)?.turn ?? 0) + 1
  const shown = new Map(history.parts.views?.shown)
  collectViews(shown, runId, tail)
  let dropped = 0, memoryPasses = 0
  const lost: string[] = []
  const checkedParts = await compactTurnOriginals<Original>(db, scope, [...questions.keys()], runId, (rows, programs) => {
    const result: Original[] = []
    const active = new Set(rows.filter(row => row.run_id === runId && row.id).map(row => row.tool_call_id))
    for (const row of rows) {
      if (!row.id || !row.tool_key || !row.question || !row.created_at) continue
      // The separate memory model's proposal journal was never a result in MAIN.
      // Its accepted facts have their own checked receipt and knowledge reader.
      if (row.memory_pass) { memoryPasses++; continue }
      const current = row.run_id === runId
      const batch = current && row.tool_call_id ? groups.get(row.tool_call_id) : undefined
      if (current && (!batch?.ids.length || !batch.ids.every(id => active.has(id)))) continue
      const question = questions.get(row.question)
      if (!current && !question) { dropped++; continue }
      result.push(...stepPair(row, shown, programs, question?.turn ?? last, question?.closed,
        batch ? 'batch:' + batch.first : undefined))
    }
    const completed = new Map(rows.flatMap(row => row.answer && !row.memory_pass ? [[row.answer, row] as const] : []))
    for (const answer of history.parts.rows) {
      if (answer.role !== 'assistant' || answer.tookMs == null) continue
      const row = completed.get(answer.id)
      if (!row?.question) continue
      const question = questions.get(row.question)
      if (!question) continue
      result.push({ kind: 'measurement', turn: question.turn, position: 0, messageId: answer.id,
        runId: row.run_id, at: answer.at.toISOString(), sourceRefs: ['chat_run_answer:' + scope.conversationId + ':' + answer.id],
        content: 'Time to answer: ' + answer.tookMs + ' ms', closed: !answer.open || history.closed.has(answer.id) })
    }
    for (const file of earlier) {
      const question = file.messageId && questions.get(file.messageId)
      if (!question) continue
      const text = texts.get(file.versionId)
      const body = text?.text_plain || 'No stored text. Open the attachment by its name and send time.'
      result.push({ kind: 'file', messageId: file.messageId, turn: question.turn, position: 0, at: file.sentAt,
        closed: question.closed, sourceRefs: [...file.refs, 'asset:' + file.assetId, 'asset_version:' + file.versionId],
        content: file.name + ' · ' + (file.bytes ?? 'unknown') + ' bytes · ' + (text?.coverage_status ?? 'unknown coverage') +
          '\n' + unmarkSources(compactToolText(body)) })
    }
    return result
  }, undefined, undefined, lost)
  if (lost.length) await readContractWords()
  const parts = withoutTakenArguments(checkedParts, lost, words.flatMap(row => row.closed ? [] : [row.content])) as Original[]
  const byQuestion = new Map<string, Original[]>()
  for (const part of parts) {
    const id = part.messageId!
    if (!byQuestion.has(id)) byQuestion.set(id, [])
    byQuestion.get(id)!.push(part)
  }
  const all: Original[] = []
  for (const word of words) {
    const attached = byQuestion.get(word.messageId!) ?? []
    if (word.kind === 'assistant') all.push(...attached)
    all.push(word)
    if (word.kind === 'user') all.push(...attached.filter(row => row.kind === 'file'), ...attached.filter(row => row.kind !== 'file'))
  }
  all.push(...(byQuestion.get(start.key.messageId) ?? []))
  all.forEach((row, i) => {
    row.position = i + 1
    row.at = clock.instant(row.at)
    if (row.kind === 'tool_result' || row.kind === 'tool_call') row.content = clock.historical(row.content)
  })
  carryForward(all.filter(row => row.runId !== runId), history, messages, start.history.length, tail[0]?.content ?? '')
  const checked = parts.filter(row => !row.closed)
  const verify = async (withhold = false) => {
    const visible = checked.filter(row => !row.closed)
    const open = await readCompactionOriginals(db, scope, visible)
    for (const [i, value] of open.entries()) if (value === null) {
      if (!withhold) throw new Error('COMPACT_SOURCE_CHANGED')
      Object.assign(visible[i]!, { closed: true, content: '', label: undefined })
      // A result that was sent together with the withheld one is rendered from its own step again.
      const batch = batchOf(visible[i]!)
      if (batch) for (const row of all) if (batchOf(row) === batch) delete row.carried
    }
  }
  // The cut may include only part of its last turn. Later whole turns already
  // have a checked native projection, including current image carriers.
  const subsequent = (through: number) => {
    // A compact may have lost a source while its note was being prepared.
    // Use only the freshly authorized projection through the last such turn.
    for (const part of parts) if (part.runId !== runId && (part.closed || part.disclosure))
      through = Math.max(through, part.turn)
    const first = words.find(row => row.kind === 'user' && row.turn > through)
    const at = first?.messageId && history.positions?.get(first.messageId)
    if (!first || typeof at !== 'number') return
    const suffix = messages.slice(at, start.history.length)
    if (!at && history.profile && suffix[0]?.content.startsWith(history.profile))
      suffix[0] = { ...suffix[0], content: suffix[0].content.slice(history.profile.length) }
    return { from: first.turn, suffix }
  }
  return { all, profile: history.profile, tail, groups, runId, verify, dropped, subsequent, memoryPasses: memoryPasses || undefined,
    question: start.key.messageId, startRefs: startRefs(receipt.prepared, start.files?.current ?? []) }
}
type Loaded = NonNullable<Awaited<ReturnType<typeof chatOriginals>>>
export type Conversation = Omit<Loaded, 'memoryPasses' | 'subsequent' | 'question' | 'startRefs'> & {
  memoryPasses?: number; subsequent?: Loaded['subsequent']; question?: string; startRefs?: string[]
}

/** The records whose words can stand in the start block of this turn. */
function startRefs({ previous, selection, records, rules }: NonNullable<ReturnType<typeof currentStartForTurn>>['prepared'],
  files: readonly { refs: readonly string[] }[]) {
  return [...new Set([...previous?.sources ?? [], ...selection?.evidence.sources ?? []].flatMap(source => source.entity_id ?? [])
    .concat(records?.displayed ?? [], [...rules?.keys() ?? []].map(id => 'atomic_unit:' + id), files.flatMap(file => file.refs)))]
}

/** Which of them the shared source check still opens for this person. */
export async function openStartRefs(db: Db, scope: CompactScope, refs: readonly string[]) {
  if (!refs.length) return []
  const open = await asTheReader(db, { tenantId: scope.tenantId, actorId: scope.userId }, () =>
    openOriginalSources(db, scope, new Set(refs), true, new Map()))
  return refs.filter(ref => open.has(ref))
}

/** The steps of the turn that wrote the note, by what may change when a right is lost. Their stored text can later be
 * rendered from another view, which is no loss. */
const seenDigest = (rows: readonly Original[], keys: readonly string[]) => {
  const byKey = new Map(rows.map(row => [key(row), row]))
  return createHash('sha256').update(JSON.stringify(keys.map(id => {
    const row = byKey.get(id)
    return row && !row.closed ? [id, row.argumentsWithheld === true, row.disclosure, [...row.sourceRefs].sort()] : [id]
  }))).digest('hex')
}

/** `room`: what the threshold leaves beside the instructions and the tools of this request. */
export function newCompact(scope: CompactScope, input: Conversation, prior?: CompactCut, room?: number): CompactCut {
  const words = input.all.reduce((sum, row) => !row.closed && ['user', 'assistant', 'event'].includes(row.kind)
    ? sum + estimateCompactionTokens(row.content) : sum, estimateCompactionTokens(input.tail[0]?.content ?? ''))
  const target = room === undefined ? RECENT_TOKENS : recentTokens(room - words)
  // At the full size the 20,000 are the same text as ever, in every script. Where the window sets the size, it is the window's count.
  const recent = recentCompactPositions(input.all, target < RECENT_TOKENS ? estimateCompactionTokens : estimateTextTokensConservative, target)
  // The actual live question, pictures and latest native exchanges follow the prefix unchanged.
  const covered = input.all.filter(row => row.runId !== input.runId || !recent.has(row.position))
  // A live tool can precede the admission of its question to stored history. Keep previously
  // issued places even when that question or another attachment joins the transcript later.
  const keys = [...prior?.keys ?? []]
  const positions = new Map(keys.map((id, i) => [id, i + 1]))
  const retained: number[] = []
  for (const row of covered) {
    const id = key(row)
    if (!positions.has(id)) positions.set(id, keys.push(id))
    if (recent.has(row.position)) retained.push(positions.get(id)!)
  }
  const steps = input.all.filter(row => !positions.has(key(row))).map(key)
  const cut: CompactCut = { user: scope.userId, thread: scope.conversationId, keys, recent: retained, fingerprint: '', note: null, front: true,
    seen: { steps, fingerprint: seenDigest(input.all, steps), question: input.question, refs: input.startRefs ?? [] } }
  cut.fingerprint = digest(positionsOf(input, cut).originals)
  return cut
}

function positionsOf(input: Conversation, cut: CompactCut) {
  const byKey = new Map(input.all.map(row => [key(row), row]))
  const originals = cut.keys.map((id, i) => {
    const row = byKey.get(id)
    byKey.delete(id)
    return row ? { ...row, position: i + 1 } : { position: i + 1, turn: 0, kind: id.split(':')[0] as Original['kind'],
      content: '', at: '', closed: true, sourceRefs: [] } as Original
  })
  return { byKey, originals }
}

/** One denied leaf cannot be disclosed via the still-native copy of its batch.
 * Keep the authorized siblings, with a counted gap where the original pair stood. */
export function authorizedTail(input: Conversation, remove = new Set<number>()) {
  const replacements = new Map<number, ChatMessage[]>()
  const live = input.all.filter(row => row.runId === input.runId)
  for (const batch of new Set(input.groups.values())) {
    if (remove.has(batch.first)) continue
    const rows = live.filter(row => row.callId && batch.ids.includes(row.callId))
    const denied = rows.filter(row => row.kind === 'tool_result' && row.closed)
    if (!denied.length && !rows.some(row => row.disclosure)) continue
    const seen = new Map<string, number>()
    replacements.set(batch.first, [])
    replacements.set(batch.first + 1, [{ role: 'user', content: ['[Server record of an earlier step of this turn, not from the user]',
      ...(denied.length ? [denied.length + (denied.length === 1 ? ' tool result is' : ' tool results are') + ' not shown here.'] : []),
      ...rows.filter(row => !row.closed || withheldStep(row)).map(row => compactEntry(row, seen)),
    ].join('\n') }])
  }
  return input.tail.flatMap((message, index) => remove.has(index) ? [] : replacements.get(index) ?? [message])
}

export function projectConversation(input: Conversation, cut: CompactCut) {
  const { byKey, originals } = positionsOf(input, cut)
  const recent = new Set(cut.recent)
  // Tool documentation is only named in the history, so opening its place still returns it.
  const present = new Set(originals.filter(row => recent.has(row.position) && !toolDocumentation(row) && heldWhole(row) ||
    ['user', 'assistant', 'event'].includes(row.kind)).map(row => row.position))
  const bound = cut.seen, question = input.all.find(row => row.kind === 'user' && row.messageId === bound?.question)
  const valid = digest(originals) === cut.fingerprint && (!bound || !bound.withdrawn && seenDigest(input.all, bound.steps) === bound.fingerprint &&
    (question ? !question.closed : !bound.question || bound.question === input.question))
  const note = valid ? cut.note : null
  const prefix = [
    cut.note && !valid && 'The working note was removed because its original sources changed. Use the checked text below.',
    input.dropped && input.dropped + ' earlier steps belong to questions unavailable here. They cannot be reopened in this view.',
    input.memoryPasses && input.memoryPasses + ' separate memory-pass steps were not shown in this chat. Read saved facts with workspace_read in knowledge.',
    renderCompactHistory({ originals, recent, note }),
  ].filter(Boolean).join('\n\n')
  const history: ChatMessage[] = [{ role: 'user', content: input.profile + prefix },
    ...cut.front ? [] : [{ role: 'assistant' as const, content: '[End of the compacted history.]' }]]
  const visible = new Set(originals.filter(row => row.runId === input.runId && row.kind === 'tool_result').map(row => row.callId))
  const remove = new Set<number>()
  for (const batch of new Set(input.groups.values())) {
    if (batch.ids.length && batch.ids.every(id => visible.has(id))) {
      remove.add(batch.first)
      remove.add(batch.first + 1)
    }
  }
  // Following turns append in their original order. Never fold them into the saved note.
  const seen = new Map<string, number>()
  const through = originals.reduce((last, row) => Math.max(last, row.turn), 0)
  const following = input.subsequent?.(through)
  for (const row of byKey.values()) {
    if (row.runId === input.runId || following && row.turn >= following.from) continue
    const role = row.kind === 'assistant' ? 'assistant' : 'user'
    const text = compactEntry(row, seen)
    if (history.length > 1 && history.at(-1)?.role === role) history.at(-1)!.content += '\n\n' + text
    else history.push({ role, content: text })
  }
  if (!cut.front && history.at(-1)?.role === 'user') history.push({ role: 'assistant', content: '[No separate answer.]' })
  if (following) history.push(...following.suffix)
  return { originals, recent, present, history, messages: [...history, ...authorizedTail(input, remove)] }
}
