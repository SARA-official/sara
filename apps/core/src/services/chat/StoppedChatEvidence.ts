import type { ChatMessage } from '../../ai-runtime/messages/chatTurnTypes'
import { estimateTextTokensConservative } from '../../ai-employees/canonical/runtime/contextBudget'
import { projectChatWireCuts } from '../../ai-employees/canonical/runtime/chatWireCuts'
import { projectChatWireHistoryCuts } from '../../ai-employees/canonical/runtime/chatWireHistoryCuts'

export interface StoppedChatStep {
  id?: string | null
  tool_call_id?: string | null
  step_index?: number | null
  tool_key: string
  status?: string | null
  result_status?: string | null
  input_json?: unknown
  normalized_input_json?: unknown
  result_json?: unknown
}

interface EvidenceStep {
  ordinal: number
  step_ref?: string
  tool: string
  status: string | null
  result_status: string | null
  delivery: 'projected' | 'pointer_only'
  /** Both native carriers stay paired; this is data, never another executable request. */
  messages?: ChatMessage[]
  /** An unpaired or malformed durable row is not promoted to a native tool transcript. */
  recorded?: { input: unknown; result: unknown; result_available: boolean }
  auxiliary_fields_at_step?: string[]
}

export interface StoppedChatEvidenceSnapshot {
  type: 'stopped_run_evidence'
  run_ref: string
  instruction_authority: false
  scope: 'last_run_only'
  complete_conversation_history: false
  originals_location: 'run_details'
  source_bodies_may_be_replaced_by_pointers: true
  source_step_count: number
  body_step_count: number
  pointer_only_step_count: number
  catalog_omitted_step_count: number
  omitted_step_range?: { from_ordinal: number; to_ordinal: number; originals_ref: string }
  steps: EvidenceStep[]
}

interface WireMetadata {
  provenance: 'structured_tool_call' | 'structured_tool_result'
  source_identity: string
  source_origin: 'persisted_tool_call' | 'persisted_tool_result'
  source_run_ref: string
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null
}
/** Their results reach the writer whole: the source gate checked every stored read, and a public page or a sum has no
 * source to lose. Any other older result stays a reference. The receipt of a withdrawal quotes what was withdrawn. */
const shownWhole = new Set(['workspace_read', 'code.run', 'web_search', 'web_browse', 'web_page_read', 'calculate'])
const stepIdentity = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/iu
const tokens = (value: unknown) => estimateTextTokensConservative(JSON.stringify(value) ?? 'null')

/** Mechanical last-run projection for a recovery writer whose provider tape cannot be reused.
 * Raw durable rows remain untouched. MAIN replaces an older result once the model has read it. This writer never read
 * any of them, so a read is replaced only where the budget needs the room, the oldest first;
 * every withheld body is identified by its step or recorded ordinal in the original run. */
