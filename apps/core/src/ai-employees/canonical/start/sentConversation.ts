// The conversation of a chat as it was last sent, kept once per chat and replaced by every turn. The next start takes it
// over unchanged, so nothing of it is loaded, checked or written again, and only appends the exchange since. It is taken
// only when one statement in the start's own snapshot finds every row it rested on at the version it was proved with.
// In every doubt the caller builds the conversation anew from the stored steps. Nothing is ever sent from here unchecked.
import { createHash, randomUUID } from 'node:crypto'
import type { Kysely } from 'kysely'
import type { ChatMessage } from '../../../ai-runtime/messages/chatTurnTypes'
import type { Database } from '../../../config/database'
import type { ChatHistoryRow } from '../../../db/operations/chatHistory'
import type { ChatSourceKey } from '../../../db/operations/chatSource'
import { withoutRow } from '../../../db/operations/chatDisclosureRows'
import { collectViews } from '../runtime/chatStepViews'
import type { Original } from '../runtime/compactedTurns'
import { runtimeEventDedupId } from '../runtime/emitRuntimeEvent'
import { historicalArguments, restoreHistoricalArguments } from '../runtime/replayMaskingNote'
import { wordsOf } from '../runtime/withdrawnHistory'
import type { ChatSigns } from '../session/knowledgeCitations'
import type { AnswerDecision, CarriedProof, SourceDecision } from './carriedProof'
import type { ChatHistory } from './chatHistory'

const SCHEMA = 'sara.chat-sent-conversation.v1', BLOCK = 'chat_sent_conversation'

type StoredResult = Pick<Original, 'stepId' | 'runId' | 'callId' | 'messageId' | 'tool' | 'at' | 'turn' | 'position' | 'rowBound' | 'closed' | 'disclosure' | 'partial' |
  'failed' | 'argumentsWithheld' | 'withdrawn'> & { refs: number[]; parents?: number[] }
type Stored = {
  schema: typeof SCHEMA
  proof: CarriedProof
  turns: ChatMessage[]
  /** The arguments the model wrote where the kept call has its resolved references. */
  written: [number, Record<string, unknown>[]][]
  positions: [string, number][]
  intact: boolean
  rows: (Omit<ChatHistoryRow, 'at'> & { at: string })[]
  refs: string[]
  results: StoredResult[]
  signs: ChatSigns[]
  lines: [string, string][]
  named: string[]
  deleted: string[]
  refused: string[]
  closed: string[]
  /** The records in the order of the signs that stand in the answers. */
  records: string[]
  files: [string, string[]][]
  images: [string, string, string, string][]
  copies: [string, string, string][]
  shown: string[]
  /** What the server still has to say after the last turn. The next turn of the user begins with it. */
  pending?: string[]
  /** Words of withdrawn results, only as digests: a later call that quotes one loses it. */
  salt: string
  lost: string[]
}
export type SentConversation = Pick<Stored, 'pending' | 'positions' | 'intact' | 'closed' | 'records' | 'files' | 'images' | 'copies' | 'shown' | 'salt'> & {
  proof: CarriedProof
  turns: readonly ChatMessage[]
  rows: readonly ChatHistoryRow[]
  originals: readonly Original[]
  signs: readonly ChatSigns[]
  lines: ReadonlyMap<string, string>
  named: ReadonlySet<string>
  deleted: ReadonlySet<string>
  lost: ReadonlySet<string>
}

const blockId = (key: Pick<ChatSourceKey, 'tenantId' | 'sessionId'>) => runtimeEventDedupId('chat-sent-conversation', key.tenantId, key.sessionId)
const wordDigest = (salt: string, word: string) => createHash('sha256').update(salt + word).digest('base64url').slice(0, 12)
export const lostWord = (sent: Pick<SentConversation, 'salt' | 'lost'>, word: string) => sent.lost.size > 0 && sent.lost.has(wordDigest(sent.salt, word))

