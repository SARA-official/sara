import { readChatTranscriptParts } from './chatSentTranscriptStore'
import { decodeTranscript } from './chatSentTranscriptCodec'
import { projectChatToolResultsForProvider } from './chatWireCuts'
import { normalizeLegacyToolName } from '@sara/contracts'
import { ownFailureReason } from './ownFailureReason'
import { storedCall } from './storedCall'
import { isWorkspaceReadDomain } from '../../../services/read-adapters/domains'
import { metadataMap } from '../tools/metadata'
import type { ChatMessage } from '../../../ai-runtime/messages/chatTurnTypes'
import { chatToolModelView } from './chatToolModelView'
import { chatWriteReceiptForReplay, expandWorkspaceReadCalls } from './loopToolSupport'
import { recoveredProgramView } from './recoveredProgramView'
import type { BoundHostRead } from '../sdk/hostReadEvidence'
import { readTranscriptEnvelope } from './readWorkingSummary'
import type { Db } from './loopHelpers'
import type { ChatSigns } from '../session/knowledgeCitations'
import type { StoredConversation, StoredSteps } from '../../../db/operations/chatHistory'
import type { ChatProgramMemoryEvidence } from './chatMemoryPassWire'
import { STOPPED_STEP, type Original } from './compactedTurns'
import { joinSentPieces, SENT_PIECE_SCHEMA } from '../session/sentPiecesJoin'
import { compactToolText } from './compactProjection'
import { unmarkSources } from '../start/previousMarks'

export type SentTurn = {
  /** The server's words about the exchange before stood in front of this turn. Turns sent earlier had them under the assistant. */
  front?: true
  header: string
  projected?: [number, string][]
  copies?: [string, string, string][]
  files?: { text: string; versions: string[]; spans: [number, number][] }
}
export type TurnView = { run: string; messages: ChatMessage[]; signs?: ChatSigns; sent?: SentTurn }
export type StepViews = { reserved: Map<string, ChatSigns>; shown: Map<string, string>; turns: Map<string, TurnView> }

/** Logical checkpoints already contain the model view (including the signs of its
 * own read). Only server-bound pairs of this actor/session may replace a reconstruction.
 * A grouped result is never assigned to one of its independently checked leaves. */
export function collectViews(views: Map<string, string>, run: string, messages: ChatMessage[]) {
  for (let i = 1; i < messages.length; i++) {
    const prior = messages[i - 1]!, message = messages[i]!
    if (prior.role !== 'assistant' || message.role !== 'user') continue
    const calls = readTranscriptEnvelope(prior)
    if (calls?.type !== 'tool_calls' || !Array.isArray(calls.tool_calls)) continue
    const output = readTranscriptEnvelope(projectChatToolResultsForProvider(message))
    if (output?.type !== 'tool_results' || !Array.isArray(output.tool_results)) continue
    for (const item of output.tool_results) {
      const call = calls.tool_calls.find((part: { tool_use_id: string }) => part.tool_use_id === item.tool_use_id)
      if (!call || call.tool !== item.tool || typeof item.result !== 'string') continue
      views.set(run + ':' + item.tool_use_id, item.result)
      // The native batch id is not a step id. Only an individually bound leaf
      // belongs to the corresponding stored step, never a sibling's bytes.
      const leaves = expandWorkspaceReadCalls([{ id: item.tool_use_id, name: item.tool, payload: call.payload ?? {} }])
      if (!leaves[0]?.parentToolUseId) continue
      let parsed
      try { parsed = JSON.parse(item.result) } catch { continue }
      if (!Array.isArray(parsed?.reads)) continue
      for (const leaf of leaves) {
        const entry = parsed.reads[leaf.readIndex!]
        if (entry?.read_id === leaf.id && entry.index === leaf.readIndex && typeof entry.result === 'string')
          views.set(run + ':' + leaf.id, entry.result)
      }
    }
  }
}

/** Before the conversation kept its source numbers, every turn counted anew. Such a number is said to belong to its turn,
 * so it is never taken for the source that has it now. Only a heading at the start of a line, never quoted text, and the
 * same form in every later request. */
