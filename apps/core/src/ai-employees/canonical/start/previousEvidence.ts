// Join past, server-issued read paths with live authority. A chat message, a title and
// the result of a guest program are never interchangeable with an original.
import { createHash } from 'node:crypto'
import { workspaceRecordSourceTitle } from '@sara/contracts'
import type { Kysely, Transaction } from 'kysely'
import type { Database } from '../../../config/database'
import { executeReadOnlyDatabaseTransaction } from '../../../config/database-query-access'
import { withheldChatSource, type ChatSourceKey } from '../../../db/operations/chatSource'
import { readOwnKnowledgeChanges } from '../../../db/operations/chatOwnKnowledge'
import { assertObservationPath, historyAnswerReceipts, readChatReadReceipts, type PriorRead } from '../../../db/operations/chatReadReceipts'
import { UNPROVEN_COPY, UNPROVEN_COPY_REASON } from '../../../db/operations/copiedMessages'
import { readDevelopmentEvidence } from '../../../db/operations/developmentEvidence'
import { developmentOriginals, readSearchOriginals } from '../../../db/operations/knowledgeOriginals'
import { sourceRefusal } from '../../../db/operations/sourceRefusal'
import { readableChatMemoryMessages, readableChatMemoryThreads } from '../../../db/repositories/atomicUnitContext'
import { readOncePerSnapshot, snapshotReadKey } from '../../../services/atomic-units/snapshotReadOnce'
import { TENANT_WORKSPACE_KEY } from '../../../services/atomic-units/AtomicUnitStoreDomain'
import type { MeasuredRuns } from '../../../services/read-adapters/chatRunSummary'
import { isOwnWork } from '../../../services/MailboxReadAccess'
import { isDevelopmentOwner } from '../../../services/read-adapters/developmentOwner'
import { basis, versionedKinds } from '../../../db/operations/chatDisclosureRows'
import { developmentProofs } from '../runtime/developmentProofs'
import { disposition } from '../runtime/knowledgeState'
import { knowledgeTime, titleFor } from '../runtime/knowledgePresentation'
import type { CanonicalAgentWorkspaceSourceReference } from '../tools/executor/references'
import { searchContent } from '../runtime/searchContent'
import { isRecord, readableReplaced, recordContents, recordContentsOf, removedByThisTurn, unreadableInEach, type RecordContents } from './previousRecords'
import { withheldReason } from './withheldReason'
import { priorTranscript } from './previousTranscript'
import { literal } from './firstInputMarkdown'
import type { AnswerDecision } from './carriedProof'
import { goneSaid, goneSources, type GoneSource } from './previousGone'
import { asTheReader } from './previousReader'
import { collectingSourceDeleted, noteHistoryProof, knownAnswers, noteSourceDeleted, unchangedReceipts } from './previousMarks'
import { previousEvidenceMarkdown, priorDevelopmentIndex, priorEvidenceScope, priorMailDisplayScope, type PriorItem } from './previousEvidenceMarkdown'

type Db = Transaction<Database>

/** One traversal of the messages actually checked by the gateway. The preceding answer can also
 * refer to them through a measurement, a quoted transcript or a field inside another record. */
