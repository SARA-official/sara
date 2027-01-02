// The lines of the start about what no answer tells: unanswered turns, what they wrote, later notices, and the
// duration of the previous turn. It belongs to the changing data of the request, never to its stable front.
import type { Kysely } from 'kysely'
import type { Database } from '../../../config/database'
import { readSinceAnswer, readUnansweredTurns, type SinceAnswer, type TurnWrite, type UnansweredTurn } from '../../../db/operations/chatSinceAnswer'
import { recordsClosedToChat } from '../../../db/operations/chatSeenRecords'
import type { ChatSourceKey } from '../../../db/operations/chatSource'
import { messageMoment } from '../runtime/knowledgePresentation'
import { writtenRecord } from '../runtime/receiptMarkdown'
import { object } from '../sdk/returnedPages'
import { metadataMap } from '../tools/metadata'
import { literal, quoted } from './firstInputMarkdown'

/** Tools that change nothing of the user's. The answer itself and the memory pass are no writes of a turn either. */
export const readOnlyTools = () => [...new Set([...Object.entries(metadataMap).filter(([, meta]) => !meta.side_effects).map(([name]) => name),
  'get_my_capabilities', 'chat_message_create', 'memory_commit', 'code.run'])]

const parsed = (text: string | null): Record<string, unknown> | undefined => {
  try { const value = JSON.parse(text ?? ''); return value && typeof value === 'object' ? value : undefined } catch { return }
}

// Filing a request and carrying out its effects are different actions. A replay may already have a decision.
function approvalOutcome(tool: string, receipt: Record<string, unknown> | undefined) {
  if (!receipt || receipt.executed !== false) return
  const queued = receipt.status === 'queued_for_approval' || receipt.outcome === 'queued_for_approval'
  if (tool !== 'request_user_approval' && !queued && !receipt.approval_id && !receipt.approval_state) return
  const state = receipt.approval_state ?? receipt.state ?? receipt.status
  if (state === 'declined' || state === 'expired' || state === 'superseded' || state === 'withdrawn' ||
      state === 'accepted' || state === 'approved' || state === 'rejected' && receipt.approval_state === 'rejected')
    return 'approval ' + state
  if (queued || state === 'pending') return 'waiting for approval'
}

// Only names and subjects. In particular an email's "after" contains the entire draft.
function approvalSubjects(input: Record<string, unknown>, receipt: Record<string, unknown>) {
  const effects = Array.isArray(input.effects) ? input.effects.filter(object) : [input]
  return effects.map(effect => {
    const kind = typeof effect.kind === 'string' && /^[a-z_]+$/.test(effect.kind) ? effect.kind : ''
    const title = effect.subject ?? effect.title ?? effect.name ?? receipt.subject ??
      (kind === 'task_create' || kind === 'task_title' ? effect.after : undefined)
    const refs = [effect.target_ref, effect.record_ref, ...(Array.isArray(effect.source_refs) ? effect.source_refs : []),
      ...(Array.isArray(effect.retained_refs) ? effect.retained_refs : [])]
      .filter((ref): ref is string => typeof ref === 'string')
    return { kind, title: typeof title === 'string' ? title : undefined, refs }
  })
}

function written(write: TurnWrite) {
  const receipt = parsed(write.receipt), record = writtenRecord(write.tool, receipt, write.input)
  const input = object(write.input) ? write.input : {}
  const tool = write.tool === 'execute' && typeof input.operation === 'string' && /^[a-z_][a-z_.]*$/.test(input.operation)
    ? input.operation : write.tool
  const approval = approvalOutcome(tool, receipt)
  const subjects = approval && receipt && !record?.title
    ? approvalSubjects(object(input.arguments) ? input.arguments : input, receipt) : []
  return { ...write, tool, receipt, ref: record?.ref, title: record?.title, report: receipt?.report_no, approval, subjects }
}

function writeLine(write: ReturnType<typeof written>, closed: ReadonlySet<string>) {
  const title = write.ref && closed.has(write.ref) ? undefined : write.title
  const { receipt } = write
  const subjects = write.subjects.map(item => [item.kind, item.title && !item.refs.some(ref => closed.has(ref)) && literal(item.title)]
    .filter(Boolean).join(' ')).filter(Boolean)
  const state = receipt?.status
  const outcome = write.retracted ? 'retracted'
    : write.approval ? write.approval
    : state === 'queued' || state === 'queued_for_approval' || state === 'pending' || state === 'running' ? state.replaceAll('_', ' ')
    : state === 'rejected' || receipt?.outcome === 'rejected' || state === 'refused' ? 'refused, did not run'
    : receipt?.executed === false || receipt?.outcome === 'executed_no_effect' ? 'no change'
    : write.status === 'running' || write.status === 'unknown' ? 'started, outcome unknown'
    // An executor can fail after it has written, so an error alone proves nothing.
    : write.status === 'completed' && write.result === 'success' ? 'done' : 'reported an error, check whether it took effect'
  return write.tool + (title ? ' ' + literal(title) : '') + (subjects.length ? ' ' + subjects.join(', ') : '') + (typeof write.report === 'number' ? ' (report ' + write.report + ')' : '') + ': ' + outcome
}

const REASONS: Record<string, string> = {
  worker_failed: 'a technical error', runtime_timeout: 'it ran past its time limit', stale_progress_timeout: 'it stopped making progress and was ended',
  runtime_stalled: 'it stopped making progress and was ended', queue_wait_timeout: 'it waited too long to be started',
  owner_feedback_withdrawn: 'the user withdrew the thumbs up',
  cancelled_by_user: 'the user stopped it', cancelled_by_tenant_admin: 'an administrator stopped it', provider_rate_limited: 'the model provider’s rate limit',
  context_capacity: 'the conversation was too large for the model', preparation_runaway: 'its preparation did not finish',
}