/** What the next turn may take over. Nothing without a proof of every source, or while files wait for their check. */
export function conversationToKeep(history: ChatHistory, proof: CarriedProof, records: readonly string[]): string | undefined {
  const { parts, turns, profile, positions } = history, sent = parts.sent
  if (!turns.length || !turns[0]!.content.startsWith(profile)) return
  const refs = new Map<string, number>()
  const at = (ref: string) => { if (!refs.has(ref)) refs.set(ref, refs.size); return refs.get(ref)! }
  const unsettled = new Set(proof.unsettled)
  const versioned = (ref: string) => !unsettled.has(ref) && (withoutRow.test(ref) || proof.rows[ref] !== undefined)
  const results = (parts.originals ?? []).flatMap((row): StoredResult[] => row.kind !== 'tool_result' ? [] : [{ stepId: row.stepId, runId: row.runId, callId: row.callId,
    messageId: row.messageId, tool: row.tool, at: row.at, turn: row.turn, position: row.position, rowBound: row.rowBound && [...row.sourceRefs, ...row.parents ?? []].every(versioned), closed: row.closed, disclosure: row.disclosure,
    partial: row.partial, failed: row.failed, argumentsWithheld: row.argumentsWithheld, withdrawn: row.withdrawn, refs: row.sourceRefs.map(at), ...row.parents && { parents: row.parents.map(at) } }])
  const views = [...parts.views?.turns ?? []].filter(([question]) => !history.closed.has(question))
  const salt = sent?.salt ?? randomUUID()
  const lost = new Set([...sent?.lost ?? [], ...[...new Set((parts.lost ?? []).flatMap(wordsOf))].map(word => wordDigest(salt, word))])
  const stored: Stored = { schema: SCHEMA, proof,
    turns: turns.map(({ role, content, image_ref }, index) => ({ role, content: index ? content : content.slice(profile.length), ...image_ref && { image_ref } })),
    written: turns.flatMap((turn, index) => { const shown = historicalArguments(turn); return shown ? [[index, shown] as [number, Record<string, unknown>[]]] : [] }),
    positions: [...positions], intact: history.intact, pending: history.pending,
    rows: parts.rows.map(row => ({ ...row, at: row.at.toISOString() })), refs: [], results, signs: [...parts.signs ?? []], lines: [...parts.lines], named: [...parts.named],
    deleted: [...parts.sourceDeleted], refused: parts.refused, closed: [...history.closed], records: [...records],
    files: [...sent?.files ?? [], ...views.flatMap(([question, { sent: own }]) => own?.files ? [[question, own.files.versions] as [string, string[]]] : [])],
    images: [...sent?.images ?? [], ...views.flatMap(([question, { run, messages }]) => messages.flatMap(({ image_ref: image }) =>
      image ? [[question, run, image.asset_version_id, image.asset_id] as [string, string, string, string]] : []))],
    copies: [...sent?.copies ?? [], ...views.flatMap(([, view]) => view.sent?.copies ?? [])],
    shown: [], salt, lost: [...lost] }
  const placed = new Set([...stored.files.flatMap(([, versions]) => versions), ...stored.images.map(([, , version]) => version)])
  stored.shown = [...parts.fileVersions ?? []].filter(version => placed.has(version))
  stored.refs = [...refs.keys()]
  return JSON.stringify(stored)
}

/** One row per chat. It is no checkpoint and belongs to no turn: a missing or older one only costs the next start time. */
export async function keepConversation(db: Kysely<Database>, key: Pick<ChatSourceKey, 'tenantId' | 'sessionId'>, content: string) {
  const id = blockId(key), metadata = { schema: SCHEMA, sha256: createHash('sha256').update(content).digest('hex') }
  await db.insertInto('agent_session_context_block').values({ id, tenant_id: key.tenantId, session_id: key.sessionId, block_type: BLOCK, generation: 0,
    content, metadata, created_at: new Date() })
    .onConflict(conflict => conflict.column('id').doUpdateSet({ content, metadata })
      .where('agent_session_context_block.tenant_id', '=', key.tenantId).where('agent_session_context_block.session_id', '=', key.sessionId)).execute()
}

