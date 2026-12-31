import { readMailComposeCardReceipt } from '../sources/mail-compose/cardReceipt'
import { createHash } from 'crypto'
import { getCanonicalAgentToolRegistryEntry, type ExposedCanonicalAgentToolName } from '../tools'
import { RECORD_CHANGE_REFERENCES_SCHEMA } from '../tools/executor/recordChangeReferences'
import { CANONICAL_AGENT_PARTIAL_TOOL_RESULT_SCHEMA } from './chatToolReceiptModelView'
import { runQuoteStrings, workspaceQuoteNoteFields } from '../../../services/chat/RunDocumentQuoteEvidence'

export { CANONICAL_AGENT_PARTIAL_TOOL_RESULT_SCHEMA }
export const CANONICAL_AGENT_STEP_RESULT_MAX_BYTES = 262_144
export const CANONICAL_AGENT_STEP_TIMINGS_MAX_BYTES = 1_048_576

interface CanonicalAgentToolResultBudgetInput {
  toolName: string
  result: string
  maxResultBytes: number
}

function byteLength(value: string): number {
  return Buffer.byteLength(value, 'utf8')
}

function utf8Prefix(value: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  const buffer = Buffer.from(value, 'utf8')
  if (buffer.byteLength <= maxBytes) return value

  let prefix = buffer.subarray(0, maxBytes).toString('utf8')
  while (prefix.endsWith('\uFFFD')) {
    prefix = prefix.slice(0, -1)
  }
  return prefix
}

