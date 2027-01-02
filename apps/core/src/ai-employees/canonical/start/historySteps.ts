import { rememberHistoricalCall } from '../runtime/replayMaskingNote'
import type { Kysely } from 'kysely'
import type { ChatMessage } from '../../../ai-runtime/messages/chatTurnTypes'
import type { Database } from '../../../config/database'
import type { ChatHistoryRow, StoredConversation } from '../../../db/operations/chatHistory'
import type { ChatSourceKey } from '../../../db/operations/chatSource'
import { compactTurnOriginals } from '../runtime/chatCompactionLookup'
import { stepPair, storedViews, type StepViews, type TurnView } from '../runtime/chatStepViews'
import { UNFINISHED_CALL, withheldStep, type Original } from '../runtime/compactedTurns'
import { readToolFields } from '../runtime/storedCall'
import { readContractWords } from '../runtime/withdrawnHistory'
import { expandWorkspaceReadCalls, makeToolCallBatchMessage } from '../runtime/loopToolSupport'
import { readTranscriptEnvelope } from '../runtime/readWorkingSummary'
import { storedHeadings, type ChatSigns } from '../session/knowledgeCitations'
import type { SourceDecision } from './carriedProof'
import type { BesideSnapshot } from '../../../db/operations/chatMemoryInstructions'
import { unmarkSources } from './previousMarks'

export type HistorySteps = {
  views?: StepViews
  originals?: readonly Original[]
  signs?: ChatSigns[]
  fileVersions?: ReadonlySet<string>
  changes?: number
  /** Texts of results that were withdrawn. Never shown, only compared with the arguments of the other calls. */
  lost?: readonly string[]
}

export async function historySteps(db: Kysely<Database>, key: ChatSourceKey, stored: StoredConversation,
  rows: ChatHistoryRow[], only?: ReadonlySet<string>,
  carried?: { known?: ReadonlyMap<string, SourceDecision>; decisions: Map<string, SourceDecision>; beside?: BesideSnapshot },
  /** The numbers and signs of the turns before these rows. */
  before: readonly ChatSigns[] = []): Promise<HistorySteps> {
  const views = await storedViews(db, key.tenantId, stored)
  const questions = rows.filter(row => row.role === 'user' && row.open)
  const turns = new Map(questions.map((row, i) => [row.id, i + 1]))
  const signs = [...before, ...rows.flatMap(row => views.turns.get(row.id)?.signs ?? views.reserved.get(row.id) ?? [])]
  const scope = { tenantId: key.tenantId, userId: key.actorId, sessionId: key.sessionId,
    sourceEntityType: 'chat_thread' as const, conversationId: key.threadId }
  // An answer already has its own checked position. A write of that answer and a
  // separate memory job must never be treated as results of a tool round.
  const steps = stored.steps.filter(row => row.question && turns.has(row.question) && row.id && (!only || only.has(row.id)) &&
    !row.memory_pass && !(row.tool_key === 'chat_message_create' && row.answer && row.result_status === 'success'))
  const lost: string[] = []
  if (steps.length) await readToolFields()
  const checked = steps.length ? await compactTurnOriginals<Original>(db, scope, [...turns.keys()], '',
    (entries, programs) => entries.flatMap(row => stepPair(row, views.shown, programs, turns.get(row.question!)!)),
    steps, storedHeadings(signs), lost, carried) : []
  // The arguments of a withheld step or of a page that is shown in part can name what was withheld.
  const originals = checked.map(row => row.call && (row.closed || row.partial) ? { ...row, call: { name: row.call.name, payload: {} } } : row)
  if (lost.length) await readContractWords()
  return { views, originals, signs, lost }
}

/** Why it is missing is not known here: a right, a changed file or its store. The reader says it when it is opened. */
const EARLIER_IMAGE = '[One earlier image is not shown here. To look at it, find the file with workspace_read (domain=document) and open it with read_mode=detail.]'

/** The results of calls that the run ended on, from what was stored of each. Every call has one result, and the same
 * stored steps give the same words in every later request. */
