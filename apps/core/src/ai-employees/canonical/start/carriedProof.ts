// What one turn proved about the sources of its stored results and earlier answers, handed on to the next turn of the
// same chat together with the conversation it sent (sentConversation.ts). It names references, versions of rows and decisions, never a title or a word. The next start reads the same
// rows again in its own snapshot and takes over a decision only where every row it rested on still has its version.
// Everything else, a changed row, a new result, another reader, another release, is checked in full.
import { createHash } from 'node:crypto'
import type { Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { withoutRow, type DisclosureKeys, type DisclosureRead, type DisclosureVersions } from '../../../db/operations/chatDisclosureRows'
import type { ChatSourceKey } from '../../../db/operations/chatSource'
import { isDevelopmentOwner } from '../../../services/read-adapters/developmentOwner'
import { isOwnWork } from '../../../services/MailboxReadAccess'

/** `beside` are further records or rows that decided with the source. */
export type SourceDecision = { open: boolean; mark?: string; beside?: string[] }
/** The sources of an answer. `withheld` names what it lost. `deleted`: it rests on something the sync deleted. */
export type AnswerDecision = { refs: string[]; quotes: string[]; pages: string[]; binding?: string; withheld?: string[]; deleted?: true }
export type CarriedProof = {
  schema: 'sara.chat-source-proof.v1'
  release: string
  reader: string
  /** The turn that proved it. Only what stood before it is covered. */
  turn: string
  message: string
  keys: Omit<DisclosureKeys, 'steps'>
  chat: string
  writes: string | null
  /** The open steps with the rows of their run and program. */
  steps: Record<string, string>
  rows: Record<string, string>
  sources: Record<string, SourceDecision>
  answers: Record<string, AnswerDecision>
  /** Sources that no row decides about. */
  unsettled: string[]
}
export type KnownSources = { sources: ReadonlyMap<string, SourceDecision>; answers: ReadonlyMap<string, AnswerDecision>
  /** What else stood when it was proved: the messages, turns and runs of the chat, one reference, the writes of unanswered turns, the steps. */
  chat: boolean; same: (ref: string) => boolean; writes: boolean; steps: Record<string, string> | null
  /** What the statement read. The proof of this turn, on the same snapshot, does not read it again. */
  read?: DisclosureRead }

const rowRef = /^(?:[a-z_]+:[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}|artifact:[^\0]+)$/i
const digest = (value: string) => createHash('sha256').update(value).digest('base64url').slice(0, 22)
const canonical = (ref: string) => ref.toLowerCase().replace(/^person:/, 'contact:')

/** The version of the rows behind one reference. Nothing when the statement holds no row that could show a change. */
export function rowVersion(ref: string, { records, units }: Pick<DisclosureVersions, 'records' | 'units'>): string | undefined {
  if (ref.startsWith('atomic_unit:')) return units?.[ref]
  const own = records?.[ref], other = records?.[canonical(ref)]
  if (own === 'copy' || other === 'copy') return
  if (/^(chat_message|chat_thread):/.test(ref)) return 'chat:' + (own ?? '')
  return own || other ? own + '|' + other : undefined
}

function proofReader(key: ChatSourceKey, role: string | undefined) {
  const { tenantId, actorId, threadId, sessionId, agentId } = key
  return digest(JSON.stringify([tenantId, actorId, threadId, sessionId, agentId, role, isOwnWork(), isDevelopmentOwner({ tenantId, userId: actorId })]))
}

/** Bound to the snapshot in which the readers decided. Nothing without a named release: another one can decide differently. */
export function proofOf(key: ChatSourceKey, role: string | undefined, keys: DisclosureKeys, versions: DisclosureVersions,
  sources: ReadonlyMap<string, SourceDecision>, answers: ReadonlyMap<string, AnswerDecision>): CarriedProof | undefined {
  const release = process.env.BUILD_COMMIT
  if (!release || !versions.earlier) return
  const rows: Record<string, string> = {}
  for (const ref of keys.refs) {
    const version = rowVersion(ref, versions)
    if (version) rows[ref] = digest(version)
  }
  // Without a version nothing could show a change. Such a source or answer is asked again.
  const versioned = (ref: string) => withoutRow.test(ref) || rows[ref] !== undefined
  const kept = new Map([...answers].filter(([, answer]) => answer.refs.every(versioned)))
  for (let before = -1; before !== kept.size;) {
    before = kept.size
    for (const [id, answer] of kept) if (!answer.quotes.every(quote => kept.has(quote))) kept.delete(id)
  }
  const decided = [...sources].filter(([ref, { open, beside = [] }]) => (versioned(ref) || !open && ref.startsWith('atomic_unit:')) && beside.every(versioned))
  const { steps: _steps, ...asked } = keys
  const proof: CarriedProof = { schema: 'sara.chat-source-proof.v1', release, reader: proofReader(key, role), turn: key.turnId, message: key.messageId,
    keys: asked, chat: versions.earlier, writes: versions.writes, steps: Object.fromEntries(Object.entries(versions.steps ?? {}).map(([id, version]) => [id, digest(version)])), rows, sources: Object.fromEntries(decided), answers: Object.fromEntries(kept), unsettled: [] }
  // Only what would stand by the very rows it was proved with is handed on. The rest is named, so its own reader is asked.
  const stands = standing(proof, versions)
  return { ...proof, sources: Object.fromEntries(stands.sources), answers: Object.fromEntries(stands.answers),
    unsettled: [...sources.keys()].filter(ref => !stands.sources.has(ref)) }
}

/** Another release, another person or another role decides anew. */
export const canStand = (key: ChatSourceKey, role: string | undefined, proof: CarriedProof) => proof.schema === 'sara.chat-source-proof.v1' &&
  !!process.env.BUILD_COMMIT && proof.release === process.env.BUILD_COMMIT && proof.reader === proofReader(key, role)

/** Of the decisions of an earlier turn the ones that still stand, by one statement over the rows they rested on. */
export async function knownSources(db: Kysely<Database>, key: ChatSourceKey, role: string | undefined, proof: CarriedProof): Promise<KnownSources | undefined> {
  if (!canStand(key, role, proof)) return
  const { disclosureQuery } = await import('../../../db/operations/chatDisclosureRows')
  const steps = Object.keys(proof.steps)
  const read = await disclosureQuery(db, { ...key, turnId: proof.turn, messageId: proof.message }, { ...proof.keys, steps }, '')
  const live = await read(db)
  return { ...standing(proof, live), read: { refs: new Set(proof.keys.refs), steps: new Set(steps), live } }
}

/** The decisions as they were proved, for a reading that is only used when the comparison finds every one of them unchanged. */
export const standsAsProved = (proof: CarriedProof): KnownSources => ({ sources: new Map(Object.entries(proof.sources)), answers: new Map(Object.entries(proof.answers)),
  chat: true, same: () => true, writes: true, steps: null })

export function standing(proof: CarriedProof, live: DisclosureVersions): KnownSources {
  // Every message, answer, run and page of the chats involved, up to the turn that proved it.
  const chat = live.earlier === proof.chat
  const same = (ref: string) => {
    if (withoutRow.test(ref)) return true
    if (!rowRef.test(ref)) return false
    if (/^(chat_message|chat_thread):/.test(ref) && !chat) return false
    const version = rowVersion(ref, live)
    return version !== undefined && proof.rows[ref] === digest(version)
  }
  const answers = new Map<string, AnswerDecision>()
  if (chat) for (let before = -1; before < answers.size;) {
    before = answers.size
    for (const [id, answer] of Object.entries(proof.answers)) if (!answers.has(id) && answer.refs.every(same) &&
        answer.quotes.every(quote => answers.has(quote))) answers.set(id, answer)
  }
  // Two answers that quote each other were decided together. Above neither becomes the first, so both are asked again.
  const sources = new Map<string, SourceDecision>()
  for (const [ref, decision] of Object.entries(proof.sources)) {
    // An entry the reader could not see and still cannot see has no version either time.
    const unseen = !decision.open && ref.startsWith('atomic_unit:') && !proof.rows[ref] && !live.units?.[ref]
    if (!unseen && !same(ref) || !(decision.beside ?? []).every(same)) continue
    const answered = [ref, ...decision.beside ?? []].filter(part => live.records?.[part] === 'answer').map(part => part.slice('chat_message:'.length))
    if (answered.some(id => !answers.has(id))) continue
    sources.set(ref, decision)
  }
  return { sources, answers, chat, same, writes: live.writes === proof.writes,
    steps: live.steps && Object.fromEntries(Object.entries(live.steps).map(([id, version]) => [id, digest(version)])) }
}