function parseJsonObject(value: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(value) as unknown
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null
  } catch {
    return null
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function workspaceNotesForBudget(toolName: string, parsed: Record<string, unknown> | null) {
  const kept: Record<string, unknown> = {}
  const omitted: Record<string, unknown> = {}
  if (toolName !== 'workspace_read' || !parsed) return { kept, omitted }
  const nested = asRecord(parsed.result)
  let count = 0
  for (const field of workspaceQuoteNoteFields) {
    const values = [parsed[field], nested[field]].filter(value => value !== undefined)
    if (!values.length) continue
    kept[field] = values.length === 1 ? values[0] : values.flat()
    for (const _text of runQuoteStrings(kept[field])) count++
  }
  const alreadyOmitted = Number(parsed.notes_omitted ?? nested.notes_omitted ?? 0)
  if (alreadyOmitted > 0) kept.notes_omitted = alreadyOmitted
  if (count + alreadyOmitted > 0) omitted.notes_omitted = count + alreadyOmitted
  return { kept, omitted }
}

function withNoteOmission(truth: object, notes: ReturnType<typeof workspaceNotesForBudget>) {
  if (!notes.omitted.notes_omitted) return truth
  const fields = asRecord(truth).omitted_truth_fields
  return {
    ...truth, ...notes.omitted,
    omitted_truth_fields: [...new Set([
      ...(Array.isArray(fields) ? fields : []),
      ...workspaceQuoteNoteFields.filter(field => field in notes.kept),
    ])],
  }
}

function withNoteCandidates(truth: readonly object[], notes: ReturnType<typeof workspaceNotesForBudget>) {
  return [
    ...truth.map(candidate => ({ ...candidate, ...notes.kept })),
    ...(notes.omitted.notes_omitted ? truth.map(candidate => withNoteOmission(candidate, notes)) : []),
  ]
}

/** This exact server-produced writer receipt is the existing chat card/save payload. Cutting it
 * would lose the only authoritative full mail text. Other results retain their registered caps. */
function isCompleteMailComposePreviewResult(toolName: string, result: unknown): boolean {
  if (toolName !== 'email_draft_create') return false
  const envelope = typeof result === 'string' ? parseJsonObject(result) : asRecord(result)
  try { return readMailComposeCardReceipt(envelope) !== null } catch { return false }
}

/** A contact photo list is the complete selection surface. It has no second page. */
function isContactPhotoCandidateResult(toolName: string, result: unknown): boolean {
  if (toolName !== 'crm_contact_photo_candidates') return false
  const body = typeof result === 'string' ? parseJsonObject(result) : asRecord(result)
  return typeof body?.contact_id === 'string' && Array.isArray(body.candidates)
}

/**
 * A committed chat reply is a persisted receipt, not an unbounded source payload.
 * Its echo contains the full message row (including reasoning), which can exceed the generic
 * 64 KiB tool window while still fitting the existing durable 256 KiB step budget. Cutting it
 * would silently hide the reply receipt and trigger a tool_result_budget intervention even though
 * the whole result is already durable in chat_messages. Keep the complete receipt only within that
 * existing step budget; a genuinely oversized result still receives the explicit partial envelope.
 */
function isCompleteChatReplyReceiptResult(toolName: string, result: unknown): boolean {
  if (toolName !== 'chat_message_create') return false
  const envelope = typeof result === 'string' ? parseJsonObject(result) : asRecord(result)
  if (!envelope || envelope.status === 'error' || typeof envelope.error_code === 'string') return false
  const message = asRecord(envelope.message)
  return typeof message.id === 'string' && typeof message.content === 'string'
}

interface PreservedPartialTruth {
  continuation?: Record<string, unknown> & { supported: boolean; token: string | null }
  coverage?: Record<string, unknown>
  answerability?: Record<string, unknown>
  predicate_facts?: Record<string, unknown>
  omitted_truth_fields?: string[]
}

const READ_TRUTH_FIELDS = ['continuation', 'coverage', 'answerability', 'predicate_facts'] as const

function partialTruthCandidates(truth: PreservedPartialTruth): PreservedPartialTruth[] {
  const selections = [
    READ_TRUTH_FIELDS,
    ['continuation', 'coverage', 'answerability'],
    ['continuation', 'coverage'],
    ['continuation'],
    ['coverage', 'answerability'],
    ['coverage'],
    ['answerability'],
    [],
  ] as const
  return selections.map((fields) => ({
    ...Object.fromEntries(fields.filter((key) => truth[key]).map((key) => [key, truth[key]])),
    ...omittedReadTruth(truth, fields),
    ...(fields.some((field) => field === 'coverage') && truth.coverage
      ? { delivery_coverage: PARTIAL_DELIVERY_COVERAGE }
      : {}),
  }))
}

function omittedReadTruth(
  truth: PreservedPartialTruth,
  retained: readonly string[]
): { omitted_truth_fields?: string[] } {
  const omitted = [
    ...new Set([
      ...(truth.omitted_truth_fields ?? []),
      ...READ_TRUTH_FIELDS.filter((field) => truth[field] && !retained.includes(field)),
    ]),
  ]
  return omitted.length ? { omitted_truth_fields: omitted } : {}
}

function preservePartialTruth(parsed: Record<string, unknown> | null): PreservedPartialTruth {
  if (!parsed) return {}
  const result = asRecord(parsed.result)
  const meta = Object.keys(asRecord(parsed.read_adapter_meta)).length
    ? asRecord(parsed.read_adapter_meta)
    : asRecord(result.read_adapter_meta)
  const firstRecord = (...values: unknown[]) =>
    values.map(asRecord).find((value) => Object.keys(value).length) ?? {}
  const continuationRecord = firstRecord(
    parsed.continuation,
    result.continuation,
    meta.continuation
  )
  const topLevelCursor =
    typeof parsed.next_cursor === 'string'
      ? parsed.next_cursor
      : typeof parsed.cursor === 'string'
        ? parsed.cursor
        : null
  const token =
    typeof continuationRecord.token === 'string'
      ? continuationRecord.token
      : continuationRecord.token === null
        ? null
        : topLevelCursor
  const hasContinuation = Object.keys(continuationRecord).length > 0 || topLevelCursor !== null
  // Keep nested coverage facts, including the adapter's source scope, in preference to the older
  // outer projection. Neither source exhaustion nor its negative authority changes on delivery.
  const coverage = {
    ...asRecord(result.coverage),
    ...asRecord(parsed.coverage),
    ...asRecord(meta.coverage),
  }
  const sourceAnswerability = firstRecord(
    parsed.answerability,
    result.answerability,
    meta.answerability
  )
  // A byte bound must not erase the source's read-on obligation. Older results may
  // have no directive even though a resumable matching population remains.
  const directive = sourceAnswerability.directive ?? (coverage.has_more === true
    ? `This answer is incomplete unless you read on: ${coverage.returned ?? coverage.returned_count ?? 'unknown'} of ${coverage.examined ?? coverage.examined_count ?? 'unknown'} examined matching records returned. ${token
      ? 'Follow continuation.token with the same original selectors; do not present this page as the complete answer.'
      : continuationRecord.supported === true
        ? 'Repeat the same read with page next and unchanged selectors'
        : 'No continuation cursor is available; disclose incomplete coverage.'}`
    : null)
  const answerability =
    sourceAnswerability.answerability && sourceAnswerability.answerability !== 'INSUFFICIENT'
      ? {
          ...sourceAnswerability,
          answerability: 'INSUFFICIENT',
          reason_code: 'tool_result_truncated',
          directive,
        }
      : { ...sourceAnswerability, ...(directive ? { directive } : {}) }
  const predicateFacts = firstRecord(
    parsed.predicate_facts,
    result.predicate_facts,
    meta.predicate_facts
  )
  return {
    ...(hasContinuation
      ? {
          continuation: {
            ...continuationRecord,
            supported:
              typeof continuationRecord.supported === 'boolean'
                ? continuationRecord.supported
                : token !== null,
            token,
          },
        }
      : {}),
    ...(Object.keys(coverage).length ? { coverage } : {}),
    ...(Object.keys(answerability).length ? { answerability } : {}),
    ...(Object.keys(predicateFacts).length ? { predicate_facts: predicateFacts } : {}),
    ...(Array.isArray(parsed.omitted_truth_fields)
      ? {
          omitted_truth_fields: parsed.omitted_truth_fields.filter(
            (value): value is string => typeof value === 'string'
          ),
        }
      : {}),
  }
}

const PARTIAL_DELIVERY_COVERAGE = {
  status: 'partial',
  complete_for_request: false,
  negative_claims_allowed: false,
} as const

function boundedString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (!trimmed) return undefined
  return trimmed.slice(0, maxLength)
}