function answersTo(calls: Record<string, any>[], leaves: ReturnType<typeof expandWorkspaceReadCalls>, rows: (Original | undefined)[]): ChatMessage {
  return { role: 'user', content: JSON.stringify({ type: 'tool_results', tool_results: calls.map(call => {
    const own = leaves.flatMap((leaf, i) => (leaf.parentToolUseId ?? leaf.id) === call.tool_use_id ? [rows[i]] : [])
    return { tool_use_id: call.tool_use_id, tool: call.tool, payload: call.payload ?? {},
      result: own.map(row => row?.content ?? UNFINISHED_CALL).join('\n\n'), status: own.every(row => row && !row.failed) ? 'success' : 'error' }
  }) }) }
}

/** An unmodified batch keeps the provider's order, assistant text, reasoning and call IDs.
 * If a leaf was withdrawn, never replay the old parent, diagnostic or reasoning about it. */
function nativeBatches(view: TurnView, results: Original[], open: ReadonlySet<string>, intact: boolean) {
  const at = new Map<string, ChatMessage[]>(), used = new Set<string>()
  const byCall = new Map(results.filter(row => row.runId === view.run && row.callId).map(row => [row.callId!, row]))
  const leading: ChatMessage[] = [], trailing: ChatMessage[] = []
  const order = new Map<string, number>()
  let after: ChatMessage[] | undefined = leading
  for (let i = 1; i < view.messages.length; i++) {
    const call = view.messages[i]!
    if (call.image_ref) {
      after?.push(open.has(call.image_ref.asset_version_id) ? call :
        { role: 'user', content: EARLIER_IMAGE })
      continue
    }
    after = undefined
    // The run can have ended before her last calls were answered.
    const stored = view.messages[i + 1]
    if (call.role !== 'assistant' || stored && stored.role !== 'user') continue
    const a = readTranscriptEnvelope(call), b = stored && readTranscriptEnvelope(stored)
    if (a?.type !== 'tool_calls' || !Array.isArray(a.tool_calls) ||
        stored && (b?.type !== 'tool_results' || !Array.isArray(b.tool_results) || a.tool_calls.length !== b.tool_results.length)) continue
    const leaves = expandWorkspaceReadCalls(a.tool_calls.map(item => ({
      id: item.tool_use_id as string, name: item.tool as string, payload: item.payload ?? {},
    })))
    const rows = leaves.map(leaf => byCall.get(leaf.id))
    for (const row of rows) if (row?.stepId) order.set(row.stepId, order.size)
    // execute, mail_latest and the program host store the admitted operation's
    // name. The model-side name belongs to its pair, the run and call ID bind
    // that pair to the independently authorized operation.
    if (!rows.length || !rows.every(row => row ? !row.closed && !row.disclosure && !row.argumentsWithheld && !used.has(row.stepId!) : !stored) ||
        b && !a.tool_calls.every(item => (b.tool_results as { tool_use_id: string; tool: string }[]).some(entry =>
          item.tool_use_id === entry.tool_use_id && item.tool === entry.tool))) continue
    // A stored call is checked for words of a withdrawn result. A call of which nothing was stored was not: after a
    // withdrawal it keeps its place without its arguments.
    const unchecked = !intact && !stored ? new Set(leaves.flatMap((leaf, n) => rows[n] ? [] : [leaf.parentToolUseId ?? leaf.id])) : undefined
    const asked = a.tool_calls.map(item => unchecked?.has(item.tool_use_id) ? { ...item, payload: {} } : item)
    const result = stored ?? answersTo(asked, leaves, rows)
    const ids = new Set(rows.flatMap(row => row?.stepId ?? []))
    const first = rows.find(row => row)
    const clean = intact ? call : makeToolCallBatchMessage(asked.map(item => ({
      id: item.tool_use_id, name: item.tool, payload: item.payload ?? {},
    })))
    const projected = view.sent?.projected?.find(([index]) => index === i)
    if (projected && intact) rememberHistoricalCall(clean, projected[1])
    // Nothing of it ran: no step says where it stood, and nothing came after it.
    after = first ? [clean, result] : (trailing.push(clean, result), trailing)
    if (first) at.set(first.stepId!, after)
    for (const id of ids) used.add(id)
    i++
  }
  // The checkpoint is authoritative for order even after a partial withdrawal.
  // Leave any step without a view at its actual position in the stored turn.
  const ordered = results.filter(row => order.has(row.stepId!)).sort((a, b) => order.get(a.stepId!)! - order.get(b.stepId!)!)
  let index = 0
  for (const [i, row] of results.entries()) if (order.has(row.stepId!)) results[i] = ordered[index++]!
  return { leading, at, used, trailing }
}

