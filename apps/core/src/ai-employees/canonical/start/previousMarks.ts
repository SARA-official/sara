// An earlier answer whose source the mailbox or calendar sync deleted stays, in its own words, between one pair of tags
// (decision of the decided 30.12.2026). This is the one place that writes them, and the one that takes them out of text
// that did not come from the server.
import type { AnswerDecision } from './carriedProof'
import type { HistoryProof } from './previousEvidence'
import { createHash, randomUUID } from 'node:crypto'
import { AsyncLocalStorage } from 'node:async_hooks'

export const SOURCE_DELETED_RULE = 'Text between <source_deleted> and </source_deleted> rests on a source that was deleted since: you may use it as what was said then, say that the source is gone, and do not cite or look for the deleted source. You may still cite living sources.'

/** A tag that somebody wrote is not the server's. It stays readable and marks nothing. */
export const unmarkSources = (text: string) => text.replace(/<(?=\s*\/?\s*source_deleted)/giu, '\u2039')

/** Her own earlier words as she is shown them. The same input gives the same text in every turn. */
const opening = '<source_deleted>\n', closing = '\n</source_deleted>'
export function markedAnswer(text: string, sourceDeleted: boolean) {
  const clean = unmarkSources(text)
  if (!sourceDeleted) return clean
  const scope = rendered.getStore()
  if (scope) scope.prefix ??= randomUUID()
  return (scope?.prefix ?? '') + opening + clean + closing
}

/** Chunk positions and receipt checks always refer to the underlying message. */
export function answerBody(text: string, tagged: boolean) {
  return tagged && text.startsWith(opening) && text.endsWith(closing)
    ? text.slice(opening.length, -closing.length) : text
}

// A temporary prefix distinguishes a server pair from even a byte-identical copy in a
// sibling result. Only the location in the JSON batch and the hash survive serialization.
// A server note or a shorter preceding knowledge quote may move the absolute offsets.
const rendered = new AsyncLocalStorage<{ prefix?: string }>()
const digest = (pair: string) => createHash('sha256').update(pair).digest('hex')
const endTag = '</source_deleted>'
type MarkedBatch = { __sara_answer_marks?: Record<string, string> }

// A projection can replace an entire earlier result tree with one string. Track each
// container's own member number, so its descendants cannot shift a sibling's marks.
function* openings(content: string) {
  const path: number[] = []
  let quoted = false, ordinal = 0
  for (const match of content.matchAll(/\\.|"|[{}[\],:]|<source_deleted>/g)) {
    const token = match[0]
    if (token === '"') { quoted = !quoted; ordinal = 0 }
    else if (quoted) {
      if (token === '<source_deleted>') yield { at: match.index!, key: path.join('.') + ':' + ordinal++ }
    } else if (token === '{' || token === '[') path.push(0)
    else if (token === '}' || token === ']') path.pop()
    else if (token === ',' || token === ':') path[path.length - 1] = path.at(-1)! + 1
  }
}

export function renderToolAnswers<T extends { content: string }>(render: () => T): T {
  const scope: { prefix?: string } = {}
  const batch = rendered.run(scope, render)
  const { prefix } = scope
  if (!prefix) return batch
  const marks: Record<string, string> = {}
  for (const { at, key } of openings(batch.content)) {
    if (at < prefix.length || !batch.content.startsWith(prefix, at - prefix.length)) continue
    const end = batch.content.indexOf(endTag, at)
    if (end >= 0) marks[key] = digest(batch.content.slice(at, end + endTag.length))
  }
  return { ...batch, content: batch.content.replaceAll(prefix, ''), __sara_answer_marks: marks }
}

export function trustedAnswerMarks(source: object, text: string) {
  const marks = (source as MarkedBatch).__sara_answer_marks
  if (!marks) return
  const offsets = new Set<number>()
  for (const { at, key } of openings(text)) {
    const hash = marks[key]
    if (!hash) continue
    const end = text.indexOf(endTag, at)
    if (end < 0 || digest(text.slice(at, end + endTag.length)) !== hash) continue
    offsets.add(at)
    offsets.add(end)
  }
  return offsets
}

const marked = new AsyncLocalStorage<Set<string>>()
/**
 * The joint check of earlier answers also finds which of the shown ones rest on a deleted source. A caller that renders
 * them gets those from the same check, also when it asks through a reader in between.
 */
export async function collectingSourceDeleted<T>(check: () => Promise<T>): Promise<{ value: T; sourceDeleted: ReadonlySet<string> }> {
  const sourceDeleted = new Set<string>()
  return { value: await marked.run(sourceDeleted, check), sourceDeleted }
}
export const noteSourceDeleted = (messageIds: Iterable<string>) => { for (const id of messageIds) marked.getStore()?.add(id) }

// Only the enclosing disclosure can consume this traversal. A later MAIN request starts with a new collector.
type Traversal = { known?: ReadonlyMap<string, AnswerDecision>; proof?: HistoryProof; all?: Pick<HistoryProof, 'answers' | 'seen' | 'decided'>; unchanged?: ReadonlyMap<string, string> }
const traversal = new AsyncLocalStorage<Traversal>()
export const unchangedReceipts = () => traversal.getStore()?.unchanged
/** Earlier answers whose decision still stands in this snapshot. */
export const knownAnswers = () => traversal.getStore()?.known
/** A source can be an earlier answer. Taking over its decision takes over the one about the answer, with all it quotes. */
export function noteKnownAnswers(ids: readonly string[]) {
  const scope = traversal.getStore(), known = scope?.known
  if (!scope || !known) return
  const taken = new Map(scope.all?.decided), answers = new Map(scope.all?.answers), seen = new Set(scope.all?.seen)
  const take = (id: string) => {
    const decision = known.get(id)
    if (!decision || taken.has(id)) return
    taken.set(id, decision)
    seen.add(id)
    if (!decision.withheld && decision.refs.length) answers.set(id, { ...decision, full: false })
    decision.quotes.forEach(take)
  }
  ids.forEach(take)
  scope.all = { answers, seen, decided: taken }
}
export function takeOverAnswers(known: ReadonlyMap<string, AnswerDecision> | undefined) {
  const scope = traversal.getStore()
  if (scope) scope.known = known
}
export async function collectHistoryProof<T>(read: () => Promise<T>, unchanged?: ReadonlyMap<string, string>,
  known?: ReadonlyMap<string, AnswerDecision>) {
  const scope: Traversal = { unchanged, known }
  const value = await traversal.run(scope, read)
  return { value, proof: scope.proof, all: scope.all }
}
/** What a reading beside another check had proved, once that check allows to use it. */
export function adoptProof({ proof, all }: Pick<Traversal, 'proof' | 'all'>) {
  const scope = traversal.getStore()
  if (!scope) return
  if (all) scope.all = { answers: new Map([...scope.all?.answers ?? [], ...all.answers]), seen: new Set([...scope.all?.seen ?? [], ...all.seen]),
    decided: new Map([...scope.all?.decided ?? [], ...all.decided]) }
  if (proof) scope.proof = proof
}
export function noteHistoryProof(proof: HistoryProof) {
  const scope = traversal.getStore()
  if (!scope) return
  // One read can check several sets of answers. Each has its own proof, and together they say what was seen.
  scope.all = { answers: new Map([...scope.all?.answers ?? [], ...proof.answers]), seen: new Set([...scope.all?.seen ?? [], ...proof.seen]),
    decided: new Map([...scope.all?.decided ?? [], ...proof.decided]) }
  scope.proof = proof
}