function fitSerializedEnvelope(params: {
  maxBytes: number
  build: (preview: string) => Record<string, unknown>
  minimumBase?: object
  minimumCandidates?: object[]
  omittedTruth?: object
  source: string
}): string {
  let lowerBound = 0
  let upperBound = Math.min(byteLength(params.source), params.maxBytes)
  let best = JSON.stringify(params.build(''))

  while (lowerBound <= upperBound) {
    const candidateBytes = Math.floor((lowerBound + upperBound) / 2)
    const candidate = JSON.stringify(params.build(utf8Prefix(params.source, candidateBytes)))
    if (byteLength(candidate) <= params.maxBytes) {
      best = candidate
      lowerBound = candidateBytes + 1
    } else {
      upperBound = candidateBytes - 1
    }
  }

  if (byteLength(best) <= params.maxBytes) return best

  for (const minimum of params.minimumCandidates ?? []) {
    const candidate = JSON.stringify({
      schema: CANONICAL_AGENT_PARTIAL_TOOL_RESULT_SCHEMA,
      status: 'partial',
      partial: true,
      ...params.minimumBase,
      ...minimum,
    })
    if (byteLength(candidate) <= params.maxBytes) return candidate
  }

  // maxResultBytes is clamped to at least 256 bytes by the public boundary,
  // so this explicit partial marker always fits. Never return an untyped `{}`
  // merely because optional preserved truth was itself larger than the cap.
  const fallback = {
    schema: CANONICAL_AGENT_PARTIAL_TOOL_RESULT_SCHEMA,
    status: 'partial',
    partial: true,
    ...params.minimumBase,
    ...params.omittedTruth,
  }
  if (byteLength(JSON.stringify(fallback)) <= params.maxBytes) return JSON.stringify(fallback)
  const droppedBase = Object.keys(params.minimumBase ?? {}).filter(
    (field) => field === 'error_code'
  )
  const omitted = asRecord(params.omittedTruth).omitted_truth_fields
  const minimal = {
    schema: CANONICAL_AGENT_PARTIAL_TOOL_RESULT_SCHEMA,
    status: 'partial',
    partial: true,
    ...(asRecord(params.omittedTruth).notes_omitted ? { notes_omitted: asRecord(params.omittedTruth).notes_omitted } : {}),
    omitted_truth_fields: [
      ...new Set([...(Array.isArray(omitted) ? omitted : []), ...droppedBase]),
    ],
  }
  const serialized = JSON.stringify(minimal)
  if (byteLength(serialized) <= params.maxBytes) return serialized
  // Even the omission inventory can exceed the existing cap. Explicitly disclose that the
  // entire original truth inventory (including any error identity) is unavailable here.
  return JSON.stringify({
    schema: CANONICAL_AGENT_PARTIAL_TOOL_RESULT_SCHEMA,
    status: 'partial',
    partial: true,
    ...(asRecord(params.omittedTruth).notes_omitted ? { notes_omitted: asRecord(params.omittedTruth).notes_omitted } : {}),
    omitted_truth_fields: ['all_original_truth_fields', ...droppedBase],
  })
}