function earlierFiles(files: NonNullable<NonNullable<TurnView['sent']>['files']>, open: ReadonlySet<string>) {
  if (files.versions.every(version => open.has(version))) return files.text
  const kept = files.spans.flatMap(([from, to], i) => open.has(files.versions[i]!) ? [files.text.slice(from, to)] : [])
  const lost = files.versions.length - kept.length
  return ['## Files attached to this message', ...kept, lost + (lost === 1 ? ' file' : ' files') +
    ' withheld. Names and content are unavailable.'].join('\n\n')
}

/** `intact`: nothing before these rows was withdrawn. After a withdrawal no earlier parent of a call is shown again. */
export function replayTurns(parts: HistorySteps, closed: ReadonlySet<string>, rows: readonly ChatHistoryRow[], unbroken = true) {
  const groups = new Map<string, Original[]>()
  for (const row of parts.originals ?? []) {
    if (!row.messageId || closed.has(row.messageId)) continue
    if (!groups.has(row.messageId)) groups.set(row.messageId, [])
    groups.get(row.messageId)!.push(row)
  }
  const open = parts.fileVersions ?? new Set<string>()
  let intact = unbroken && !closed.size && !rows.some(row => !row.open)
  return Object.assign((row: ChatHistoryRow, fallback: string): ChatMessage[] => {
    const view = parts.views?.turns.get(row.id)
    const sent = view?.messages[0]?.content === row.content && !row.feedback ? view.sent : undefined
    const steps = groups.get(row.id) ?? []
    const results = steps.filter(part => part.kind === 'tool_result')
    // A call that failed and for whose words there never was a proof withdrew nothing.
    if (results.some(part => part.withdrawn || part.disclosure || part.argumentsWithheld || part.closed && !part.failed) ||
        sent?.files?.versions.some(version => !open.has(version))) intact = false
    const native = view && nativeBatches(view, results, open, intact)
    const content = sent ? [sent.header, sent.files && earlierFiles(sent.files, open),
      '## Current user message\n' + unmarkSources(row.content ?? '')].filter(Boolean).join('\n\n') : fallback
    const messages: ChatMessage[] = [{ role: 'user', content }, ...native?.leading ?? []]
    const calls = new Map(steps.filter(part => part.kind === 'tool_call').map(part => [part.stepId, part]))
    for (const result of results) {
      if (native?.used.has(result.stepId!)) {
        messages.push(...native.at.get(result.stepId!) ?? [])
        continue
      }
      const call = calls.get(result.stepId)
      const unavailable = !call || call.closed || result.closed
      // Without the stored provider view the call is written from the stored step: the real tool with its own fields, or
      // with none where they may not be shown. Its result stays a result, whatever it quotes is never a word of the user.
      const { name, payload } = !unavailable && call.call || { name: call?.call?.name ?? result.tool!, payload: {} }
      const id = result.callId ?? result.stepId!
      const told = unavailable ? withheldStep(result) ?? 'This result is not shown here. Do not guess its contents.'
        : (result.disclosure ? '' : 'Reconstructed from the stored step. The original model view was not recorded.\n') + result.content
      messages.push(makeToolCallBatchMessage([{ id, name, payload }]), {
        role: 'user', content: JSON.stringify({ type: 'tool_results', tool_results: [
          { tool_use_id: id, tool: name, payload, result: told, status: result.failed ? 'error' : 'success' },
        ] }),
      })
    }
    messages.push(...native?.trailing ?? [])
    return messages
  }, { intact: () => intact })
}