export const localNumbers = (text: string) => text.replace(/(^|\n|\\n|")([#\-* ]*)\[(\d{1,4})\](?= \S)/g, '$1$2[$3 of that turn]')

export async function storedViews(db: Db, tenantId: string, stored: StoredConversation): Promise<StepViews> {
  const reserved = new Map<string, ChatSigns>()
  const turns = new Map<string, TurnView>(), shown = new Map<string, string>()
  const runs = new Map(stored.steps.filter(row => row.question_open && row.active).map(row => [row.run_id, row.question]))
  const hashes = stored.checkpoints.flatMap(metadata =>
    Object.values(metadata.transcript_storage?.shared_parts ?? {}).filter((ref): ref is string => typeof ref === 'string'))
  // A part is named by the digest of its bytes: one that the start already read cannot have changed.
  const parts = stored.held?.parts ?? new Map<string, unknown>()
  for (const [hash, part] of await readChatTranscriptParts(db, tenantId, hashes.filter(hash => !parts.has(hash)))) parts.set(hash, part)
  // A turn that is still running, or was stopped, may be there only in the pieces it stored as it left.
  const pieces = new Map<string, Record<string, any>[]>()
  const whole = stored.checkpoints.filter(metadata => {
    if (metadata.schema !== SENT_PIECE_SCHEMA) return true
    const run = metadata.run_ids[0]
    pieces.set(run, [...pieces.get(run) ?? [], metadata])
    return false
  })
  // The checkpoint of a run stands in place of its pieces, unless they went on after it: an answer that was not sent yet
  // had its checkpoint, and the run continued.
  const joined = [...pieces].flatMap(([run, own]) => {
    const turn = joinSentPieces(own), full = whole.find(metadata => metadata.run_ids?.[0] === run)
    return turn && (!full || turn.messages.length > (full.transcript_storage?.arrays?.messages?.length ?? full.messages?.length ?? 0)) ? [turn] : []
  })
  for (const metadata of [...whole, ...joined]) {
    if (typeof metadata.reserved === 'number') {
      // Only occupied slots. No title, body, file or usable document grant.
      reserved.set(metadata.source_message_id, { runId: '', numberCeiling: metadata.reserved, records: metadata.records ?? [],
        cursor: metadata.cursor ?? 0, selections: [], documents: [], documentCeiling: Math.max(0,
          ...(metadata.documents ?? []).map((ref: string) => Number(ref.slice(6)))) })
      continue
    }
    if (metadata.run_ids?.length !== 1) continue
    const run = metadata.run_ids[0], id = runs.get(run)
    if (!id || id !== metadata.source_message_id) continue
    const decoded = decodeTranscript(metadata, undefined, parts)
    if (!Array.isArray(decoded.messages) || decoded.messages[0]?.role !== 'user') continue
    const sent: SentTurn | undefined = decoded.sent_turn
    const messages: ChatMessage[] = [...decoded.messages]
    // Keep the server ID for step matching. Model IDs may be anonymous aliases.
    for (const [i, content] of sent?.projected ?? []) if (i > 0 && messages[i]?.role === 'user')
      messages[i] = { ...messages[i]!, content }
    if (!decoded.chat_signs) messages.forEach((message, i) => {
      if (i && message.role === 'user' && !message.image_ref && readTranscriptEnvelope(message)?.type === 'tool_results')
        messages[i] = { ...message, content: localNumbers(message.content) }
    })
    turns.set(id, { run, messages, signs: decoded.chat_signs, sent })
  }
  for (const { run, messages } of turns.values()) collectViews(shown, run, messages)
  return { shown, turns, reserved }
}

/** What a step still says of itself when its content is closed: the code and the own words of a failure, or how many entries a page had. */
function outlineOf(tool: string, input: unknown, raw: unknown, failed: boolean): { errorCode?: string; reason?: string; entries?: number } {
  const decode = (part: unknown) => {
    if (typeof part === 'string') try { part = JSON.parse(part) } catch { return }
    return part && typeof part === 'object' ? part as Record<string, any> : undefined
  }
  const body = decode(raw)
  if (failed) {
    // Only a plain identifier counts as a code. A memory pass keeps the code of its failure with the pass.
    const pass = tool === 'memory_commit' ? body?.pass : undefined
    const code = body?.error_code ?? body?.error?.code ?? pass?.failure_code ?? pass?.failed_reason
    return { errorCode: typeof code === 'string' && /^(?:[A-Za-z][A-Za-z0-9_.]{0,79}|[0-9A-Z]{5})$/.test(code) ? code : undefined,
      reason: ownFailureReason(tool, input, body) }
  }
  const page = decode(body?.result) ?? body
  const records = page?.records ?? page?.entries
  if (!Array.isArray(records)) return {}
  // The overview of the day holds one record with a list per section.
  const sections = page?.read_adapter_meta?.query_shape === 'current_state.open_and_new'
    ? records.flatMap(row => Object.values(row ?? {}) as any[]).flatMap(part => Array.isArray(part?.records) ? part.records : []) : records
  return { entries: sections.length }
}

/** The way back to the present state. Of the old call it names the tool and, for a read, the domain. */
function readAgain(tool: string, input: Record<string, unknown> | null) {
  if (tool === 'code.run') return 'Read the present state again with workspace_read or a new program. Do not repeat a write.'
  if (metadataMap[tool as keyof typeof metadataMap]?.side_effects !== false)
    return 'Check the present state with workspace_read. Do not repeat a write.'
  const domain = tool === 'workspace_read' && isWorkspaceReadDomain(input?.domain) ? ' (domain=' + input.domain + ')' : ''
  return 'Read the present state again with ' + tool + domain + '.'
}

const FORM_WORD = /^[a-z_]{1,40}$/
/** What kind of read it was: only words of the tool form, so that nothing of a closed source can stand in them. */
function askedKind(input: Record<string, unknown> | null) {
  return [input?.domain, input?.category, input?.read_mode].filter(word => typeof word === 'string' && FORM_WORD.test(word)).join(' ')
}

/** Compact and ordinary history project the very same bound call/result pair. */
export function stepPair(row: StoredSteps[number], shown: ReadonlyMap<string, string>,
  programs: ReadonlyMap<string, ChatProgramMemoryEvidence>, turn: number, closed?: boolean, group?: string): Original[] {
  if (!row.id || !row.tool_key || !row.question || !row.created_at) return []
  const tool = normalizeLegacyToolName(row.tool_key)
  const payload = { ...row.input_json }
  // A settled chat write is already present verbatim as the visible answer.
  if (tool === 'chat_message_create' && row.answer && row.result_status === 'success') {
    delete payload.content
    delete payload.details
    // The reply row keeps provider reasoning and evidence bookkeeping for
    // run details. Neither is a public argument of the delivered answer.
    delete payload.reasoning_content
    delete payload.used_snippets
  }
  const raw = row.result_json?.tool_result
  const persistence = row.result_json?.persistence as { original_step_result_bytes?: number; omitted_fields?: string[] } | undefined
  const partial = !!persistence && (raw == null || !persistence.omitted_fields?.length || !persistence.omitted_fields.every(name => name === 'runtime_timings'))
  const text = typeof raw === 'string' ? raw : JSON.stringify(raw ?? '[No public body in the stored receipt.]')
  const base = { stepId: row.id, runId: row.run_id, callId: row.tool_call_id ?? undefined,
    sourceRefs: [] as string[], messageId: row.question, tool, group: group ?? row.id,
    turn, position: 0, closed }
  const program = programs.get(row.id)
  const originalView = shown.get(row.run_id + ':' + row.tool_call_id)
  const view = originalView ?? chatToolModelView(tool, payload, chatWriteReceiptForReplay(tool, payload, text), row.result_status === 'success',
    program ? { recoverProgram: () => recoveredProgramView(program.reads as BoundHostRead[], program.result) } : undefined)
  return [{ ...base, kind: 'tool_call', content: compactToolText(payload), ...(!closed && { call: storedCall(tool, payload) }), at: row.created_at.toISOString() },
    { ...base, kind: 'tool_result', partial,
      // A withdrawn question takes the whole exchange along, also what it read and that something in it failed.
      failed: !closed && row.result_status === 'error',
      ...(!closed && { ...outlineOf(tool, row.input_json, raw, row.result_status === 'error'), again: readAgain(tool, row.input_json),
        asked: askedKind(row.input_json) || undefined }),
      sourceNotice: tool === 'get_my_capabilities' ? 'Tool catalogue of this run. No external record to recheck.' : undefined,
      content: unmarkSources(originalView ? compactToolText(view) : localNumbers(compactToolText(view))) +
      (partial && !originalView ? '\nStored receipt is partial. Original size: ' + (persistence?.original_step_result_bytes ?? 'unknown') +
        ' bytes. Read the underlying source for missing content. Do not repeat a write.' : '') +
      (row.stopped ? '\n' + STOPPED_STEP : ''), at: (row.completed_at ?? row.created_at).toISOString() }]
}