/**
 * Applies the registry-owned output budget before a tool result enters the
 * transcript, persistence, diagnostics, or verified-facts state.
 */
export function enforceCanonicalAgentToolResultBudget(
  input: CanonicalAgentToolResultBudgetInput
): string {
  return fitToolResultBudget(input, 'tool')
}

function fitToolResultBudget(
  input: CanonicalAgentToolResultBudgetInput,
  budget: 'tool' | 'step'
): string {
  if (isCompleteMailComposePreviewResult(input.toolName, input.result) ||
      isContactPhotoCandidateResult(input.toolName, input.result)) return input.result
  if (isCompleteChatReplyReceiptResult(input.toolName, input.result) &&
      byteLength(input.result) <= CANONICAL_AGENT_STEP_RESULT_MAX_BYTES) return input.result
  const maxResultBytes = Math.max(256, Math.floor(input.maxResultBytes))
  const rawBytes = byteLength(input.result)
  if (rawBytes <= maxResultBytes) return input.result

  let parsed = parseJsonObject(input.result)
  let previewSource = input.result
  if (parsed && asRecord(parsed.record_change_references).schema === RECORD_CHANGE_REFERENCES_SCHEMA) {
    const { record_change_references: _hostBindings, ...body } = parsed
    parsed = body
    previewSource = JSON.stringify(body)
  }
  // Keep the original result, including its bindings, when the applicable budget fits.
  const budgetSource = budget === 'tool' ? previewSource : input.result
  const originalBytes = budgetSource === input.result ? rawBytes : byteLength(budgetSource)
  if (originalBytes <= maxResultBytes) return input.result

  const flatWorkspace = asRecord(asRecord(parsed?.applied).workspace)
  const flatSnapshot = flatWorkspace.domain === 'lagebild'
  const snapshotBody = flatSnapshot ? asRecord(parsed) : asRecord(parsed?.result)
  const snapshotMeta = asRecord(snapshotBody.read_adapter_meta)
  const snapshotAuthority = asRecord(snapshotMeta.authority)
  // One already prepared snapshot is the weekly reader's complete access path. The
  // measured 203 KB overview fits the EXISTING 262 KB durable-step budget, but the
  // generic 64 KB tool window turned it into an unresumable preview and triggered 6 reads.
  // Other tools, live reads and genuinely larger snapshots retain their existing limits.
  if (input.toolName === 'workspace_read' && maxResultBytes >= getCanonicalAgentToolRegistryEntry('workspace_read').metadata.max_result_bytes &&
      rawBytes <= CANONICAL_AGENT_STEP_RESULT_MAX_BYTES &&
      (flatSnapshot || asRecord(parsed?.capability).id === 'workspace.read') &&
      snapshotMeta.query_shape === 'lagebild.overview' && snapshotAuthority.tenant_scoped === true &&
      snapshotAuthority.source_of_truth === 'stored-lagebild-section' &&
      Array.isArray(snapshotBody.records) && snapshotBody.records.length === 1 &&
      asRecord(snapshotBody.records[0]).format === 'sara.lagebild.model-view.v1') return input.result
  // A calendar page is printed as text of about a fifth of its stored fields. The reader measured
  // that text before it filled the page, so the stored form only has to fit the same step budget.
  if (input.toolName === 'workspace_read' && maxResultBytes >= getCanonicalAgentToolRegistryEntry('workspace_read').metadata.max_result_bytes &&
      rawBytes <= CANONICAL_AGENT_STEP_RESULT_MAX_BYTES && asRecord(parsed?.capability).id === 'workspace.read' &&
      (snapshotMeta.query_shape === 'calendar.range_search' || snapshotMeta.query_shape === 'calendar.next_n') &&
      snapshotAuthority.tenant_scoped === true) return input.result
  const originalHash = createHash('sha256').update(budgetSource).digest('hex')
  const topLevelFields = parsed
    ? Object.keys(parsed)
        .slice(0, 32)
        .map((field) => field.slice(0, 80))
    : []
  const originalErrorCode = boundedString(parsed?.error_code, 120)
  const partialTruth = preservePartialTruth(parsed)
  const notes = workspaceNotesForBudget(input.toolName, parsed)

  if (originalErrorCode) {
    const priorAttemptRef = typeof parsed?.prior_attempt_ref === 'string' ? parsed.prior_attempt_ref : null
    const errorIdentity = {
      error_code: originalErrorCode,
      ...(priorAttemptRef ? { prior_attempt_ref: priorAttemptRef } : {}),
    }
    const detected = asRecord(parsed?.detected)
    const broker = asRecord(detected.tool_broker_error)
    const brokerCode = boundedString(detected.broker_error_code ?? broker.code, 120)
    const brokerTruth = {
      ...(brokerCode
        ? {
            detected: {
              broker_error_code: brokerCode,
              ...(Object.keys(broker).length
                ? {
                    tool_broker_error: Object.fromEntries(
                      [
                        'code',
                        'error_class',
                        'model_error_code',
                        'runtime_retryable',
                        'planner_retryable',
                        'provider',
                        'entity',
                        'field',
                        'automatic_recovery_attempted',
                      ]
                        .filter((key) => broker[key] !== undefined)
                        .map((key) => [key, broker[key]])
                    ),
                  }
                : {}),
            },
          }
        : {}),
      ...(typeof parsed?.runtime_retryable === 'boolean'
        ? { runtime_retryable: parsed.runtime_retryable }
        : {}),
      ...(typeof parsed?.planner_retryable === 'boolean'
        ? { planner_retryable: parsed.planner_retryable }
        : {}),
      ...(typeof asRecord(parsed?.recovery).strategy === 'string'
        ? { recovery: { strategy: asRecord(parsed?.recovery).strategy } }
        : {}),
    }
    return fitSerializedEnvelope({
      maxBytes: maxResultBytes,
      source: previewSource,
      minimumBase: errorIdentity,
      minimumCandidates: withNoteCandidates([{ ...brokerTruth, omitted_truth_fields: ['message'] }], notes),
      omittedTruth: withNoteOmission({
        omitted_truth_fields: [
          ...Object.keys(brokerTruth),
          ...(typeof parsed?.message === 'string' ? ['message'] : []),
        ],
      }, notes),
      build: (preview) => ({
        schema: 'canonical_agent_tool_error.v1',
        ...brokerTruth,
        ...errorIdentity,
        ...notes.kept,
        message:
          boundedString(parsed?.message, 1_000) ??
          `Tool ${input.toolName} returned an error payload that exceeded its result budget.`,
        what_went_wrong:
          boundedString(parsed?.what_went_wrong, 1_000) ??
          'The original structured error exceeded the tool result budget and was safely compacted.',
        retryable_by_agent:
          typeof parsed?.retryable_by_agent === 'boolean'
            ? parsed.retryable_by_agent
            : typeof parsed?.planner_retryable === 'boolean'
              ? parsed.planner_retryable
              : true,
        corrective_action:
          boundedString(parsed?.corrective_action, 1_000) ??
          'Use the error code and a narrower request or the recommended recovery path before retrying.',
        partial: true,
        truncation: {
          reason: 'max_result_bytes_exceeded',
          tool: input.toolName,
          max_result_bytes: maxResultBytes,
          original_result_bytes: originalBytes,
          original_result_sha256: originalHash,
          original_format: 'json',
          top_level_fields: topLevelFields,
          preview,
          preview_is_prefix: true,
        },
      }),
    })
  }

  const truthCandidates = partialTruthCandidates(partialTruth)
  return fitSerializedEnvelope({
    maxBytes: maxResultBytes,
    source: previewSource,
    minimumBase: {
      tool: input.toolName,
      truncation: {
        reason: 'max_result_bytes_exceeded',
        max_result_bytes: maxResultBytes,
        original_result_bytes: originalBytes,
        omitted_raw_payload: true,
      },
    },
    minimumCandidates: [
      ...withNoteCandidates(truthCandidates.filter(truth => truth.continuation), notes),
      ...withNoteCandidates(truthCandidates.filter(truth => !truth.continuation), notes),
    ],
    omittedTruth: withNoteOmission(omittedReadTruth(partialTruth, []), notes),
    build: (preview) => ({
      schema: CANONICAL_AGENT_PARTIAL_TOOL_RESULT_SCHEMA,
      status: 'partial',
      partial: true,
      tool: input.toolName,
      ...partialTruth,
      ...notes.kept,
      delivery_coverage: PARTIAL_DELIVERY_COVERAGE,
      truncation: {
        reason: 'max_result_bytes_exceeded',
        max_result_bytes: maxResultBytes,
        original_result_bytes: originalBytes,
        original_result_sha256: originalHash,
        original_format: parsed ? 'json' : 'text',
        top_level_fields: topLevelFields,
        preview,
        preview_is_prefix: true,
      },
      guidance:
        'The result was larger than this tool contract allows. Narrow the request, paginate, or expand selected records instead of relying on an unbounded payload.',
    }),
  })
}