export async function readKeptConversation(db: Kysely<Database>, key: Pick<ChatSourceKey, 'tenantId' | 'sessionId'>): Promise<SentConversation | undefined> {
  const row = await db.selectFrom('agent_session_context_block').select(['content', 'metadata']).where('id', '=', blockId(key))
    .where('tenant_id', '=', key.tenantId).where('session_id', '=', key.sessionId).where('block_type', '=', BLOCK).executeTakeFirst()
  if (!row || row.metadata?.schema !== SCHEMA || row.metadata.sha256 !== createHash('sha256').update(row.content).digest('hex')) return
  return keptConversation(row.content)
}

export function keptConversation(content: string): SentConversation | undefined {
  let stored: Stored
  try { stored = JSON.parse(content) } catch { return }
  if (stored.schema !== SCHEMA || !stored.proof) return
  for (const [index, shown] of stored.written) restoreHistoricalArguments(stored.turns[index]!, shown)
  const starts = new Map(stored.positions), ends = new Map(stored.positions.map(([question], index) => [question, stored.positions[index + 1]?.[1] ?? stored.turns.length]))
  // The words of a result stand in the turns. They are looked up only when something was withdrawn and has to be compared.
  const views = new Map<string, Map<string, string>>()
  const words = ({ messageId, runId, callId, stepId }: StoredResult) => {
    if (!messageId || !runId) return ''
    if (!views.has(messageId)) {
      const shown = new Map<string, string>()
      collectViews(shown, runId, stored.turns.slice(starts.get(messageId), ends.get(messageId)))
      views.set(messageId, shown)
    }
    return (views.get(messageId)!.get(runId + ':' + (callId ?? stepId)) ?? '').replace(/^Reconstructed from the stored step\. The original model view was not recorded\.\n/, '')
  }
  const originals = stored.results.map((row): Original => {
    const { refs, parents, ...own } = row
    return Object.defineProperty({ ...own, kind: 'tool_result' as const, sourceRefs: refs.map(at => stored.refs[at]!), ...parents && { parents: parents.map(at => stored.refs[at]!) } },
      'content', { enumerable: false, get: () => row.closed ? '' : words(row) }) as unknown as Original
  })
  return { ...stored, rows: stored.rows.map(row => ({ ...row, at: new Date(row.at) })), originals, lines: new Map(stored.lines), named: new Set(stored.named), deleted: new Set(stored.deleted), lost: new Set(stored.lost) }
}

/** Every step of it whose rows alone do not decide. Its own reader is asked, as in every check before a send.
 * Nothing when a row behind the conversation has changed: then it is built anew. */
export function stepsToAsk(sent: SentConversation, known: { sources: ReadonlyMap<string, SourceDecision>; answers: ReadonlyMap<string, AnswerDecision>
  chat: boolean; same: (ref: string) => boolean; writes: boolean; steps: Record<string, string> | null }): Original[] | undefined {
  const { proof } = sent
  if (!known.chat || !known.writes || ![...sent.named].every(known.same)) return
  if (Object.keys(proof.sources).some(ref => !known.sources.has(ref))) return
  if (Object.keys(proof.answers).some(id => !known.answers.has(id))) return
  const open = sent.originals.filter(row => !row.closed)
  if (open.some(row => !row.stepId || !proof.steps[row.stepId] || proof.steps[row.stepId] !== known.steps?.[row.stepId])) return
  const asked = open.filter(row => !row.rowBound)
  if (open.some(row => row.rowBound && [...row.sourceRefs, ...row.parents ?? []].some(ref => !known.same(ref)))) return
  return asked
}