function why(turn: UnansweredTurn) {
  const reason = turn.noticeKey?.startsWith('chat.notice.aiBudget') || turn.noticeKey?.startsWith('chat.notice.aiTestBudget') ? 'the daily AI budget was used up'
    : turn.noticeKey === 'chat.notice.providerFailed' ? 'the model provider failed'
    : REASONS[turn.noticeReason ?? ''] ?? REASONS[turn.reason ?? ''] ?? 'reason ' + literal(turn.reason ?? 'not recorded')
  return reason + (turn.code ? ' (error code ' + literal(turn.code) + ')' : '')
}

function turnLine(turn: UnansweredTurn, closed: ReadonlySet<string>) {
  const asked = messageMoment(turn.askedAt)
  if (!['failed', 'cancelled', 'completed'].includes(turn.status)) return '- The message of ' + asked + ' is still being worked on. Do not repeat what it asks for.'
  const writes = (turn.writes ?? []).map(written).map(write => writeLine(write, closed))
  return '- The turn for the message of ' + asked + (turn.status === 'cancelled' ? ' was stopped' : ' ended without your answer') +
    (turn.endedAt ? ' at ' + messageMoment(turn.endedAt) : '') + ': ' + why(turn) + '. ' +
    (writes.length ? 'Its writes: ' + writes.join('; ') + '. Do not do a finished one again, check an unknown one first.' : 'It had changed no data.') +
    (turn.notice ? ' The user was shown: ' + quoted(turn.notice) : '')
}

const seconds = (ms: number | null) => ms == null ? 'not recorded' : ms < 60_000 ? (ms / 1000).toFixed(1) + ' s'
  : Math.floor(ms / 60_000) + ' min ' + Math.round(ms % 60_000 / 1000) + ' s'

// A withdrawn click has no message in the transcript. Show its writes here until an answer has seen them.
function startTurns(turns: UnansweredTurn[], inPlace: boolean) {
  return turns.filter(turn => turn.reason === 'owner_feedback_withdrawn' ? turn.writes?.length : !inPlace)
}

export function sinceAnswerMarkdown(since: SinceAnswer, closed: ReadonlySet<string> = new Set(), inPlace = false): string {
  const lines = [...startTurns(since.turns, inPlace).map(turn => turnLine(turn, closed)),
    ...since.notices.map(notice => '- Notice of ' + messageMoment(notice.at) + ': ' + quoted(notice.text))]
  const previous = since.previous
  return [
    ...(since.omitted ? [
      ...(since.omitted.notices ? [since.omitted.notices + ' older system notices of this chat are not shown.'] : []),
      ...(since.omitted.writes ? [since.omitted.writes + ' write attempts on closed questions. Check current records with workspace_read before acting.'] : [])] : []),
    ...(lines.length ? [['## Since your last answer', ...lines].join('\n')] : []),
    ...(previous?.endedAt ? ['## Previous turn\nSubmitted ' + messageMoment(previous.startedAt) + ': total ' + seconds(previous.totalMs) +
      ' including queue wait; model ' + (previous.modelRequests ? seconds(Number(previous.modelMs)) + ' in ' + previous.modelRequests + ' requests' : 'not recorded') +
      '; reading ' + (previous.reads ? seconds(Number(previous.readMs)) : 'none') +
      '; storing ' + (previous.writes ? seconds(Number(previous.writeMs)) : 'none') +
      '; time to first visible text not recorded. Overlapping writes count once. Parts need not add up to the total.'] : []),
  ].join('\n\n')
}

// A record an unanswered turn wrote keeps its title only while it is open to this reader.
function closedRecords(db: Kysely<Database>, reader: { tenantId: string; actorId: string }, turns: readonly UnansweredTurn[], named?: Set<string>) {
  const refs = turns.flatMap(turn => (turn.writes ?? []).map(written)).flatMap(write =>
    write.ref && write.title ? [write.ref] : write.subjects.flatMap(item => item.title ? item.refs : []))
  refs.forEach(ref => named?.add(ref))
  // Whether a save was taken back with its click stands in the log of actions, which no version covers.
  if (turns.some(turn => turn.reason === 'owner_feedback_withdrawn')) named?.add('owner_feedback_withdrawn')
  return recordsClosedToChat(db, reader, refs)
}

/** `named` is filled with the records and notices these lines rest on. */
export async function readSinceAnswerMarkdown(db: Kysely<Database>, key: ChatSourceKey, inPlace = false, named?: Set<string>) {
  // The other unanswered turns already have a line at their message. Only a withdrawn click lacks that place.
  const since = await readSinceAnswer(db, key, readOnlyTools(), inPlace)
  for (const { id } of since.notices) named?.add('chat_message:' + id)
  return sinceAnswerMarkdown(since, await closedRecords(db, key, startTurns(since.turns, inPlace), named), inPlace)
}

/** Why each earlier message of this chat that got no answer got none, by message. */
export async function unansweredLines(db: Kysely<Database>, key: ChatSourceKey, named?: Set<string>) {
  const reader = { tenantId: key.tenantId, userId: key.actorId, actorId: key.actorId }
  const turns = await readUnansweredTurns(db, reader, key.threadId, { from: null, until: null }, readOnlyTools(), true)
  const closed = await closedRecords(db, reader, turns, named)
  return new Map(turns.map(turn => [turn.messageId, turnLine(turn, closed).slice(2)]))
}