export function enforceRegisteredCanonicalAgentToolResultBudget(
  toolName: string,
  result: string
): string {
  let maxResultBytes = 65_536
  try {
    maxResultBytes = getCanonicalAgentToolRegistryEntry(toolName as ExposedCanonicalAgentToolName)
      .metadata.max_result_bytes
  } catch {
    // Unknown internal tools still receive a safe default rather than an
    // unbounded result path.
  }
  return enforceCanonicalAgentToolResultBudget({
    toolName,
    result,
    maxResultBytes,
  })
}

// The non-atomic reply path returns these alongside its server-side receipt.
export function splitChatSourceOmissions(toolName: string, result: string) {
  const receipt = toolName === 'chat_message_create' && result.includes('"source_omissions"')
    ? parseJsonObject(result) : null
  if (!receipt || !Array.isArray(receipt.source_omissions)) return { result }

  const { source_omissions, ...toolResult } = receipt
  return { result: JSON.stringify(toolResult, null, 2), source_omissions }
}

function stepResultSourceRefs(payload: Record<string, unknown> | null): string[] {
  const refs = new Set<string>()
  for (const body of [payload ?? {}, asRecord(payload?.result)]) {
    const declared = asRecord(body.provenance).source_refs
    for (const ref of Array.isArray(declared) ? declared : []) {
      if (typeof ref === 'string') refs.add(ref)
    }
    for (const row of Array.isArray(body.records) ? body.records : []) {
      const { ref } = asRecord(row)
      if (typeof ref === 'string') refs.add(ref)
    }
  }
  return [...refs]
}

