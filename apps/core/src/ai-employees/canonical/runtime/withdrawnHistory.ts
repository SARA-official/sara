// A checked conversation can shrink while a tool is running or an answer is
// waiting for commit. Compare the material actually shown with what is left.
import type { ChatMessage } from '../../../ai-runtime/messages/chatTurnTypes'
import type { ChatHistory } from '../start/chatHistory'
import type { TurnEvidence } from '../sdk/sdkHost'
import { embeddedSources } from '../../../services/chat/ChatCompactedToolResultAuthority'
import { readTranscriptEnvelope } from './readWorkingSummary'
import type { Original } from './compactedTurns'
import { mapTexts } from './storedCall'

export const wordsOf = (text: string) => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []

/** Every value a call or a result shows, also inside an encoded page. Never the names of its fields. */
function valuesOf(value: unknown, out: string[] = []): string[] {
  if (typeof value === 'string') {
    if (/^\s*[[{]/.test(value)) try { return valuesOf(JSON.parse(value), out) } catch { /* ordinary text */ }
    out.push(value)
  } else if (Array.isArray(value)) for (const item of value) valuesOf(item, out)
  else if (value && typeof value === 'object') for (const item of Object.values(value)) valuesOf(item, out)
  else if (value != null) out.push(String(value))
  return out
}

/** The line stands there as itself, not as a part of a longer word. */
function quotes(text: string, line: string) {
  const word = /[\p{L}\p{N}]/u
  for (let at = text.indexOf(line); at >= 0; at = text.indexOf(line, at + 1)) {
    const end = at + line.length
    if (!(word.test(line[0]!) && at && word.test(text[at - 1]!)) &&
        !(word.test(line.at(-1)!) && end < text.length && word.test(text[end]!))) return true
  }
  return false
}

/** No provenance exists for the words of an argument. One that stands nowhere else came from what was withdrawn. */
const takenWords = (values: readonly string[], lost: ReadonlySet<string>, allowed: ReadonlySet<string>) =>
  new Set(values.flatMap(wordsOf).filter(word => lost.has(word) && !allowed.has(word)))

let contract: ReadonlySet<string> | undefined
/** The names and fixed values of the tools' own arguments. They say nothing about any record. Read before the comparison
 * below, and only when something was withdrawn. Without them it withholds more, never less. */
export async function readContractWords() {
  if (contract) return
  const [{ exposedToolSchemas }, { z }] = await Promise.all([import('../tools/schemas'), import('zod')])
  const words = new Set<string>()
  const add = (text: unknown) => { if (typeof text === 'string') for (const word of wordsOf(text)) words.add(word) }
  const walk = (node: unknown) => {
    if (Array.isArray(node)) { node.forEach(walk); return }
    if (!node || typeof node !== 'object') return
    const schema = node as Record<string, unknown>
    if (schema.properties && typeof schema.properties === 'object') Object.keys(schema.properties).forEach(add)
    if (Array.isArray(schema.enum)) schema.enum.forEach(add)
    add(schema.const)
    Object.values(schema).forEach(walk)
  }
  for (const [name, schema] of Object.entries(exposedToolSchemas)) {
    add(name)
    walk(z.toJSONSchema(schema as never, { io: 'input', unrepresentable: 'any' }))
  }
  contract = words
}

/** The same test for the steps of earlier turns. `lost` are the texts of results that were withdrawn since, `said` the
 * messages that are still shown. Only the words themselves go, the rest of the call stays. A result that rests on open
 * records keeps its own check. One without any record can only repeat what was asked for, so it loses the word too. */
export function withoutTakenArguments(rows: readonly Original[], lost: readonly string[], said: readonly string[],
  /** The conversation before these rows, as it was sent: words it lost earlier, and its results that are still open. */
  before?: { lost: (word: string) => boolean; originals: readonly Original[] }): readonly Original[] {
  if (!lost.length && !before) return rows
  const words = new Set(lost.flatMap(wordsOf))
  if (before) {
    for (const word of new Set(rows.flatMap(row => row.kind === 'tool_call' && !row.closed ? wordsOf(row.content) : []))) if (before.lost(word)) words.add(word)
    if (!words.size) return rows
  }
  const allowed = allowedNow([...said, ...[...before?.originals ?? [], ...rows].flatMap(row => row.kind === 'tool_result' && !row.closed && row.sourceRefs.length ? [row.content] : [])])
  const calls = rows.filter(row => row.kind === 'tool_call' && !row.closed && !row.partial && row.stepId && takenWords([row.content], words, allowed).size)
  if (!calls.length) return rows
  for (const word of contract ?? []) allowed.add(word)
  const taken = new Map(calls.map(row => [row.stepId, takenWords([row.content], words, allowed)]))
  return rows.map(row => {
    const found = !row.closed && taken.get(row.stepId)
    if (!found || !found.size) return row
    const mask = (text: string) => text.replace(/[\p{L}\p{N}]+/gu, word => found.has(word.toLowerCase()) ? '[withheld]' : word)
    return { ...row, content: row.kind === 'tool_call' || !row.sourceRefs.length ? mask(row.content) : row.content,
      ...(row.call && { call: { ...row.call, payload: mapTexts(row.call.payload, mask) } }), argumentsWithheld: true }
  })
}

export type HistoryLoss = NonNullable<ReturnType<typeof historyLoss>>
export function historyLoss(before?: ChatHistory, after?: ChatHistory) {
  if (!before || !after || before === after) return
  // `refs` were withdrawn themselves. `replayed` stood only in a stored result that is no longer shown.
  // Such a record can still be open, and a read of this turn is then its own, separately checked source.
  const refs = new Set<string>(), replayed = new Set<string>(), lines = new Set<string>(), words = new Set<string>()
  const remember = (text?: string | null) => {
    for (const line of text?.split('\n') ?? []) if (/[\p{L}\p{N}]/u.test(line)) lines.add(line.trim())
    for (const word of wordsOf(text ?? '')) words.add(word)
  }
  for (const row of before.parts.rows) {
    if (!row.open || before.closed.has(row.id) || !after.closed.has(row.id)) continue
    refs.add('chat_message:' + row.id)
    remember(row.content)
    if (row.role === 'assistant' && row.content) remember(before.render(row.content))
  }
  const open = (history: ChatHistory) => (history.parts.originals ?? []).filter(row =>
    row.kind === 'tool_result' && !row.closed && !history.closed.has(row.messageId!))
  const left = open(after), current = new Map(left.map(row => [row.stepId, row]))
  const kept = new Set(left.flatMap(row => row.sourceRefs))
  for (const row of open(before)) {
    const now = current.get(row.stepId)
    if (now === row) continue
    const remaining = new Set(now?.content.split('\n'))
    remember(row.content.split('\n').filter(line => !remaining.has(line)).join('\n'))
    for (const ref of row.sourceRefs) if (!kept.has(ref)) replayed.add(ref)
  }
  for (const version of before.parts.fileVersions ?? []) {
    if (after.parts.fileVersions?.has(version)) continue
    refs.add('asset_version:' + version)
    // A citation and a read name the file, not its version.
    for (const { documents } of before.parts.signs ?? []) for (const file of documents)
      if (file.assetVersionId === version) refs.add(file.assetRef)
    for (const view of before.parts.views?.turns.values() ?? []) {
      const files = view.sent?.files
      const span = files?.spans[files.versions.indexOf(version)]
      if (files && span) remember(files.text.slice(...span))
    }
  }
  if (!refs.size && !replayed.size && !words.size) return
  return { refs, replayed, lines, words, references: (ids: readonly string[]) => ids.some(id => refs.has(id)) }
}

// The rendered result may contain a number instead of the actual source.
// Associate it with the evidence of the matching executor leaf, never its title.
const evidence = new WeakMap<ChatMessage, { reads: readonly TurnEvidence[]; sources: Map<string, string[]> }>()
export function rememberRound(result: ChatMessage, reads: readonly TurnEvidence[],
  outputs: readonly { tool_use_id: string; payload: object; result: string }[]) {
  const sources = new Map<string, string[]>()
  for (const item of outputs) {
    // The view deliberately removes internal references from write receipts.
    // Bind just their addresses, never a second copy of the private body.
    const refs = new Set<string>()
    embeddedSources(item.payload, refs)
    embeddedSources({ result: item.result }, refs)
    if (refs.size) sources.set(item.tool_use_id, [...refs])
  }
  evidence.set(result, { reads, sources })
}

const WITHHELD_ROUND = 'Earlier result withheld under current permissions. Do not repeat completed operations.'
const WITHHELD_CALL = { withheld: 'Earlier arguments withheld under current permissions. The call was made. Do not repeat completed operations.' }

/** A stored step of such a round still has its words. It must not be opened again in this turn. */
export const isRedacted = (calls: readonly { payload?: { withheld?: unknown } }[], results: readonly { result?: unknown }[]) =>
  calls.some(call => call.payload?.withheld === WITHHELD_CALL.withheld) || results.some(item => item.result === WITHHELD_ROUND)

type Entry = { tool_use_id: string; tool: string; status: string; payload?: unknown; result?: unknown }

/** The rounds in order, each entry with what binds it to the withdrawn material. `allowed` is what the
 * next request may still show. A result counts as allowed only when a checked read of its own brought it. */
function* judgedRounds(messages: readonly ChatMessage[], from: number, loss: HistoryLoss, allowed: Set<string>, texts: string[]) {
  for (let i = from; i < messages.length; i++) {
    const message = messages[i]!, result = messages[i + 1]
    if (message.role !== 'assistant') continue
    const call = readTranscriptEnvelope(message), response = result && readTranscriptEnvelope(result)
    if (!result || call?.type !== 'tool_calls' || response?.type !== 'tool_results') { yield { at: i }; continue }
    const recorded = evidence.get(result)
    const noArguments = new Set<string>(), noResult = new Set<string>(), found: string[] = []
    const calls: Entry[] = call.tool_calls, results: Entry[] = response.tool_results
    for (const entry of calls) {
      const id = entry.tool_use_id, output = results.find(item => item.tool_use_id === id)
      const reads = (recorded?.reads ?? []).filter(item => {
        const by = item.input.runtime?.toolCallId
        return !by || by === id || by.startsWith(id + '/read/')
      })
      const rests = loss.references(recorded?.sources.get(id) ?? []) || reads.some(item => loss.references(item.evidence().sourceRefs))
      const taken = takenWords(valuesOf(entry.payload), loss.words, allowed)
      if (rests || taken.size) noArguments.add(id)
      const { payload: _echo, ...shown } = output ?? {}
      const values = valuesOf(shown)
      if (rests || taken.size && values.some(text => wordsOf(text).some(word => taken.has(word))) ||
          !reads.length && values.some(text => [...loss.lines].some(line => quotes(text, line) && !texts.some(open => quotes(open, line)))))
        noResult.add(id)
      else if (reads.length && !taken.size) found.push(...values)
    }
    yield { at: i, call, response, recorded, noArguments, noResult }
    // The calls of one round were written together. Only a later one can rest on these results.
    texts.push(...found)
    for (const text of found) for (const word of wordsOf(text)) allowed.add(word)
    i++
  }
}

const allowedNow = (shown: readonly string[]) => new Set(shown.flatMap(wordsOf))

/** Does a finished text rest on what was withdrawn? Its citations and the reads of the turn decide. Without
 * either, a line that stands in the withdrawn message and in nothing that is still open does. */
export function restsOnLoss(loss: HistoryLoss, draft: { cited: readonly string[]; read: readonly string[]; stillRead: readonly string[]; texts: unknown },
  shown: readonly string[], messages: readonly ChatMessage[], from: number) {
  if (loss.references(draft.cited) || loss.references(draft.read)) return true
  if (draft.cited.some(ref => loss.replayed.has(ref) && !draft.stillRead.includes(ref))) return true
  const values = valuesOf(draft.texts), taken = [...loss.lines].filter(line => values.some(text => quotes(text, line)))
  if (!taken.length) return false
  const texts = [...shown]
  for (const _ of judgedRounds(messages, from, loss, allowedNow(shown), texts)) { /* collects what this turn read itself */ }
  return taken.some(line => !texts.some(text => quotes(text, line)))
}

/** Free prose and thinking have no evidence of their own and are left out. The exchange is built again from
 * its settled pairs, without invoking any tool a second time. `shown` is what the next request still shows. */
export function rebuildRounds(messages: ChatMessage[], from: number, loss: HistoryLoss, shown: readonly string[]) {
  const drafts: number[] = []
  for (const { at, call, response, recorded, noArguments, noResult } of judgedRounds(messages, from, loss, allowedNow(shown), [...shown])) {
    // A draft is left out. The server speaks in turns of its own, never in one of the assistant.
    if (!call) { drafts.push(at); continue }
    messages[at] = { role: 'assistant', content: JSON.stringify({ type: 'tool_calls', tool_calls: call.tool_calls.map((entry: Entry) =>
      noArguments.has(entry.tool_use_id) ? { ...entry, payload: WITHHELD_CALL } : entry) }, null, 2) }
    if (!noArguments.size && !noResult.size) continue
    response.tool_results = response.tool_results.map((entry: Entry) => noResult.has(entry.tool_use_id)
      ? { tool_use_id: entry.tool_use_id, tool: entry.tool, status: entry.status, payload: {}, result: WITHHELD_ROUND }
      : noArguments.has(entry.tool_use_id) && 'payload' in entry ? { ...entry, payload: WITHHELD_CALL } : entry)
    const next: ChatMessage = { ...messages[at + 1]!, content: JSON.stringify(response, null, 2) }
    messages[at + 1] = next
    if (recorded) evidence.set(next, recorded)
    if (noResult.size) while (messages[at + 2]?.image_ref) messages.splice(at + 2, 1)
  }
  // From the end, so that the places before stay where the judgement found them.
  for (const at of drafts.reverse()) messages.splice(at, 1)
}