/** `decided` is what the next turn may take over: every answer looked at, with the rows that decided. */
export type HistoryProof = {
  tenantId: string
  actorId: string
  answers: ReadonlyMap<string, AnswerRows>
  seen: ReadonlySet<string>
  decided: ReadonlyMap<string, AnswerDecision>
  runs: MeasuredRuns
  chats?: Awaited<ReturnType<typeof readChatOriginals>> & { lookup: string }
  deleted: ReadonlySet<string>
  closedFor: (ancestors: ReadonlySet<string>) => Set<string>
}
type Joined = () => Promise<HistoryProof | undefined>
const path = /^(atomic_unit|email_message|chat_thread|chat_message):([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/
const priorReplacedTitle = /^Replaced entry, no longer valid(?: · |$)/u
const priorObservationTitle = /^Observation · /u
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const id = (row: PriorRead) => row.ref.split(':')[1]!
/** Several answers can cite the same entry. */
const idsOf = (rows: readonly PriorRead[]) => [...new Set(rows.map(id))]
type Receipt = PriorRead & { contents?: RecordContents }

// Only addresses leave the authorization pass. Keep the receipt even for a missing lookup:
// a later insertion under this key can change what an earlier answer may say.
export type AnswerRows = { refs: string[]; quotes: string[]; pages: string[]; full: boolean; binding?: string }
const receiptBinding = (rows: Receipt[]) => createHash('sha256').update(JSON.stringify(rows)).digest('hex')
function answerRows(receipts: Receipt[], covered: (row: Receipt) => boolean, besides: (row: Receipt) => string[], history = false): AnswerRows {
  return {
    refs: [...new Set(receipts.flatMap(row => [row.ref, ...row.contents?.inside ?? [], ...row.transcript?.map(part => part.ref) ?? [], ...besides(row)]))],
    quotes: quotedAnswers(receipts),
    pages: [...new Set(receipts.flatMap(row => [row.receipt, row.cardReceipt, row.contents?.receipt])
      .filter((id): id is string => !!id && uuid.test(id)))],
    full: !receipts.every(covered),
    binding: history ? receiptBinding(receipts) : undefined,
  }
}

const direct = new WeakMap<object, AnswerRows>()
export const priorRows = (evidence: object | null) => evidence ? direct.get(evidence) : undefined

export async function authorizedMail(tx: Db, key: Pick<ChatSourceKey, 'tenantId' | 'actorId'>, rows: readonly Pick<PriorRead, 'ref'>[],
  threadRefs: readonly string[] = []) {
  if (!rows.length && !threadRefs.length) return new Set<string>()
  const { EmailRetrievalGatewayService } = await import('../../../services/retrieval/EmailRetrievalGatewayService')
  // Both the preceding answer and history may ask about the same set. Share
  // only the refusal on the very same registered snapshot and mailbox scope.
  const messages = rows.map(row => row.ref), threads = [...threadRefs]
  const lookup = snapshotReadKey('authorizedMail', [key.tenantId, key.actorId, isOwnWork(),
    [...new Set(messages)].sort(), [...new Set(threads)].sort()])
  const refused = new Set(await readOncePerSnapshot(tx, lookup, () =>
    new EmailRetrievalGatewayService(tx).refusedSourceRefs({ tenantId: key.tenantId, userId: key.actorId, messages, threads })))
  return new Set([...messages, ...threads].filter(ref => !refused.has(ref)))
}

const citationNumber = (value: unknown): value is number =>
  typeof value === 'number' && Number.isInteger(value) && value > 0 && value <= 999_999

// Computed once over all receipts, so a later revocation cannot move another number
// or turn an ambiguous one into a unique one.
function storedNumbers(receipts: PriorRead[]) {
  const claims = receipts.flatMap(row => citationNumber(row.citationNumber) ? [{ ref: row.ref, number: row.citationNumber }] : [])
  const byRef = new Map(claims.filter(claim => claims.every(other =>
    (other.ref === claim.ref) === (other.number === claim.number))).map(claim => [claim.ref, claim.number]))
  const ceiling = receipts.flatMap(row => [row.citationNumber, row.numberCeiling]).filter(citationNumber)
    .reduce((high, number) => Math.max(high, number), 0)
  return { byRef, ceiling }
}

/** The stored receipts of an answer, each record with what stood in it. */
async function withContents(tx: Db, key: ChatSourceKey, receipts: PriorRead[]): Promise<Receipt[]> {
  return addContents(receipts, await recordContents(tx, key, receipts))
}
const addContents = (receipts: PriorRead[], contents: ReadonlyMap<string, RecordContents>): Receipt[] =>
  contents.size ? receipts.map(row => contents.has(row.ref) ? { ...row, contents: contents.get(row.ref)! } : row) : receipts

/** Carrier scope and knowledge origins are part of the lookup. A transcript alone cannot admit an origin. */
async function readChatOriginals(tx: Db, key: ChatSourceKey, chatIds: string[], originalsInChat: string[], messageIds: string[]) {
  const actor = { tenantId: key.tenantId, userId: key.actorId, workspace: TENANT_WORKSPACE_KEY }
  const chats = chatIds.length ? await readOncePerSnapshot(tx, snapshotReadKey('priorChatTitles', [actor, chatIds]),
    () => readableChatMemoryThreads(tx, actor).select(['thread.id', 'thread.title'])
      .where('thread.owner_user_id', '=', actor.userId).where('thread.visibility', '=', 'private')
      .where('thread.is_archived', '=', false).where('thread.id', 'in', chatIds).execute()) : []
  const threads = new Map(chats.map(row => [row.id, row.title]))
  const messages = messageIds.length && (threads.size || originalsInChat.length) ? await readableChatMemoryMessages(tx, actor, messageIds)
    .select(['message.id', 'message.thread_id', 'message.role', 'message.content'])
    .where(eb => eb.or([
      ...threads.size ? [eb('thread.id', 'in', [...threads.keys()])] : [],
      ...originalsInChat.length ? [eb.and([eb('message.id', 'in', originalsInChat), eb('message.role', '=', 'user'),
        eb('thread.owner_user_id', '=', actor.userId), eb('thread.visibility', '=', 'private'), eb('thread.is_archived', '=', false),
        eb.not(eb.exists(eb.selectFrom('object_ref as withheld').select('withheld.object_id')
          .where('withheld.tenant_id', '=', key.tenantId).where('withheld.object_type', '=', 'chat_thread')
          .whereRef('withheld.object_id', '=', 'thread.id').where(withheldChatSource(key.actorId))))])] : [],
    ])).where('message.semantic_type', '=', 'plain')
    .where('message.role', 'in', ['user', 'assistant'])
    .where(eb => eb.not(eb.exists(eb.selectFrom('object_ref as withheld').select('withheld.object_id')
      .where('withheld.tenant_id', '=', key.tenantId).where('withheld.object_type', '=', 'chat_message')
      .whereRef('withheld.object_id', '=', 'message.id')
      .where(withheldChatSource(key.actorId))))).orderBy('message.id').execute() : []
  return { threads, messages }
}

function authorize(tx: Db, key: ChatSourceKey, receipts: Receipt[], stored: ReturnType<typeof storedNumbers>,
  ancestors: ReadonlySet<string>, view: 'changes' | 'history', checked: MeasuredRuns = new Map(), again = false,
  /** Several answers checked together. The caller judges the answers quoted in them. */
  together?: readonly (readonly Receipt[])[], joined?: Joined) {
  return asTheReader(tx, key, () => authorizeAsReader(tx, key, receipts, stored, ancestors, view, checked, again, together, joined))
}

async function authorizeAsReader(tx: Db, key: ChatSourceKey, receipts: Receipt[], stored: ReturnType<typeof storedNumbers>,
  ancestors: ReadonlySet<string>, view: 'changes' | 'history', checked: MeasuredRuns, again: boolean,
  together?: readonly (readonly Receipt[])[], joined?: Joined) {
  const actor = { tenantId: key.tenantId, userId: key.actorId, workspace: TENANT_WORKSPACE_KEY }
  const paths = receipts.filter(row => path.test(row.ref) || isRecord(row.ref))
  const blocked = new Set<string>()
  const known = paths.filter(row => uuid.test(id(row)))
  if (known.length) {
    const denied = await tx.selectFrom('object_ref as withheld').select(['object_id', 'object_type'])
      .where('tenant_id', '=', key.tenantId)
      .where('object_type', 'in', [...new Set(known.map(row => row.ref.split(':')[0]!))])
      .where('object_id', 'in', idsOf(known))
      .where(withheldChatSource(key.actorId)).execute()
    for (const row of denied) blocked.add(row.object_type + ':' + row.object_id)
  }
  const eligible = paths.filter(row => !blocked.has(row.ref))
  // All measured answers of these receipts in one step. A caller that checks several answers has read their runs already.
  const measurements = together ? [] : measurementsIn(eligible)
  // A closed record is asked about its parts too: that it was deleted says nothing about what else stood in it.
  const named = paths.filter(row => isRecord(row.ref) && row.contents), open = new Set(named)
  const answers = (together ?? [named]).map(rows => rows.filter(row => open.has(row)))
  const embedded = new Set(named.flatMap(row => row.contents!.inside.filter(ref => ref.startsWith('atomic_unit:')).map(ref => ref.slice(12))))
  const units = eligible.filter(row => row.ref.startsWith('atomic_unit:'))
  const dev = units.filter(row => row.area !== 'knowledge')
  const direct = new Set(idsOf(dev))
  const requested = [...new Set([...direct, ...embedded])]
  const evidence = requested.length && isDevelopmentOwner(actor)
    ? await readDevelopmentEvidence(tx, actor, requested, 'original') : null
  // Embedded entries cannot give a direct citation a different area or a replacement of its own.
  const directPaths = new Set([...direct, ...[...direct].flatMap(id => evidence?.get(id)?.successor ?? [])])
  const originals = evidence && new Map([...evidence].filter(([id]) => directPaths.has(id)))
  const proofs = originals && developmentProofs(originals)
  const personal = new Set(idsOf(units.filter(row => row.area !== 'development' && !originals?.has(id(row)))))
  const wanted = [...new Set([...personal, ...embedded])]
  const trackedUnits = new Map<string, string[]>()
  const checkedKnowledge = wanted.length ? await readSearchOriginals(tx, { ...actor, area: 'knowledge' }, wanted, trackedUnits) : null
  const knowledge = checkedKnowledge && new Map([...checkedKnowledge].filter(([id]) => personal.has(id)))
  const inside = new Set(checkedKnowledge?.keys())
  if (evidence && embedded.size) for (const id of developmentOriginals(evidence, embedded).keys()) inside.add(id)
  const cited = new Set(idsOf(dev.filter(row => (row.cited || again) && proofs?.get(row.ref)?.lifecycle === 'superseded')))
  const older = [...new Set([...cited, ...[...embedded].filter(id => !inside.has(id))])]
  const reopened = await readableReplaced(tx, actor, older, evidence ?? undefined)
  for (const id of reopened.keys()) inside.add(id)
  const replaced = new Map([...reopened].filter(([id]) => cited.has(id)))
  const messagesOnPage = eligible.filter(row => row.ref.startsWith('email_message:')).map(row => row.ref)
  const { lost: lostIn, mail } = await unreadableInEach(tx, key, answers,
    refs => authorizedMail(tx, key, refs.map(ref => ({ ref }))), new Set(), { messages: messagesOnPage, units: inside })
  const lost = lostIn[0] ?? new Map<string, string[]>(), lostOf = new Map(answers.flatMap((rows, index) => rows.map(row => [row, lostIn[index]?.get(row.ref)])))
  const chatIds = idsOf(eligible.filter(row => row.ref.startsWith('chat_thread:')))
  const originalsInChat = idsOf(eligible.filter(row => row.knowledgeMessage && row.ref.startsWith('chat_message:')))
  const messageIds = [...new Set([...originalsInChat, ...eligible.flatMap(row => (row.transcript ?? []).flatMap(part =>
    /^chat_message:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(part.ref)
      ? [part.ref.slice('chat_message:'.length)] : []))])]
  const history = (chatIds.length || messageIds.length || named.length || measurements.length) && joined ? await joined() : undefined
  const proof = history?.tenantId === key.tenantId && history.actorId === key.actorId ? history : undefined
  const lookup = JSON.stringify([chatIds, originalsInChat, messageIds].map(ids => [...new Set(ids)].sort()))
  const originalsInChats = proof?.chats?.lookup === lookup ? proof.chats :
    { lookup, ...await readChatOriginals(tx, key, chatIds, originalsInChat, messageIds) }
  const { threads, messages } = originalsInChats
  const nested = named.flatMap(row => row.contents?.inside.filter(ref => ref.startsWith('chat_message:')) ?? [])
  // The direct evidence reads above run beside the history. Join only here, when we need the
  // authorization of earlier answers. An ancestor must still close every path back to itself.
  const quoted = together ? [] : [...new Set([...messages.filter(message => message.role === 'assistant').map(message => message.id),
    ...nested.map(ref => ref.slice('chat_message:'.length))])]
  const closed = proof?.closedFor(ancestors)
  const runs = measurements.length ? await (await import('../../../services/read-adapters/chatRunSummary'))
    .readAuthorizedRuns(tx, actor, measurements, ancestors, proof?.runs ?? checked) : checked
  const marks = new Set<string>(), hidden = new Set<string>()
  const pending = quoted.filter(message => {
    if (!proof?.seen.has(message)) return true
    if (closed?.has(message)) hidden.add(message)
    else if (proof.deleted.has(message)) marks.add(message)
    return false
  })
  if (pending.length) {
    const asked = await collectingSourceDeleted(() => withheldHistoryAnswers(tx, key.tenantId, key.actorId, pending, ancestors, checked))
    asked.sourceDeleted.forEach(id => marks.add(id))
    for (const id of asked.value.keys()) hidden.add(id)
  }
  if (hidden.size && nested.length) for (const row of named) {
    const denied = row.contents!.inside.filter(ref =>
      ref.startsWith('chat_message:') && hidden.has(ref.slice('chat_message:'.length)))
    if (!denied.length) continue
    lost.set(row.ref, [...new Set([...(lost.get(row.ref) ?? []), ...denied])])
    lostOf.set(row, lost.get(row.ref))
  }
  const authorized = new Map(messages.filter(message => !hidden.has(message.id)).map(message => [message.id, message]))
  const entries: { item: PriorItem & { number: number }; source: CanonicalAgentWorkspaceSourceReference }[] = []
  const retained: Receipt[] = []
  const ownNumbers: number[] = []
  // What each result says, without its number and label. Those follow from the set of results.
  const content = new Map<string, string>()
  const used = new Set<number>()
  // Unmapped results start above every stored number, including revoked holes.
  let next = stored.ceiling
  for (const row of eligible) {
    const ref = row.ref
    const kind = ref.split(':')[0]!
    const proof = proofs?.get(ref)
    const record = originals?.get(id(row)) ?? knowledge?.get(id(row))
    let item: PriorItem
    let url: string | undefined
    if (kind === 'atomic_unit' && record?.original?.trim() && record.support.length) {
      // A selected answer or a completed run is about a past observation. A successor
      // changes its time scope, never its authorization. Only the original and the
      // verified link from the current authorized snapshot can establish history.
      const priorTitle = row.title ?? ''
      const historical = proof?.lifecycle === 'superseded' &&
        (view === 'history' || priorReplacedTitle.test(priorTitle) ||
          (proof.kind === 'event' && priorObservationTitle.test(priorTitle)))
      const since = historical && proof.replacement ? undefined : row.cited ? replaced.get(id(row)) : undefined
      const state = since ? 'superseded' : proof ? disposition(proof, historical ? 'history' : 'changes') : 'current'
      if (state === 'outside_view' || state === 'unverified' || !Number.isFinite(Date.parse(record.observed))) continue
      // An answer can rest on an event under any label of then. One it did not cite is listed only if it was shown as one.
      if (state === 'observation' && !row.cited && !priorObservationTitle.test(priorTitle)) continue
      const title = titleFor(proof ? 'development' : 'knowledge', state, record.observed,
        proof && { author: proof.author, expired: state === 'historical_record' && !proof.validNow })
      // A verified, uncited development result can be reopened by this exact immutable
      // atomic-unit path. Keep the complete original for revalidation, including before egress.
      const indexed = proof && row.area === 'development' && row.receipt && row.cited === false && row.citationNumber == null
      item = { title, original: true, value: record.original, asOf: record.observed, partial: row.partial,
        ...(indexed ? { indexed: true } : {}),
        qualification: [
          since ? 'Replaced since' + (since.newer ? ' by an entry of ' + knowledgeTime(since.newer.observedAt) : '') + '. Read it again before you say how it is now.' : state === 'superseded' && proof?.replacement &&
            'Historical evidence only. Replacement recorded ' + knowledgeTime(proof.replacement.recordedAt, true) + '. The earlier version remains readable.',
          record.disputed ? 'Disputed' : proof?.qualification === 'delivery_gap' ? 'Delivery unconfirmed' : null,
        ].filter(Boolean).join(' ') || null }
    } else if (kind === 'email_message' && mail.has(ref) && (row.title || row.mailHeader)) {
      if (row.mailHeader && row.mailHeader.ref !== ref) continue
      const title = row.title || workspaceRecordSourceTitle(row.mailHeader!, 'de', 'Europe/Vienna')
      const received = row.mailHeader?.received_at
      const sent = row.mailHeader?.sent_at
      item = { title, value: row.excerpt, asOf: row.measured, partial: row.partial,
        mail: { jobs: row.jobs, inactive: row.inactive, unsynced: row.unsynced, complete: row.excerptComplete,
          receivedAt: typeof received === 'string' ? received : null, sentAt: typeof sent === 'string' ? sent : null,
          observation: row.mailObservation } }
    } else if (kind === 'chat_message' && row.receipt && row.measuredAnswer) {
      const measured = row.measuredAnswer
      if (!path.test(measured.thread) || !measured.thread.startsWith('chat_thread:')) continue
      const threadId = measured.thread.slice(12)
      const { runIn } = await import('../../../services/read-adapters/chatRunSummary')
      const run = ancestors.has(id(row)) || closed?.has(id(row)) ? null : runIn(runs, { tenantId: key.tenantId, userId: key.actorId }, { threadId, messageId: id(row) })
      if (!run || measured.question !== 'chat_message:' + run.question || measured.at !== run.started.toISOString() ||
          measured.completed !== run.completed.toISOString()) continue
      url = '/chat?conversation=' + threadId + '&message=' + id(row)
      // A prior broker measurement is scoped to the exact reauthorized run. Do not
      // open another release's logs or infer browser time from message timestamps.
      const server = run.completed.getTime() - run.started.getTime()
      const browser = measured.browserMs
      const recorded = measured.serverMs === server && typeof browser === 'number' && Number.isFinite(browser) && browser >= 0
      item = { title: row.title || 'Completed chat run', asOf: measured.completed, partial: false,
        value: [
          'Server from turn creation to completion: ' + server + ' ms (' + knowledgeTime(measured.at, true) +
            ' to ' + knowledgeTime(measured.completed, true) + ').',
          recorded && 'Browser from stream session start to first rendered text: ' + Number(browser.toFixed(1)) + ' ms.',
          'Prior measurement. Different clock origins. Data version unknown.',
        ].filter(Boolean).join(' ') }
    } else if (kind === 'chat_message' && row.knowledgeMessage && authorized.get(id(row))?.role === 'user') {
      // The record is already in the knowledge result. Retain the checked dependency, never a second quotation.
      retained.push(row)
      content.set(ref, authorized.get(id(row))!.content ?? '')
      continue
    } else if (kind === 'chat_thread' && threads.get(id(row))) {
      const transcript = row.transcript && priorTranscript(ref, row.transcript, authorized, marks)
      if (row.transcript && !transcript) continue
      item = { title: threads.get(id(row))!, value: transcript?.value ?? null, transcriptMarkdown: transcript?.markdown, partial: true, asOf: null,
        qualification: transcript ? 'Previously read messages only. Reopen the chat for additional context.'
          : 'Chat title only. Reopen for exact wording.' }
    } else if (lostOf.get(row)?.length === 0 && row.title) {
      item = { title: row.title, value: null, asOf: null, partial: false, record: kind }
    } else continue
    content.set(ref, (content.get(ref) ?? '') + JSON.stringify(item))
    // This conversation is not a source: no number and no card. It is checked and kept like any other result.
    if (row.own || ref === 'chat_thread:' + key.threadId || url?.startsWith('/chat?conversation=' + key.threadId)) {
      ownNumbers.push(...stored.byRef.has(ref) ? [stored.byRef.get(ref)!] : []); retained.push(row)
      continue
    }
    const title = searchContent(item.title)
    const known = stored.byRef.get(ref)
    const kept = known !== undefined && !used.has(known)
    const number = kept ? known : ++next
    used.add(number)
    entries.push({ item: { ...item, title, number, ...(kept ? { kept } : {}) },
      source: { title, entity_type: kind, entity_id: ref, evidence_ids: [ref], kind, purpose: 'result',
        ...(url ? { url } : {}),
        // A record handed on keeps the way to the page that showed it. What stood in it stays known that way.
        ...(row.contents ? row.contents.receipt ? { read_receipt: row.contents.receipt } : {} : row.receipt && (kind === 'email_message' || url) ? { read_receipt: row.receipt } : {}),
        tool: 'workspace_read', as_of: item.asOf && Number.isFinite(Date.parse(item.asOf)) ? new Date(item.asOf).toISOString() : null } })
    retained.push(row)
  }
  entries.sort((a, b) => a.item.number - b.item.number)
  const items = entries.map(entry => entry.item)
  const sources = entries.map(entry => entry.source)
  // Human timestamps have second precision. A group can contain multiple distinct
  // observations. Assign readable, stable labels to both sides of the binding.
  const groups = new Map<string, number[]>()
  items.forEach((item, index) => {
    const group = groups.get(item.title) ?? []
    group.push(index)
    groups.set(item.title, group)
  })
  for (const [title, indices] of groups) {
    if (indices.length < 2) continue
    indices.forEach((index, i) => {
      const label = title + ' · ' + (i + 1) + '/' + indices.length
      items[index]!.title = label
      sources[index]!.title = label
    })
  }
  // The earlier one-line mail display can be copied verbatim by a pinned client.
  // Never strip arbitrary suffixes or trust an observation supplied by the caller.
  items.forEach((item, index) => {
    if (item.mail) sources[index]!.priorMailDisplay = item.title + ' · ' + priorMailDisplayScope(item)
  })
  // Of what was not confirmed: the receipts whose every lost part is gone. They give no result, and close nothing.
  const kept = new Set(retained), lostParts = new Map(receipts.filter(row => !kept.has(row))
    .map(row => [row, lostOf.get(row)?.length ? lostOf.get(row)! : [row.ref]]))
  const goneThrough = new Map<string, string[]>()
  const gone: ReadonlyMap<string, GoneSource> = lostParts.size
    ? await goneSources(tx, key, [...new Set([...lostParts.values()].flat())], goneThrough) : new Map()
  // A record without the page that showed it cannot say what stood in it, so it stays closed.
  const excused = new Set([...lostParts].filter(([row, parts]) => !(isRecord(row.ref) && !row.contents) &&
    parts.every(part => gone.has(part))).map(([row]) => row))
  // What an answer cites and rests on a deletion by the sync: it is shown, between the tags.
  const restsOnDeleted = new Set([...excused].filter(row => row.cited && lostParts.get(row)!.some(part => gone.get(part) === 'deleted')))
  // A quoted message of another chat that was found to rest on one is marked where it is quoted.
  for (const row of retained) if (row.cited && quotedAnswers([row]).some(id => marks.has(id))) restsOnDeleted.add(row)
  const lostRefs = new Set([...lostParts.values()].flat())
  // The versions that took the place of an entry decide with it. So do the rows behind what the sync deleted.
  const beside = (ref: string) => ref.startsWith('atomic_unit:') ? [...[evidence?.get(ref.slice(12))?.successor ?? [], reopened.get(ref.slice(12))?.through ?? []].flat()
    .map(id => 'atomic_unit:' + id), ...trackedUnits.get(ref.slice(12)) ?? [], ...goneThrough.get(ref) ?? []] : gone.has(ref) || lostRefs.has(ref) && /^(email_message|calendar_event|asset):/.test(ref) ? [basis.gone + ref.slice(ref.indexOf(':'))] : []
  const besides = (row: Receipt) => partsOf(row).flatMap(beside)
  const partsOf = (row: Receipt) => [row.ref, ...row.contents?.inside ?? []]
  // Whether a lost entry comes back can hang on versions that are not named here.
  const stable = (row: Receipt) => partsOf(row).every(ref =>
    ref.startsWith('atomic_unit:') ? trackedUnits.has(ref.slice(12)) || evidence?.has(ref.slice(12)) === true || goneThrough.has(ref) || gone.get(ref) === 'unreachable' :
      gone.has(ref) ? /^(email_message|calendar_event|asset):/.test(ref) : versionedKinds.test(ref) || ref.startsWith('product_help:'))
  return { sources, items, retained, excused, restsOnDeleted, gone, content, lost, replaced, ownNumbers, originalsInChats, stable, besides }
}

/** A measurement of an earlier answer in these receipts, with the chat it was measured in. */
const measurementsIn = (receipts: readonly Receipt[]) => receipts.flatMap(row =>
  row.receipt && row.ref.startsWith('chat_message:') && row.measuredAnswer?.thread.startsWith('chat_thread:') && path.test(row.measuredAnswer.thread)
    ? [{ threadId: row.measuredAnswer.thread.slice('chat_thread:'.length), messageId: id(row) }] : [])

/** The earlier answers whose words stand in these receipts. An answer that repeats another one falls with it, and so
 * does one that measured it. */
const quotedAnswers = (receipts: readonly Receipt[]) => [...new Set([...receipts.flatMap(row =>
  [...row.transcript?.map(part => part.ref) ?? [], ...row.contents?.inside ?? []]).filter(ref => ref.startsWith('chat_message:')).map(ref => ref.slice('chat_message:'.length)),
  ...measurementsIn(receipts).map(measured => measured.messageId)])]

/**
 * Which of these earlier answers may not be shown: those that rest on something this reader can no longer read.
 * All of them are checked together, with everything they quote: the number of statements does not grow with the answers
 * or their sources. Authorization belongs to the current transaction, never to the page cache.
 * The result names, for every withheld answer, its cited originals that could not be opened.
 */
export async function withheldHistoryAnswers(tx: Db, tenantId: string, actorId: string, ids: readonly string[],
  ancestors: ReadonlySet<string> = new Set(), checked: MeasuredRuns = new Map()) {
  type Answer = { key: ChatSourceKey; receipts: Receipt[]; quotes: string[] }
  const answers = new Map<string, Answer>(), closed = new Set(ancestors), seen = new Set(ancestors)
  // A changed chat can move a manual observation to a different predecessor.
  // Rebind the batch, including negative lookups. Only an unchanged binding
  // with independently verified originals and no quotes can skip authorization.
  const unchanged = ancestors.size ? undefined : unchangedReceipts()
  // What an earlier turn decided and whose rows still have their versions, with everything it quotes.
  const known = ancestors.size ? undefined : knownAnswers(), taken = new Map<string, AnswerDecision>()
  const take = (id: string) => {
    const decision = known?.get(id)
    if (!decision) return false
    if (taken.has(id)) return true
    taken.set(id, decision)
    seen.add(id)
    decision.quotes.forEach(take)
    return true
  }
  // An answer can quote another one. Each round reads all answers the last one led to.
  for (let next = ids.filter(id => !take(id) && !seen.has(id)); next.length;) {
    next.forEach(id => seen.add(id))
    const rows = await historyAnswerReceipts(tx, tenantId, actorId, [...new Set(next)])
    for (const row of rows) if (!row.valid) closed.add(row.answer)
    const cited = rows.filter(row => row.valid && row.receipts.length).map(row => ({ id: row.answer, stored: row.receipts,
      key: { tenantId, actorId, threadId: row.thread, sessionId: row.session, agentId: row.agent, turnId: row.turn, messageId: row.question } }))
    const contents = await recordContentsOf(tx, tenantId, cited)
    cited.forEach(({ id, key, stored }, index) => {
      const receipts = addContents(stored, contents[index]!)
      if (unchanged?.has(id) && unchanged.get(id) === receiptBinding(receipts)) return
      answers.set(id, { key, receipts, quotes: quotedAnswers(receipts) })
    })
    next = cited.flatMap(({ id }) => answers.get(id)?.quotes ?? []).filter(id => !take(id) && !seen.has(id))
  }
  for (const [id, decision] of taken) if (decision.withheld) closed.add(id)
  const own = new Set<string>(), kept = new Set<Receipt>(), deletedRows = new Set<Receipt>()
  let stable: (row: Receipt) => boolean = () => false, besides: (row: Receipt) => string[] = () => [], runs = checked, chats: HistoryProof['chats']
  if (answers.size) {
    // One check for all of them. A measured answer is one of them, so only the measured runs are left to read.
    const groups = [...answers.values()].map(answer => answer.receipts), receipts = groups.flat()
    const measured = measurementsIn(receipts)
    runs = measured.length ? await (await import('../../../services/read-adapters/chatRunSummary'))
      .measuredRuns(tx, { tenantId, userId: actorId }, measured, checked) : checked
    const { retained, excused, restsOnDeleted, originalsInChats, stable: unchanged, besides: further } = await authorize(tx, answers.values().next().value!.key, receipts, storedNumbers(receipts), ancestors, 'history', runs, false, groups)
    stable = unchanged
    besides = further
    chats = originalsInChats
    retained.forEach(row => kept.add(row))
    excused.forEach(row => kept.add(row))
    restsOnDeleted.forEach(row => deletedRows.add(row))
    for (const [id, answer] of answers) if (answer.receipts.every(row => kept.has(row))) own.add(id)
  }
  // An answer is shown once all it quotes is shown. Answers that only quote each other prove nothing.
  const shown = new Set<string>()
  for (let before = -1; before < shown.size;) {
    before = shown.size
    for (const id of own) if (answers.get(id)!.quotes.every(quoted => shown.has(quoted) || !answers.has(quoted) && !closed.has(quoted))) shown.add(id)
  }
  // Shown, and resting on a deleted source itself or through an answer it quotes.
  const resting = new Set([...[...shown].filter(id => answers.get(id)!.receipts.some(row => deletedRows.has(row))),
    ...[...taken].flatMap(([id, decision]) => decision.deleted ? [id] : [])])
  for (let before = -1; before < resting.size;) {
    before = resting.size
    for (const id of shown) if (answers.get(id)!.quotes.some(quoted => resting.has(quoted))) resting.add(id)
  }
  // An answer that is closed as a whole names none. Otherwise: what the check refused, and what quotes a withheld answer.
  const refused = (id: string) => answers.get(id)?.receipts.filter(row => !kept.has(row) ||
    quotedAnswers([row]).some(quoted => closed.has(quoted) || answers.has(quoted) && !shown.has(quoted))).map(row => row.ref) ?? []
  noteSourceDeleted(resting)
  if (!ancestors.size) {
    // The global cycle test above is not sufficient for a caller evaluating an individual answer:
    // even an otherwise readable path is circular when it leads back to that particular caller.
    const dependencies = new Map([...[...taken].map(([id, decision]) => [id, decision.quotes] as const), ...[...answers].map(([id, answer]) => [id, answer.quotes] as const)])
    const open = new Set([...shown, ...[...taken].flatMap(([id, decision]) => decision.withheld ? [] : [id])])
    // An already withheld answer stays withheld. Every answer supporting one we
    // show is itself in shown, including all transitive references.
    const rowsOf = new Map([...answers].map(([id, answer]) => [id, answerRows(answer.receipts, stable, besides, true)]))
    const decided = new Map(taken)
    for (const id of seen) {
      if (taken.has(id) || ancestors.has(id) || unchanged?.has(id) && !answers.has(id)) continue
      const { full = false, ...rows } = rowsOf.get(id) ?? { refs: [], quotes: [], pages: [] }
      // Its own reader decides again, and with it everything that quotes it.
      if (full) continue
      decided.set(id, { ...rows, ...closed.has(id) ? { withheld: [] } : answers.has(id) && !shown.has(id) ? { withheld: refused(id) } : {},
        ...resting.has(id) ? { deleted: true as const } : {} })
    }
    noteHistoryProof({ tenantId, actorId, answers: new Map([...[...taken].flatMap(([id, { refs, quotes, pages, binding, withheld }]) =>
      withheld || !refs.length ? [] : [[id, { refs, quotes, pages, binding, full: false }] as const]), ...[...shown].map(id => [id, rowsOf.get(id)!] as const)]),
    seen, decided, runs, chats, deleted: resting, closedFor(excluded) {
      const denied = new Set([...closed, ...excluded, ...[...dependencies.keys()].filter(id => !open.has(id))])
      for (let before = -1; before < denied.size;) {
        before = denied.size
        for (const [id, quotes] of dependencies) if (quotes.some(quote => denied.has(quote))) denied.add(id)
      }
      return denied
    } })
  }
  return new Map(ids.filter(id => closed.has(id) || answers.has(id) && !shown.has(id))
    .map(id => [id, taken.get(id)?.withheld ?? (closed.has(id) ? [] : refused(id))]))
}

export async function previousEvidence(db: Kysely<Database>, key: ChatSourceKey, answerId: string,
  view: 'changes' | 'history' = 'changes', joined?: Joined) {
  const tx = db as Db
  if (!db.isTransaction) throw new Error('CHAT_EVIDENCE_SNAPSHOT_REQUIRED')
  const receipts = await withContents(tx, key, await readChatReadReceipts(tx, key, answerId))
  const stored = storedNumbers(receipts)
  const { items, sources, retained, excused, restsOnDeleted, gone, content, lost, ownNumbers, stable, besides } = await authorize(tx, key, receipts, stored, new Set([answerId]), view, undefined, false, undefined, joined)
  const omitted = receipts.length - retained.length
  const origin = receipts[0]?.carriedFrom
  const missing = receipts.filter(row => row.cited && !retained.includes(row) && !excused.has(row)), withholdAnswer = missing.length > 0
  const evidence = [previousEvidenceMarkdown(items, omitted, Boolean(origin)), !withholdAnswer && goneSaid(gone)].filter(Boolean).join('\n\n')
  /** The same block for the results that do not stand in the conversation. Every number stays the one of the whole list. */
  const without = (inHistory: (ref?: string) => boolean) => {
    const missing = items.flatMap((item, i) => inHistory(sources[i]?.entity_id) ? [] : [{ ...item, number: item.number ?? i + 1 }])
    const there = items.length - missing.length
    // What a number in the text of that answer stands for. In an older turn the result itself carries another number.
    const kept = items.flatMap((item, i) => item.kept && inHistory(sources[i]?.entity_id) ? [{ number: item.number ?? i + 1, title: item.title }] : [])
    const named = kept.map(({ number, title }) => '[' + number + '] ' + literal(searchContent(title)))
    return !there ? markdown : [previousEvidenceMarkdown(missing, omitted, Boolean(origin), kept.map(item => item.number)),
      there + (there === 1 ? ' other result of that answer stands' : ' other results of that answer stand') + ' in the conversation above and ' + (there === 1 ? 'is' : 'are') + ' not repeated.' +
        (named.length ? ' The numbers of that answer for them: ' + named.join(', ') + '.' : ''),
      !withholdAnswer && goneSaid(gone), priorDevelopmentIndex(missing)].filter(Boolean).join('\n\n')
  }
  const markdown = [evidence, priorDevelopmentIndex(items)].filter(Boolean).join('\n\n')
  // Recheck only previously released paths, without reranking or reloading the broker pages. A fresh read can
  // update the turn's citation slot in place, so compare with the content originally shown.
  // "Forget that" changes a result of the previous answer. The turn that did it goes on, and `ended` names what it
  // withdrew or corrected, so that no answer of this turn links it as a source again.
  const ended = new Set<string>(), withdrawn = new Set<string>()
  async function assertCurrent(reader: Kysely<Database>, freshHistory?: Joined, replay?: ReadonlySet<string>) {
    if (!retained.length) return
    const verify = async (trx: Db) => {
      if (origin) await assertObservationPath(trx, key, answerId, origin)
      const current = await authorize(trx, key, retained, stored, new Set([answerId]), view, new Map(), true, undefined, freshHistory)
      // The next check before a send compares with the rows this one rested on.
      direct.set(result, answerRows(current.retained, current.stable, current.besides))
      const changed = retained.map(row => row.ref).filter(ref => current.content.get(ref) !== content.get(ref))
      if (!changed.length) return
      // A record can be lost by itself or by something that stood in it. What exactly is gone has to be this turn's own doing.
      const gone = [...new Set(changed.flatMap(ref => isRecord(ref) && current.lost.get(ref)?.length ? current.lost.get(ref)! : [ref]))]
      const units = gone.flatMap(ref => ref.startsWith('atomic_unit:') ? [ref.slice('atomic_unit:'.length)] : [])
      const others = gone.filter(ref => !ref.startsWith('atomic_unit:'))
      // "Delete it again" ends a record of the previous answer. Only the receipt of this turn proves that it was its own doing.
      const removed = others.length && others.every(isRecord) ? await removedByThisTurn(trx, key, others) : new Set<string>()
      const foreignRecords = others.filter(ref => !removed.has(ref))
      // A replayed observation has a removable position in history. Drop
      // its citation too, including a parent that embedded the lost record.
      // Other direct grants retain their existing refusal.
      const withdraw = (refs: string[]) => {
        if (!refs.length) return
        const direct = changed.filter(ref => refs.includes(ref) || current.lost.get(ref)?.some(part => refs.includes(part)))
        if (!replay || refs.some(ref => !withdrawn.has(ref) && !replay.has(ref) &&
            !direct.some(parent => replay.has(parent) && current.lost.get(parent)?.includes(ref))))
          throw sourceRefusal('CHAT_PREVIOUS_EVIDENCE_CHANGED', 'previous answer', refs)
        for (const ref of [...refs, ...direct]) withdrawn.add(ref)
      }
      withdraw(foreignRecords)
      removed.forEach(ref => ended.add(ref))
      if (!units.length) return
      const own = await readOwnKnowledgeChanges(trx, key, units)
      // A replaced entry this turn ended stays visible as labelled history, so presence in the
      // content map alone no longer distinguishes a current result from an ended one.
      // One that somebody else replaced meanwhile stays what this turn was allowed to see.
      const foreign = units.filter(unit => !own.ended.has(unit) && !current.replaced.has(unit) &&
        !(current.content.has('atomic_unit:' + unit) && own.current.has(unit)))
      withdraw(foreign.map(unit => 'atomic_unit:' + unit))
      own.ended.forEach(unit => ended.add('atomic_unit:' + unit))
    }
    if (reader.isTransaction) await verify(reader as Db)
    else await executeReadOnlyDatabaseTransaction(reader, verify, 'repeatable read')
  }
  // There is no per-span provenance in historical free text. Never send a derived
  // quotation to either the model or the search provider after its source is lost.
  const unchecked = missing.filter(row => isRecord(row.ref) ? !row.contents : !path.test(row.ref))
  const reason = missing.some(row => row.ref === UNPROVEN_COPY) ? UNPROVEN_COPY_REASON : withholdAnswer ? await withheldReason(tx, key, missing.filter(row => !unchecked.includes(row)).flatMap(row => lost.get(row.ref)?.length ? lost.get(row.ref)! : [row.ref]), unchecked.length) : undefined
  // A fresh assembly can prove the same originals only for a complete read. Include the
  // raw receipt bindings and exact authorized words before display and citation formatting.
  // A carried observation keeps its independent path check. Do no extra serialization on
  // ordinary reads. Only the foreground caller comparing two admitted snapshots needs this.
  const authorityDigest = omitted || origin ? null : () => {
    const hash = createHash('sha256').update(JSON.stringify(['authority', key, answerId, view]))
    for (const row of receipts) hash.update(JSON.stringify(['receipt', row]))
    for (const [ref, words] of content) hash.update(JSON.stringify(['original', ref, words]))
    return hash.digest('hex')
  }
  const sourceDeleted = !withholdAnswer && restsOnDeleted.size > 0
  if (sourceDeleted) noteSourceDeleted([answerId])
  const result = { sourceDeleted, items, sources, ownNumbers, numberCeiling: stored.ceiling, evidence, markdown, without, omitted, withholdAnswer, reason, authorityDigest, assertCurrent, withdrawn, ended: ended as ReadonlySet<string> }
  direct.set(result, answerRows(retained, stable, besides))
  return result
}

type Rechecked = Awaited<ReturnType<typeof previousEvidence>>

// Citation numbers are local to an answer. Keep current assignments, map an older selection
// by authorized source identity and show an explicit translation even when the digits coincide.
export function withSelectedEvidence(previous: Rechecked | null, selected: Rechecked | undefined, selectedId?: string) {
  if (!selected || selected === previous || !selected.items.length && !selected.omitted) return previous
  const items = [...previous?.items ?? []], sources = [...previous?.sources ?? []]
  let ceiling = Math.max(previous?.numberCeiling ?? 0, selected.numberCeiling,
    ...items.map(item => item.number))
  const lines = ['## Revalidated results for the selected answer',
    'Only these mappings connect its historical numbers to current citations. Cite the current numbers.']
  const timing = selectedId && previous?.sources.findIndex(source => source.entity_id === 'chat_message:' + selectedId)
  if (typeof timing === 'number' && timing >= 0 && previous?.items[timing]?.number)
    lines.push('The measurement for this exact selected answer is current [' + previous.items[timing]!.number +
      '] in this citation list. It measures the earlier run only. Use the recorded values directly. A fresh measurement of a different answer cannot replace them.')
  for (const [index, item] of selected.items.entries()) {
    const source = selected.sources[index]!
    const known = sources.findIndex(candidate => candidate.entity_id === source.entity_id)
    const number = known >= 0 ? items[known]!.number : ++ceiling
    const mapping = (item.kept ? 'Selected [' + item.number + '] → ' : '') + 'current [' + number + ']'
    const scope = priorEvidenceScope(item)
    const prior = items[known]
    const original = source.entity_type === 'atomic_unit' ||
      (source.entity_type === 'email_message' && prior?.mail?.complete && item.mail?.complete)
    const same = original && prior && item.value?.trim() && prior.value === item.value &&
      prior.asOf && prior.asOf === item.asOf && Number.isFinite(Date.parse(prior.asOf))
    const sameScope = prior && prior.title === item.title && priorEvidenceScope(prior) === scope
    const label = literal(item.title) + (scope ? '\n  ' + scope : '')
    if (same && prior) {
      // Only the original can be shared. The two reads retain their own roles,
      // titles and qualifications, and the original source keeps its number.
      if (prior.indexed && !item.indexed) {
        const before = priorEvidenceScope(prior)
        lines.push('- ' + mapping + ' ' + label + '\n  ' + literal(searchContent(item.value!)) +
          '\n  Also read in the preceding exchange' + (sameScope ? '.' : ' as ' + literal(prior.title) +
            (before ? ' · ' + before : '') + '.'))
        items[known] = { ...prior, indexed: undefined }
      } else if (!item.indexed || !sameScope) {
        lines.push('- ' + mapping + (sameScope ? '' : ' ' + label) +
          (prior.indexed ? ' · same original in the development index.' : ' · same original in the preceding exchange.'))
      }
    } else if (!item.indexed || prior) {
      lines.push('- ' + mapping + ' ' + label + (item.value ? '\n  ' + (item.transcriptMarkdown ?? literal(searchContent(item.value))) : ''))
    }
    if (known < 0) {
      items.push({ ...item, number, kept: false })
      sources.push(source)
    }
  }
  if (selected.omitted) lines.push(selected.omitted + ' other results could not be revalidated.')
  return { ...(previous ?? selected), items, sources, numberCeiling: ceiling,
    omitted: (previous?.omitted ?? 0) + selected.omitted, withholdAnswer: previous?.withholdAnswer ?? false,
    markdown: [previous?.evidence, lines.join('\n'), priorDevelopmentIndex(items)].filter(Boolean).join('\n\n') }
}