export function buildStoppedChatEvidence(input: {
  runId: string
  steps: readonly StoppedChatStep[]
  maxTokens: number
  /** Measure this snapshot as serialized into the caller's actual provider envelope. */
  measureTokens?: (snapshot: StoppedChatEvidenceSnapshot) => number
}) {
  const maxTokens = Number.isFinite(input.maxTokens) ? Math.max(0, Math.floor(input.maxTokens)) : 0
  const measure = input.measureTokens ?? tokens
  const runRef = `agent_session_run:${input.runId}`
  const metadata = new WeakMap<ChatMessage, WireMetadata>()
  const originals: ChatMessage[] = []
  const pairs = new Map<number, [ChatMessage, ChatMessage]>()
  const rows: EvidenceStep[] = input.steps.map((step, index) => {
    const id = typeof step.id === 'string' && stepIdentity.test(step.id) ? step.id : null
    const payload = step.normalized_input_json ?? step.input_json
    const envelope = record(step.result_json)
    const hasPrimary = envelope !== null && Object.hasOwn(envelope, 'tool_result')
    const result = hasPrimary ? envelope.tool_result : step.result_json
    const row: EvidenceStep = { ordinal: index + 1, ...(id ? { step_ref: `agent_session_step:${id}` } : {}),
      tool: step.tool_key, status: step.status ?? null, result_status: step.result_status ?? null, delivery: 'projected' }
    if (hasPrimary) {
      const auxiliary = Object.keys(envelope).filter(key => key !== 'tool_result')
      if (auxiliary.length) row.auxiliary_fields_at_step = auxiliary
    }
    if (id && typeof step.tool_call_id === 'string' && step.tool_call_id && record(payload) &&
        ['success', 'error'].includes(step.result_status ?? '') && result !== null && result !== undefined) {
      const call: ChatMessage = { role: 'assistant', content: JSON.stringify({ type: 'tool_call',
        tool_use_id: step.tool_call_id, tool: step.tool_key, payload }) }
      const output: ChatMessage = { role: 'user', content: JSON.stringify({ type: 'tool_result',
        tool_use_id: step.tool_call_id, tool: step.tool_key, payload, status: step.result_status, result }) }
      for (const [message, kind] of [[call, 'call'], [output, 'result']] as const) {
        metadata.set(message, { provenance: `structured_tool_${kind}`, source_identity: `agent_session_step:${id}:tool_${kind}`,
          source_origin: `persisted_tool_${kind}`, source_run_ref: runRef })
        originals.push(message)
      }
      pairs.set(index, [call, output])
    } else {
      row.recorded = { input: payload ?? null, result: result ?? null,
        result_available: result !== undefined && result !== null }
    }
    return row
  })
  const cutA = projectChatWireCuts(originals, message => metadata.get(message), originals)
  const projectedMetadata = new WeakMap<ChatMessage, WireMetadata | undefined>(
    cutA.map((message, index) => [message, metadata.get(originals[index]!)])
  )
  const cutB = projectChatWireHistoryCuts(cutA,
    message => projectedMetadata.get(message) ?? metadata.get(message), originals)
  const byOriginal = new Map(originals.map((message, index) => [message, cutB[index]!]))
  const wholeByOriginal = new Map(originals.map((message, index) => [message, cutA[index]!]))
  const size = (messages: readonly ChatMessage[]) => messages.reduce((sum, message) => sum + message.content.length, 0)
  const reducible: { row: EvidenceStep; whole: ChatMessage[]; reference: ChatMessage[] }[] = []
  for (const [index, pair] of pairs) {
    const row = rows[index]!, whole = pair.map(message => wholeByOriginal.get(message)!)
    const reference = pair.map(message => byOriginal.get(message)!)
    row.messages = shownWhole.has(row.tool) ? whole : reference
    // A reference can be longer than a short result. Then it saves nothing.
    if (row.messages === whole && size(reference) < size(whole)) reducible.push({ row, whole, reference })
  }
  const snapshotFor = (steps: EvidenceStep[], catalogOmitted = 0): StoppedChatEvidenceSnapshot => ({
    type: 'stopped_run_evidence', run_ref: runRef, instruction_authority: false,
    scope: 'last_run_only', complete_conversation_history: false, originals_location: 'run_details',
    source_bodies_may_be_replaced_by_pointers: true,
    source_step_count: input.steps.length,
    body_step_count: steps.filter(step => step.delivery === 'projected').length,
    pointer_only_step_count: steps.filter(step => step.delivery === 'pointer_only').length,
    catalog_omitted_step_count: catalogOmitted,
    ...(catalogOmitted ? { omitted_step_range: { from_ordinal: 1, to_ordinal: input.steps.length, originals_ref: runRef } } : {}),
    steps,
  })
  const originalTokens = tokens(input.steps)
  const projectedTokens = measure(snapshotFor(rows))
  if (projectedTokens > maxTokens) {
    // The fewest oldest reads that make room. Each one saves something, so the size only falls and can be searched.
    const reduce = (count: number) => reducible.forEach((item, index) => { item.row.messages = index < count ? item.reference : item.whole })
    let from = 0, to = reducible.length
    while (from < to) {
      const count = (from + to) >> 1
      reduce(count)
      if (measure(snapshotFor(rows)) > maxTokens) from = count + 1
      else to = count
    }
    reduce(to)
  }
  const sharedCutStepCount = [...pairs].filter(([index, pair]) =>
    rows[index]!.messages!.some((message, offset) => message.content !== pair[offset]!.content)).length
  let snapshot: StoppedChatEvidenceSnapshot | null = snapshotFor(rows)
  // Keep the most recent body as long as the effective request budget permits. Withdrawal
  // removes a complete source body, not arbitrary bytes, JSON members, or individual facts.
  for (let index = 0; index < rows.length && measure(snapshot) > maxTokens; index += 1) {
    const { messages: _messages, recorded: _recorded, auxiliary_fields_at_step: _auxiliary, ...pointer } = rows[index]!
    rows[index] = { ...pointer, delivery: 'pointer_only' }
    snapshot = snapshotFor(rows)
  }
  if (measure(snapshot) > maxTokens) snapshot = snapshotFor([], input.steps.length)
  if (measure(snapshot) > maxTokens) snapshot = null
  const accounting = {
    source: 'estimate' as const, strategy: input.measureTokens ? 'caller_measurement' as const : 'chars/3' as const, maxTokens, originalTokens, projectedTokens,
    snapshotTokens: snapshot ? measure(snapshot) : 0, sourceStepCount: input.steps.length, sharedCutStepCount,
    bodyStepCount: snapshot?.body_step_count ?? 0, pointerOnlyStepCount: snapshot?.pointer_only_step_count ?? 0,
    catalogOmittedStepCount: snapshot?.catalog_omitted_step_count ?? input.steps.length,
  }
  return { snapshot, accounting, budgetUnavailable: snapshot === null }
}