export function enforceCanonicalAgentStepResultPersistenceBudget(input: {
  toolName: string
  resultJson: Record<string, unknown>
  maxBytes?: number
}): Record<string, unknown> {
  if (input.toolName === 'chat_message_create' && input.resultJson.queued_memory) {
    // The full set of expected receipts must survive diagnostic compaction.
    const { queued_memory, ...resultJson } = input.resultJson
    return { ...enforceCanonicalAgentStepResultPersistenceBudget({ ...input, resultJson }), queued_memory }
  }
  if (input.toolName === 'chat_message_create' && Array.isArray(input.resultJson.source_omissions)) {
    const { source_omissions, ...resultJson } = input.resultJson
    // Each omitted source must stay countable even when the ordinary step result exceeds its budget.
    return { ...enforceCanonicalAgentStepResultPersistenceBudget({ ...input, resultJson }), source_omissions }
  }
  const maxBytes = Math.max(
    2_048,
    Math.floor(input.maxBytes ?? CANONICAL_AGENT_STEP_RESULT_MAX_BYTES)
  )
  const serialized = JSON.stringify(input.resultJson)
  const { runtime_timings: runtimeTimings, ...content } = input.resultJson
  const rawToolResult = content.tool_result
  const compactedWorkspace = input.toolName !== 'workspace_read' ? null
    : typeof rawToolResult !== 'string' ? asRecord(rawToolResult)
      : rawToolResult.includes('"notes_omitted"') ? parseJsonObject(rawToolResult) : null
  const notesOmittedByToolBudget = compactedWorkspace?.partial === true && Number(compactedWorkspace.notes_omitted) > 0
  const serializedTimings = JSON.stringify(runtimeTimings)
  const timingsBytes = serializedTimings === undefined ? 0 : byteLength(serializedTimings)
  const timingsOmitted = timingsBytes > CANONICAL_AGENT_STEP_TIMINGS_MAX_BYTES
  const timingOmission = timingsOmitted ? {
    omitted_fields: [...new Set([
      ...(Array.isArray(asRecord(content.persistence).omitted_fields)
        ? asRecord(content.persistence).omitted_fields as unknown[] : []),
      'runtime_timings',
    ])],
    timings_bytes: timingsBytes,
  } : {}
  const resultJson: Record<string, unknown> = timingsOmitted || notesOmittedByToolBudget
    ? { ...content, persistence: {
        ...asRecord(content.persistence), status: 'partial', reason: 'step_result_budget_exceeded',
        max_step_result_bytes: maxBytes, original_step_result_bytes: byteLength(serialized),
        ...timingOmission,
      } }
    : content
  // Diagnostics have their own budget; every content fallback keeps the committed receipt.
  const authority = {
    ...('runtime_authority' in content ? { runtime_authority: content.runtime_authority } : {}),
    ...('message_id' in content ? { message_id: content.message_id } : {}),
    ...('prior_attempt_ref' in content ? { prior_attempt_ref: content.prior_attempt_ref } : {}),
  }
  const attachTimings = (result: Record<string, unknown>): Record<string, unknown> =>
    runtimeTimings !== undefined && !timingsOmitted
      ? { ...result, runtime_timings: runtimeTimings } : result
  if (isCompleteMailComposePreviewResult(input.toolName, resultJson.tool_result) ||
      isContactPhotoCandidateResult(input.toolName, resultJson.tool_result) ||
      byteLength(JSON.stringify(resultJson)) <= maxBytes) {
    return resultJson === content ? input.resultJson : attachTimings(resultJson)
  }

  const toolResult = typeof rawToolResult === 'string' ? rawToolResult : JSON.stringify(rawToolResult ?? null)
  const parsedToolResult = compactedWorkspace ?? parseJsonObject(toolResult)
  const partialTruth = preservePartialTruth(parsedToolResult)
  const notes = workspaceNotesForBudget(input.toolName, parsedToolResult)
  const sourceRefs = stepResultSourceRefs(parsedToolResult)
  const sourceTruth = sourceRefs.length ? { provenance: { source_refs: sourceRefs } } : {}
  const omittedSourceTruth = sourceRefs.length ? { source_refs_omitted: sourceRefs.length } : {}
  const withSourceRefs = (value: string): string => {
    const body = sourceRefs.length ? parseJsonObject(value) : null
    if (!body) return value
    const result = asRecord(body.result)
    if (Object.keys(result).length) {
      return JSON.stringify({
        ...body, result: { ...result, provenance: { ...asRecord(result.provenance), source_refs: sourceRefs } },
      })
    }
    return JSON.stringify({ ...body, provenance: { ...asRecord(body.provenance), source_refs: sourceRefs } })
  }
  const sourceTruthBytes = sourceRefs.length ? byteLength(JSON.stringify(JSON.stringify(sourceTruth))) : 0
  const persistence = {
    status: 'partial',
    reason: 'step_result_budget_exceeded',
    ...timingOmission,
    max_step_result_bytes: maxBytes,
    original_step_result_bytes: byteLength(serialized),
  }
  const fitStepEnvelope = (envelope: Record<string, unknown>) => {
    const fixed = { ...envelope, tool_result: '' }
    const fitted = fitToolResultBudget({
      toolName: input.toolName,
      result: toolResult,
      maxResultBytes: maxBytes - byteLength(JSON.stringify(fixed)) - sourceTruthBytes - 128,
    }, 'step')
    if (sourceRefs.length && partialTruth.continuation?.token &&
        preservePartialTruth(parseJsonObject(fitted)).continuation?.token !== partialTruth.continuation.token)
      return undefined
    return { ...fixed, tool_result: withSourceRefs(fitted) }
  }
  const lostNotes = (result: Record<string, unknown>) =>
    Number(parseJsonObject(String(result.tool_result))?.notes_omitted ?? 0) > Number(notes.kept.notes_omitted ?? 0)
  // Preserve the complete tool result when only the surrounding content is oversized.
  if (runtimeTimings !== undefined) {
    const sourceReceipt = {
      ...authority,
      runtime_references: resultJson.runtime_references,
      persistence,
      tool_result: !sourceRefs.length ? resultJson.tool_result : typeof resultJson.tool_result === 'string'
        ? withSourceRefs(toolResult) : parseJsonObject(withSourceRefs(toolResult)),
    }
    if (byteLength(JSON.stringify(sourceReceipt)) <= maxBytes) return attachTimings(sourceReceipt)
  }
  const candidate = fitStepEnvelope({
    ...resultJson, persistence: { ...asRecord(resultJson.persistence), ...persistence },
  })
  if (candidate && !lostNotes(candidate) && byteLength(JSON.stringify(candidate)) <= maxBytes) return attachTimings(candidate)

  const runtimeReferences = resultJson.runtime_references
  const minimal = fitStepEnvelope({
    ...authority,
    runtime_references: runtimeReferences,
    persistence,
  })
  if (minimal && !lostNotes(minimal) && byteLength(JSON.stringify(minimal)) <= maxBytes) return attachTimings(minimal)

  // The principal-mail record is tiny and must survive the omission: the loop already counts this
  // snapshot as persisted, so a later step would not write it again (principalMailExposure.ts).
  const principalMailRead =
    runtimeReferences && typeof runtimeReferences === 'object' && !Array.isArray(runtimeReferences)
      ? (runtimeReferences as Record<string, unknown>).principal_mail_read
      : undefined
  const omittedRuntimeReferences = {
    schema: 'sara.canonical-agent.runtime-references.v2',
    snapshot_kind: 'omitted',
    omission_reason: 'step_result_budget_exceeded',
    ...(principalMailRead && typeof principalMailRead === 'object'
      ? { principal_mail_read: principalMailRead }
      : {}),
  }
  // References of a long session can be larger than the whole limit. They cost the step its answer only
  // when that does not fit either.
  const answered = { ...authority, persistence: { ...persistence, omitted_fields: [
    ...new Set([...Array.isArray(asRecord(persistence).omitted_fields) ? asRecord(persistence).omitted_fields as unknown[] : [], 'runtime_references'])] },
    runtime_references: omittedRuntimeReferences, tool_result: rawToolResult }
  if (rawToolResult !== undefined && byteLength(JSON.stringify(answered)) <= maxBytes) return attachTimings(answered)
  const outermostFixed = {
    ...authority,
    persistence,
    tool_result: '',
    runtime_references: omittedRuntimeReferences,
  }
  const truthCandidates = partialTruthCandidates(partialTruth)
  const continuationCandidates = partialTruth.continuation
    ? truthCandidates.filter((candidate) => candidate.continuation)
    : truthCandidates
  const coverageOnlyCandidates = partialTruth.continuation
    ? truthCandidates.filter((candidate) => candidate.coverage && !candidate.continuation)
    : []
  const outermostBody = {
    schema: CANONICAL_AGENT_PARTIAL_TOOL_RESULT_SCHEMA,
    status: 'partial',
    partial: true,
  }
  const truncation = {
    tool: input.toolName,
    truncation: {
      reason: persistence.reason,
      max_step_result_bytes: maxBytes,
      original_step_result_bytes: persistence.original_step_result_bytes,
    },
  }
  const withCoverage = (truth: PreservedPartialTruth) => ({
    ...truncation, ...truth, delivery_coverage: PARTIAL_DELIVERY_COVERAGE,
  })
  const fitOutermost = (truthCandidates: readonly object[]) => {
    for (const refs of sourceRefs.length ? [sourceTruth, omittedSourceTruth] : [sourceTruth]) {
      for (const truth of withNoteCandidates(truthCandidates, notes)) {
        const outermost = {
          ...outermostFixed,
          tool_result: JSON.stringify({ ...outermostBody, ...truth, ...refs }),
        }
        if (byteLength(JSON.stringify(outermost)) <= maxBytes) return attachTimings(outermost)
      }
    }
  }
  // Keep the exact continuation even if duplicated truncation prose must be omitted.
  const withContinuation = fitOutermost([
    ...continuationCandidates.map(withCoverage), ...continuationCandidates,
  ])
  if (withContinuation) return withContinuation
  const withoutContinuation = fitOutermost([
    ...coverageOnlyCandidates.map(withCoverage),
    { ...truncation, ...omittedReadTruth(partialTruth, []) },
  ])
  if (withoutContinuation) return withoutContinuation

  // Unreachable with the 2 KiB public minimum, but retain a typed and truthful
  // fallback if that invariant is ever changed independently.
  return attachTimings({ ...outermostFixed, ...omittedSourceTruth, ...notes.omitted })
}
