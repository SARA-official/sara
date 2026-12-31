import type { DelegationReceipt } from '../../../../coordination/delegation/handover'
import { checkDelegatedAction } from '../../../../coreengine/delegationAdmissionSnapshot'
import { agentSessionScope, incrementCanonicalDispatchCounters, listPriorCanonicalWriteStepsPage, listSettledCanonicalSearchStepsPage, recordCanonicalAppliedDispatchRepair, writeCanonicalChatReplyCheckpoint } from '../../../../db/repositories/agentSession'
import type { ChatSourceOmission } from '../../../../coreengine/types'
import type { NativeToolCall } from '../../../../ai-runtime/messages/chatTurnTypes'
import { resolveModelChatLinks, resolveModelReferences, ModelReferenceUnavailableError, type ModelReferenceScope, type ModelReferenceState } from '../../../../toolbroker/ModelReferenceBroker'
import { executeCustomRecordChange } from '../customRecordChange'
import { canonicalToolBusinessArguments, dataChangeSchema, DATA_CHANGE_NATIVE_TOOL_NAMES } from '../../tools/schemas'
import { addConfirmedWriteDisplay } from '../../../../coreengine/presenter/confirmedWriteDisplay'
import { recordUndispatchedArgumentRefusal, repairLogValue } from '../../tools/executor/toolArgumentRepairLog'
import { applyExecutionToolErrorContract } from '../../tools/executor/executionToolErrors'
import type { CanonicalAgentChatContextBundle } from '../../sources/chat/context'
import { createHash } from 'node:crypto'
import { findCanonicalAgentToolRegistryEntry } from '../../tools/registry'
import { isCanonicalBusinessWrite, projectCanonicalWriteResult } from '../../tools/contracts/writeResult'
import type { getDatabase } from '../../../../config/database'
import { beginLogolyticsTurnPhase } from '../../../../observability/logolytics'
import { type Transaction } from 'kysely'
import type { Database } from '../../../../config/database'
import type { CanonicalAgentSourceAdapter } from '../../sources/types'
import type { CanonicalAgentExecutorInput } from '../../tools/executor'
import { createCanonicalChatReplyPresenter, resolveCanonicalChatReplySources } from '../../tools/executor/chatTools'
import { ANSWER_CORE_DELIVERY_CHANGED, type CanonicalAgentExecutorRuntime } from '../../tools/executor/shared'
import { parseCanonicalAgentToolError, toCanonicalAgentToolErrorEnvelope } from '../../tools/contracts/errors'
import { labelPrincipalMailDerivedPayload } from '../../tools/executor/principalMailExposure'
import { resolveKnowledgePageCursor } from '../../tools/executor/references'
import { attachAutoSourcesToChatPayload, loadPriorChatCitations } from '../chatSourceAttachment'
import { isLegacyDeliveredChatMarker } from '../chatTranscriptReceipt'
import { rememberAuthoredChatLinkArguments } from '../chatReplyStream'
import { unlinkedChatSourceNames, chatReadCoverageSentence, isChatUtilityOutputContent, readEarlyChatSourceOmissions, recordChatSourceOmission, rememberEarlyChatSourceOmissions } from '../../../../services/chat/chatSemanticMessages'
import { isTestMarker } from '../../../../services/lagebild/semantics'
import { isTestThreadTitle } from '../../../../services/retrieval/ChatReadGatewayService'
import { detectCurrentMessageLanguage } from '../../promptContext'
import type { AnswerCoreReview } from '../answerCore'
import { writeRunToolScopeSnapshot } from '../runTerminalGuards'
import { isAgentRuntimeDurabilityReady } from '../schemaReadiness'
import { readProactiveReplyDeltas } from '../../../../services/ProactivePolicy'
import { proactiveUnavailableSourceNotice } from '../../../../services/ProactiveWakeText'
import { appendChatClaimFailureNotice, judgeProactiveSourceClaims, repairChatSourceClaims, recordClaimQualityFailure, type ChatSourceClaimRepair, type ClaimQualityFailure } from '../../../../services/ProactiveSourceClaimJudgment'
import { formatStructuredError } from '../../tools/executor/errors'
import { injectHiddenOccTimestamps, OPEN_CHAT_READ_STATE, currentOpenChatReadState, chatSourceCoverageReadsForFinalization, type ChatReadCoverageCount } from '../loopToolSupport'
import { normalizeCanonicalWriteToolInput } from './normalizeCanonicalWriteToolInput'
import {
  enrichChatMessageCreatePayload,
  omitModelChatMessageRouting,
  enrichWorkspaceEvidenceReportPayload,
  readPendingUserMessageIds,
} from './payloadEnrichment'

export interface PreparedCanonicalAgentOperation {
  payload: Record<string, unknown>
  answerCoreReviewed?: true
  projectResult?: (result: string, refusalCode?: string) => string
  execute: (input: Pick<CanonicalAgentExecutorInput, 'runtime' | 'progress'>) => Promise<string>
}

function measureToolExecution(execute: () => Promise<string>): Promise<string> {
  const end = beginLogolyticsTurnPhase('tools')
  if (!end) return execute()
  return (async () => {
    try {
      return await execute()
    } finally {
      end()
    }
  })()
}

/** Dispatch an already-admitted native call through the canonical executor boundary. */
export function dispatchCanonicalNativeTool(
  sourceAdapter: Pick<CanonicalAgentSourceAdapter<any>, 'executeTool'>,
  input: CanonicalAgentExecutorInput,
): Promise<string> {
  return measureToolExecution(() => sourceAdapter.executeTool(input))
}

export interface CanonicalAgentOperationContext {
  db: ReturnType<typeof getDatabase>
  tenantId: string
  agentId: string
  userId: string | null
  chatTurnId?: string | null
  answerCoreReview?: AnswerCoreReview
  /** Existing run-local allowance, read from the loop; never taken from tool arguments. */
  readonly chatReplySchemaCorrectionUsed?: boolean
  sourceType: CanonicalAgentSourceAdapter['sourceType']
  sourceAdapter: Pick<CanonicalAgentSourceAdapter<any>, 'injectHiddenFields' | 'executeTool'>
  state: {
    context: Parameters<typeof injectHiddenOccTimestamps>[0]['context']
    referenceStore: NonNullable<CanonicalAgentExecutorInput['referenceStore']>
    session: { id: string }
    run: { id: string; started_at?: Date; tool_scope_hash: string | null; tool_scope_snapshot_json: Record<string, unknown>; lease_owner: string | null; lease_generation: number | null }
    /** Thinking collected from the provider stream in this run; fills reasoning_content when the model left it empty. */
    reasoningText?: string
  }
  /** The chat writer's final content is fixed before dispatch; a visible draft must match it. */
  onChatReplyFinalContent?: (content: string, options: { forceReplace?: boolean }) => Promise<boolean>
}

const SEARCH_READ_TOOLS = new Set(['workspace_read', 'connected_system_read', 'connected_result_read'])

function jsonObject(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    try { return jsonObject(JSON.parse(value)) } catch { return null }
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null
}

const WRITE_DENIAL_CODES = new Set([
  'POLICY_DENIED', 'POLICY_VIOLATION', 'PERMISSION_DENIED', 'FORBIDDEN',
  'CAPABILITY_NOT_LOADED_OR_AUTHORIZED',
  'CONNECTION_WRITE_ACCESS_DISABLED', 'UCONNECTOR_WRITE_ACCESS_DISABLED', 'WRITE_ACCESS_DISABLED',
])
const REJECTED_STEP_CODES = new Set([
  ...WRITE_DENIAL_CODES, 'UNKNOWN_OPERATION', 'SCHEMA_VALIDATION_FAILED',
  'REPEATED_UNSUCCESSFUL_SEARCH', 'CONFIRMATION_REQUIRED', 'CONFLICT', 'WRITE_OUTCOME_UNCERTAIN',
])

function hasAppliedArgumentRepair(receipts: unknown): boolean {
  return Array.isArray(receipts) && receipts.some(receipt => {
    const repair = jsonObject(receipt)
    return typeof repair?.kind === 'string' && typeof repair.detail === 'string'
      && repair.execution !== 'not_executed' && !repair.kind.endsWith('_rejected')
  })
}

/** An authority-owned reply/wait can settle before the executor returns its repair receipts.
 * Record the existing normalizer's applied-call receipt before effects. The existing step
 * checkpoint deduplicates repeated callbacks/recovery; the run lock keeps step-writer lock order.
 */
async function recordAppliedDispatchRepair(context: CanonicalAgentOperationContext,
  runtime: NonNullable<CanonicalAgentExecutorInput['runtime']>, repairs: unknown): Promise<void> {
  if (!runtime.stepId || !hasAppliedArgumentRepair(repairs)) return
  await recordCanonicalAppliedDispatchRepair(agentSessionScope(context.tenantId, context.db), {
    sessionId: context.state.session.id, runId: context.state.run.id,
    stepId: runtime.stepId, toolCallId: runtime.toolCallId,
    leaseOwner: runtime.runLeaseOwner, leaseGeneration: runtime.runLeaseGeneration
  })
}

/** The existing pending Chat write owns its draft and quality receipts. This update never
 * creates a visible message; the canonical writer atomically settles this same durable step. */
async function recordChatReplyCheckpoint(context: CanonicalAgentOperationContext,
  runtime: CanonicalAgentExecutorInput['runtime'], key: 'chat_final_draft' | 'chat_source_claim_repairs', value: unknown): Promise<void> {
  if (!runtime?.stepId && !runtime?.toolCallId) throw new Error('CHAT_REPLY_DRAFT_STEP_REQUIRED')
  const result = await writeCanonicalChatReplyCheckpoint(agentSessionScope(context.tenantId, context.db), {
    sessionId: context.state.session.id, runId: context.state.run.id,
    stepId: runtime.stepId, toolCallId: runtime.toolCallId,
    leaseOwner: runtime.runLeaseOwner, leaseGeneration: runtime.runLeaseGeneration, key, value
  })
  if (result.rows.length !== 1) throw new Error('CHAT_REPLY_DRAFT_NOT_PERSISTED')
}

/** Called only after a step was inserted/settled under the existing live-run lock, in that
 * same transaction. Conflicts, duplicate settlement and rollback cannot increment twice.
 * Admission refusals use this too: they never enter the tool execution closure.
 * Count calls, not individual repair receipts; inspect only the executor envelope, never records.
 */
export async function recordCanonicalDispatchCounters(input: {
  db: Transaction<Database>
  tenantId: string
  runId: string
  stepId: string
  resultStatus: string
  resultJson: Record<string, unknown>
}): Promise<void> {
  const raw = 'tool_result' in input.resultJson ? input.resultJson.tool_result : input.resultJson
  const result = jsonObject(raw)
  const error = input.resultStatus === 'error'
    ? parseCanonicalAgentToolError(typeof raw === 'string' ? raw : JSON.stringify(raw)) : null
  if (error) await recordUndispatchedArgumentRefusal({ ...input, result: typeof raw === 'string' ? raw : JSON.stringify(raw) })
  const rejected = error && REJECTED_STEP_CODES.has(error.error_code) ? 1 : 0
  const repaired = hasAppliedArgumentRepair(result?.argument_repairs) ? 1 : 0
  if (!rejected && !repaired) return
  await incrementCanonicalDispatchCounters(agentSessionScope(input.tenantId, input.db), { runId: input.runId, stepId: input.stepId, rejected: rejected, repaired: repaired })
}

function orderedJson(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(orderedJson)
  const object = value !== null && typeof value === 'object' ? value as Record<string, unknown> : null
  return object ? Object.fromEntries(Object.keys(object).sort().map(key => [key, orderedJson(object[key])])) : value
}

function searchIdentity(toolName: string, payload: unknown): string | null {
  const request = jsonObject(canonicalToolBusinessArguments(toolName, jsonObject(payload)))
  if (!request) return null
  // Every actual selector, cursor, query and answer contract remains part of the request.
  return JSON.stringify(orderedJson(request))
}

function unsuccessfulSearchOutcome(resultJson: unknown, resultStatus: string, pageNext: boolean): 'unsuccessful' | 'successful' | 'other' {
  const persisted = jsonObject(resultJson)
  const envelope = persisted && 'tool_result' in persisted ? jsonObject(persisted.tool_result) : persisted
  const result = envelope?.schema === 'canonical_agent_tool_result_partial.v1'
    ? envelope : jsonObject(envelope?.result)
  const meta = jsonObject(result?.read_adapter_meta ?? envelope?.read_adapter_meta)
  const deadline = [envelope, result, meta].some(value => value?.status === 'deadline'
    || jsonObject(value?.read_outcome)?.status === 'deadline'
    || jsonObject(value?.answerability)?.reason_code === 'read_deadline_exceeded')
  // A deadline can carry authorized partial facts. Keep those facts in the prior result;
  // they do not turn that interrupted search into a completed successful attempt.
  if (deadline) {
    // Waiting again on the same live read is a continuation, not a second source attempt.
    if (pageNext && typeof jsonObject(meta?.read_outcome)?.elapsed_ms === 'number' &&
        jsonObject(meta?.continuation)?.supported === true) return 'other'
    return 'unsuccessful'
  }
  if (!result || resultStatus !== 'success' || !['success', 'partial'].includes(String(result.status))) return 'other'
  if (Array.isArray(result.records)) return result.records.length ? 'successful' : 'unsuccessful'
  return result.status === 'success' ? 'successful' : 'other'
}

type Attempt = {
  read?: { step: number; hash: string }
  failure?: unknown
}

function observeAttempt(attempts: Map<string, Attempt>, tool: string, payload: unknown,
  step: number, raw: string, failed: boolean, replay = false): string {
  const identity = searchIdentity(tool, payload)
  if (identity === null) return raw
  const key = tool + ':' + createHash('sha256').update(identity).digest('hex')
  const attempt = attempts.get(key) ?? {}
  const previous = attempt.failure
  const read = attempt.read
  const result = jsonObject(raw)
  // Never compare our own hints or nest the first failure inside every subsequent one.
  const body = { ...(result ?? {}) }
  if (replay) {
    delete body.repeat_of_step
    delete body.repeat_hint
    delete body.previous_failure
  }
  const hints: Record<string, unknown> = {}
  if (replay && result?.previous_failure != null) attempt.failure ??= result.previous_failure
  if (failed) {
    attempt.failure ??= result ? body : raw
  } else if (findCanonicalAgentToolRegistryEntry(tool)?.metadata.side_effects === false) {
    const hash = createHash('sha256').update(result ? JSON.stringify(orderedJson(body)) : raw).digest('hex')
    if (read) {
      hints.repeat_of_step = read.step
      hints.repeat_hint = hash === read.hash
        ? `Same as step ${read.step}, result unchanged`
        : `Changed since step ${read.step}`
    }
    attempt.read = { step, hash }
  }
  if (attempt.failure !== undefined || attempt.read) attempts.set(key, attempt)
  if (previous !== undefined) hints.previous_failure = previous
  if (replay || !Object.keys(hints).length) return raw
  const envelope = result ?? (failed ? parseCanonicalAgentToolError(raw) : null) ?? { result: raw }
  return JSON.stringify({ ...envelope, ...hints })
}

// One history per Chat loop. Reuse authorized steps on resume, without issuing a
// history query for each tool or touching the unsuccessful-search admission rule.
export function createChatAttemptHints(turn: string, context: Pick<CanonicalAgentChatContextBundle, 'chat_turn_steps'>) {
  const attempts = new Map<string, Attempt>()
  for (const row of context.chat_turn_steps?.() ?? []) {
    if (row.context_turn_id !== turn || !['success', 'error'].includes(row.result_status)) continue
    const value = jsonObject(row.result_json)?.tool_result ?? row.result_json
    if (value == null) continue
    observeAttempt(attempts, row.tool_key, row.normalized_input_json ?? row.input_json,
      row.step_index, typeof value === 'string' ? value : JSON.stringify(value), row.result_status === 'error', true)
  }
  return (tool: string, payload: unknown, step: number, raw: string, failed: boolean) =>
    observeAttempt(attempts, tool, payload, step, raw, failed)
}

async function repeatedSearchRefusal(
  context: CanonicalAgentOperationContext,
  toolName: string,
  payload: Record<string, unknown>,
): Promise<string | null> {
  if (!SEARCH_READ_TOOLS.has(toolName) || (context.sourceType === 'chat' && !context.chatTurnId)) return null
  const identity = searchIdentity(toolName, payload)
  if (identity === null) return null
  // Carrier admission already resolves native/execute/capability_use to the same tool key.
  // Query after write-ahead but before execution; running steps and internal adapter retries
  // are not model-issued settled attempts. No result-count cap hides a successful reset.
  const rows: Awaited<ReturnType<typeof listSettledCanonicalSearchStepsPage>>['rows'] = []
  let historyAfter: string | null = null
  do {
    const page = await listSettledCanonicalSearchStepsPage(agentSessionScope(context.tenantId, context.db), {
      sessionId: context.state.session.id, runId: context.state.run.id, sourceType: context.sourceType,
      chatTurnId: context.chatTurnId, userId: context.userId, toolName, after: historyAfter
    })
    rows.push(...page.rows)
    historyAfter = page.next
  } while (historyAfter)
  let unsuccessful = 0
  for (const row of rows) {
    if (searchIdentity(toolName, row.normalized_input_json ?? row.input_json) !== identity) continue
    const outcome = unsuccessfulSearchOutcome(row.result_json, row.result_status, payload.page === 'next')
    if (outcome === 'successful') break
    if (outcome === 'unsuccessful') unsuccessful += 1
    // Earlier host refusals and other errors never reset the two actual unsuccessful reads.
    if (unsuccessful >= 2) return JSON.stringify({
      ...toCanonicalAgentToolErrorEnvelope({
        error_code: 'REPEATED_UNSUCCESSFUL_SEARCH',
        message: 'Two identical searches in this turn already ended in a deadline or returned no records. This third identical search was not executed.',
        corrective_action: 'Change the explicit query/selectors or use an actual returned continuation cursor, or report the remaining limit. Preserve earlier partial facts and their uncertainty; do not claim absence or complete coverage.',
        runtime_retryable: false,
        planner_retryable: true,
      }),
      status: 'not_executed',
      executed: false,
    })
  }
  return null
}

/** Existing writers retain durable crash/retry reconciliation. This
 * turn-local guard reuses confirmed denials, reports duplicate effects and detects same-name conflicts.
 * It reads existing write-ahead steps. Mutations are serialized by the canonical loop.
 */
async function priorCanonicalWriteResult(context: CanonicalAgentOperationContext, toolName: string,
  payload: Record<string, unknown>, specialistOwnsEffectReplay: boolean, stepId?: string,
): Promise<{ result: string; reusedDenial?: true } | null> {
  if (context.sourceType === 'chat' && !context.chatTurnId) return null
  const schema = findCanonicalAgentToolRegistryEntry(toolName)?.schema
  const identity = (value: unknown): { key: string; title: string | null } | null => {
    const supplied = jsonObject(canonicalToolBusinessArguments(toolName, jsonObject(value)))
    if (!supplied) return null
    if (toolName === 'execute' && supplied.operation === 'data.change') {
      const parsed = dataChangeSchema.safeParse(supplied.arguments)
      if (!parsed.success || parsed.data.entity !== 'custom_entity_record') return null
      const { record_version: _version, ...fields } = parsed.data.fields
      const logical = { ...parsed.data, fields }
      return { key: createHash('sha256').update(JSON.stringify([toolName, orderedJson(logical)])).digest('hex'),
        title: !parsed.data.reference && typeof fields.title === 'string'
          ? `${String(fields.entity_type_id)}:${fields.title}` : null }
    }
    // OCC tokens are host-owned preconditions, not another requested business effect.
    const logicalArguments = Object.fromEntries(Object.entries(supplied).filter(([key]) =>
      !key.startsWith('expected_') && !(toolName === 'crm_contact_update' && key === 'record_version')))
    const parsed = schema?.safeParse(toolName === 'crm_contact_update'
      ? {...logicalArguments, ...(typeof supplied.record_version === 'number' ? {record_version: supplied.record_version} : {})}
      : logicalArguments)
    if (!parsed?.success) return null
    const normalizedArguments = parsed.data as Record<string, unknown>
    const arguments_ = Object.fromEntries(Object.entries(normalizedArguments).filter(([key]) =>
      !key.startsWith('expected_') && !(toolName === 'crm_contact_update' && key === 'record_version')))
    return { key: createHash('sha256').update(JSON.stringify([toolName, orderedJson(arguments_)])).digest('hex'),
      title: toolName === 'initiative_create' && typeof arguments_.name === 'string' ? arguments_.name
        : ['task_create', 'note_create'].includes(toolName) && typeof arguments_.title === 'string' ? arguments_.title : null }
  }
  const requested = identity(payload)
  if (!requested) return null // The canonical executor owns schema failures.
  const rows: Awaited<ReturnType<typeof listPriorCanonicalWriteStepsPage>>['rows'] = []
  let historyAfter: string | null = null
  do {
    const page = await listPriorCanonicalWriteStepsPage(agentSessionScope(context.tenantId, context.db), {
      sessionId: context.state.session.id, runId: context.state.run.id, sourceType: context.sourceType,
      chatTurnId: context.chatTurnId, userId: context.userId, toolName, after: historyAfter, excludeStepId: stepId
    })
    rows.push(...page.rows)
    historyAfter = page.next
  } while (historyAfter)
  for (const row of rows) {
    // Carrier admission can discard malformed arguments before recording the attempt.
    if (jsonObject(row.error_json)?.refusal_kind === 'invalid_provider_arguments') continue
    const previous = identity(row.normalized_input_json ?? row.input_json)
    if (!previous || (previous.key !== requested.key && (requested.title === null || previous.title !== requested.title))) continue
    const persisted = jsonObject(row.result_json)
    const raw = persisted && 'tool_result' in persisted ? persisted.tool_result : persisted
    const original = typeof raw === 'string' ? raw : JSON.stringify(raw)
    if (row.result_status === 'error') {
      const denial = jsonObject(raw)
      const error = parseCanonicalAgentToolError(original, { includeStatusErrorObject: true })
      // A revoked delegation can be restored. Re-evaluate the live grant on the next attempt.
      if (jsonObject(denial?.detected)?.delegation_handover) continue
      const code = error?.error_code ?? denial?.code
      if (denial && typeof code === 'string' && WRITE_DENIAL_CODES.has(code.split(':', 1)[0]) &&
          denial.runtime_retryable !== true && error?.runtime_retryable !== true &&
          denial.executed !== true && denial.outcome !== 'unconfirmed' && denial.status !== 'unconfirmed') {
        if (previous.key !== requested.key) continue
        const priorAttemptRef = typeof persisted?.prior_attempt_ref === 'string'
          ? persisted.prior_attempt_ref : `agent_session_step:${row.id}`
        const evidenceRefs = Array.isArray(denial.evidence_refs) ? denial.evidence_refs : []
        return { reusedDenial: true, result: JSON.stringify({
          ...(row.action_log_id ? { action_log_id: row.action_log_id } : {}),
          ...denial,
          error_code: code,
          prior_attempt_ref: priorAttemptRef,
          evidence_refs: [...new Set([...evidenceRefs, priorAttemptRef])],
        }) }
      }
    }
    const result = jsonObject(projectCanonicalWriteResult(toolName, payload, original))
    // A preview explicitly confirms no write. Its owner may prepare it again; it is not an
    // uncertain business mutation, and no approval is inferred from it.
    if (result?.state === 'preview' && result.saved === false) continue
    if (row.result_status === 'success' && result && !result.error_code
        && result.outcome !== 'rejected' && result.outcome !== 'not_offered') {
      if (specialistOwnsEffectReplay) continue
      const fields = {
        ...(result.delegation_id && result.task_version ? { delegation_id: result.delegation_id,
          delegated_task_id: result.delegated_task_id, task_version: result.task_version } : {}),
        what: result.what ?? null, where: result.where ?? null, id: result.id ?? null,
        state_after: result.state_after ?? null, transition: null }
      if (fields.id !== null || result.outcome === 'executed') {
        if (previous.key !== requested.key) return { result: JSON.stringify({ ...fields,
          outcome: 'rejected', code: 'conflict', error_code: 'CONFLICT',
          message: 'Ein Eintrag mit diesem Namen wurde in diesem Auftrag bereits mit anderem Inhalt angelegt. Es wurde kein weiterer Eintrag angelegt.',
          runtime_retryable: false, planner_retryable: false }) }
        // Never replay the first action's success/postconditions: this call changed nothing.
        return { result: JSON.stringify({ ...fields, ...(result.display_labels ? { display_labels: result.display_labels } : {}), outcome: 'executed_no_effect', code: 'already_exists',
          message: 'Das Ergebnis ist bereits vorhanden. Dieser Aufruf hat nichts geändert.' }) }
      }
    }
    if (row.result_status === 'running' ||
        !result || result.runtime_retryable === true
        || (row.result_status === 'success' && result.id == null && !result.error_code && result.outcome !== 'executed_no_effect')
        || (row.result_status === 'error'
          && !REJECTED_STEP_CODES.has(String(result.error_code)))) return { result: JSON.stringify({
      ...toCanonicalAgentToolErrorEnvelope({
        error_code: 'WRITE_OUTCOME_UNCERTAIN',
        message: 'Das Ergebnis des vorherigen Schreibversuchs ist noch unklar. Es muss zuerst abgeglichen werden; der Aufruf wurde nicht wiederholt.',
        corrective_action: 'Reconcile the previous write using its persisted execution record and the current canonical target state. Do not repeat the write while its outcome remains unknown.',
        runtime_retryable: false,
        planner_retryable: false,
        retryable_by_agent: false,
      }),
      what: result?.what ?? null, where: null, id: null, state_after: null, transition: null,
      outcome: 'rejected', code: 'WRITE_OUTCOME_UNCERTAIN',
    }) }
  }
  return null
}

/** Only identity fields take a number of the memory block; a number in prose stays text. */
function resolveMemoryHandles(input: Record<string, unknown>, handles: ReadonlyMap<string, string>): Record<string, unknown> {
  const resolve = (value: unknown, key: string): unknown => {
    if (typeof value === 'string' && /(?:^|_)(?:id|ref)$|(?:Id|Ref)$/.test(key) && /^k[1-9][0-9]*$/.test(value)) {
      const restored = handles.get(value)
      if (!restored) throw new ModelReferenceUnavailableError()
      return restored
    }
    if (Array.isArray(value)) return value.map(child => resolve(child, key))
    if (value && typeof value === 'object') return resolveMemoryHandles(value as Record<string, unknown>, handles)
    return value
  }
  return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, resolve(value, key)]))
}

/** The single B57 ingress owner. Called before carrier/schema admission, so
 * validators and all later ACL/OCC gates receive the native server-owned values. */
export function restoreCanonicalAgentModelCall(
  call: NativeToolCall, store: ModelReferenceState | null, scope: ModelReferenceScope, memoryHandles?: ReadonlyMap<string, string>
): NativeToolCall {
  let restored: NativeToolCall
  let chatLinksRewritten = false
  let sourceOmissionNames: string[] | undefined
  const omissions: ChatSourceOmission[] = []
  // Chat routing is injected from the host after public carrier admission. An
  // invented alias in those ignored model fields must not veto the authored reply.
  const argumentsForAdmission = call.name === 'chat_message_create'
    ? omitModelChatMessageRouting(call.arguments) : call.arguments
  try {
    let named = memoryHandles ? resolveMemoryHandles(argumentsForAdmission, memoryHandles) : argumentsForAdmission
    if (call.name === 'chat_message_create' && typeof named.content === 'string') {
      const { text, omissionCount } = resolveModelChatLinks(named.content, store ?? {}, scope, href => {
        omissions.push(recordChatSourceOmission('url', 'link_not_issued', href))
      })
      if (text !== named.content || omissionCount > 0) {
        chatLinksRewritten = true
        const responseLanguage = typeof named.response_language === 'string' ? named.response_language : undefined
        if (omissionCount > 0) sourceOmissionNames = unlinkedChatSourceNames(detectCurrentMessageLanguage(text) ?? responseLanguage, { omissions })
        named = { ...named, content: text }
      }
    }
    restored = { ...call, arguments: store ? resolveModelReferences(named, store, scope) : named }
    if (chatLinksRewritten) rememberAuthoredChatLinkArguments(restored, call.arguments)
    rememberEarlyChatSourceOmissions(restored.arguments, omissions, sourceOmissionNames)
  }
  catch (error) {
    if (!(error instanceof ModelReferenceUnavailableError)) throw error
    // The tool itself is offered; only a cited broker reference was not issued in this run.
    // Say so, so a background run corrects that reference instead of hunting for a capability.
    const message = call.name === 'chat_message_create'
      ? `${error.message} The reply was not stored and chat_message_create is offered in this run; remove or replace only the unavailable reference, then send the same answer again.`
      : error.message
    restored = { ...call, validationError: { code: 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED', message } }
  }
  if (call.rawArgumentsText !== undefined) Object.defineProperty(restored, 'rawArgumentsText', {
    value: call.rawArgumentsText, enumerable: false })
  return restored
}

/** Prepare once, persist the draft step, then execute the bound operation. Runtime attribution
 * arrives after write-ahead. Quality correction keeps the server routing and original journal
 * identity; existing source adapters and the canonical backend still own authority and delivery. */
export async function dispatchCanonicalAgentOperation(
  context: CanonicalAgentOperationContext,
  toolName: string,
  normalizedPayload: Record<string, unknown>,
  preflightTaskUpdatedAt: Date | null,
  initialSourceOmissions?: ChatSourceOmission[],
): Promise<PreparedCanonicalAgentOperation> {
  const { db, tenantId, agentId, userId, chatTurnId, sourceType, sourceAdapter, state } = context
  if (toolName === 'request_user_approval' && (sourceType !== 'chat' || !userId || !chatTurnId)) {
    return {
      payload: normalizedPayload,
      execute: async () => JSON.stringify({
        status: 'rejected', outcome: 'rejected', error_code: 'PERMISSION_DENIED', executed: false,
        message: 'Creating an approval requires a verified owner Chat turn.',
      }),
    }
  }
  // Capture this before the first await so an expired preparation keeps its admission fence.
  const answerCoreReview = toolName === 'chat_message_create' ? context.answerCoreReview : undefined
  answerCoreReview?.assertActive()
  const customRecordChange = toolName === 'execute' && normalizedPayload.operation === 'data.change' &&
    jsonObject(normalizedPayload.arguments)?.entity === 'custom_entity_record'
  let unavailableCountRefusal: string | null = null
  let chatClaimRepairs: ChatSourceClaimRepair[] = []
  let chatClaimReviewChanged = false
  let chatClaimRepairRetainedUnsafe = false
  let chatClaimRepairFailed = false
  const qualityFailures: ClaimQualityFailure[] = []
  const qualityFailed = (code: ClaimQualityFailure['code'], error: unknown): void => {
    qualityFailures.push(recordClaimQualityFailure({ tenantId, runId: state.run.id }, code, error))
  }
  let executionPayload = await injectHiddenOccTimestamps({
    db,
    tenantId,
    context: state.context,
    toolName,
    payload: normalizeCanonicalWriteToolInput(toolName, normalizedPayload),
    preflightTaskUpdatedAt,
  })

  if (toolName === 'workspace_read' && executionPayload.domain === 'knowledge') {
    const cursor = resolveKnowledgePageCursor(state.referenceStore, {
      tenantId, actorId: userId, runId: state.run.id,
    }, executionPayload.knowledge_cursor)
    if (cursor.kind === 'resolved') executionPayload = { ...executionPayload, knowledge_cursor: cursor.token }
    // Unavailable aliases stay in the audited input and are explicitly refused by the executor.
  }

  const earlyOmissions = readEarlyChatSourceOmissions(normalizedPayload)
  let replySourceOmissions = [...(initialSourceOmissions ?? []), ...(earlyOmissions?.omissions ?? [])]
  let sourceOmissionNames = earlyOmissions?.names ?? null
  const attachReplySources = async (payload: Record<string, unknown>) => {
    const profileLanguage = jsonObject(state.context.user_language)?.primary_language
    const language = typeof payload.response_language === 'string' ? payload.response_language
      : typeof payload.content === 'string' ? detectCurrentMessageLanguage(payload.content) : null
    const requestLanguage = language ?? (typeof profileLanguage === 'string' ? profileLanguage : undefined)
    const threadId = jsonObject(state.context.thread)?.id
    const citationScope = userId && chatTurnId && typeof threadId === 'string'
      ? { tenantId, userId, sessionId: state.session.id, threadId, runId: state.run.id, turnId: chatTurnId } : undefined
    if (Array.isArray(payload.sources)) {
      const resolved = resolveCanonicalChatReplySources({
        tenantId, agentId, userId, toolName: 'chat_message_create', payload,
        referenceStore: state.referenceStore, runtime: { sessionId: state.session.id, runId: state.run.id, chatTurnId },
      }, payload.sources, true)
      payload = { ...payload, sources: resolved.sources }
    }
    const prior = citationScope && state.run.started_at
      ? await loadPriorChatCitations(db, payload, state.referenceStore, citationScope, state.run.started_at).catch(() => {
        console.warn('[Chat sources] Could not verify earlier citation evidence', { run_id: state.run.id })
        return undefined
      })
      : undefined
    let verifiedPrivateTestThread = false
    if (userId && typeof threadId === 'string' && Array.isArray(payload.sources) && payload.sources.some(value => {
      const source = typeof value === 'object' ? jsonObject(value) : null
      if (!source) return false
      const { ref, reference } = source
      if (typeof ref !== 'string' || !ref || (typeof reference === 'string' && reference && reference !== ref)) return false
      return [...state.referenceStore.currentTurnWorkspaceSources, ...(prior?.sources ?? [])].some(candidate =>
        candidate.entity_type === 'task' && isTestMarker(candidate.title) && candidate.evidence_ids?.includes(ref))
    })) {
      const thread = await db.selectFrom('chat_threads').select('title')
        .where('id', '=', threadId)
        .where('tenant_id', '=', tenantId)
        .where('owner_user_id', '=', userId)
        .where('visibility', '=', 'private')
        .executeTakeFirst()
      verifiedPrivateTestThread = isTestThreadTitle(thread?.title ?? null)
    }
    const { source_omissions: _untrusted, source_omission_names: _untrustedNames, ...reply } = payload
    const attached = attachAutoSourcesToChatPayload({
      ...reply,
      ...(replySourceOmissions.length ? { source_omissions: replySourceOmissions, source_omission_names: sourceOmissionNames } : {}),
    }, state.referenceStore, requestLanguage, verifiedPrivateTestThread, citationScope, prior)
    sourceOmissionNames = attached.source_omission_names ?? null
    replySourceOmissions = attached.source_omissions ?? []
    return attached
  }

  let chatReplyRequestText: string | undefined
  if (sourceType === 'chat' && toolName === 'chat_message_create') {
    const sourceId = 'chat_source_message_id' in state.context ? state.context.chat_source_message_id : null
    if (typeof sourceId === 'string' && Array.isArray(state.context.messages)) {
      const request = state.context.messages.find(message => message?.id === sourceId && message.role === 'user')
      if (typeof request?.content === 'string') chatReplyRequestText = request.content
    }
    executionPayload = enrichChatMessageCreatePayload({
      payload: executionPayload,
      hiddenFields: await sourceAdapter.injectHiddenFields(state.context),
      pendingUserMessageIds: readPendingUserMessageIds(state.context),
      agentSessionId: state.session.id,
      agentSessionRunId: state.run.id,
      chatTurnId,
      reasoningText: state.reasoningText,
    })
    executionPayload = await attachReplySources(executionPayload)
  }

  if (toolName === 'evidence_report_create') {
    executionPayload = enrichWorkspaceEvidenceReportPayload({
      payload: executionPayload,
      hiddenFields: await sourceAdapter.injectHiddenFields(state.context),
      agentSessionId: state.session.id,
      agentSessionRunId: state.run.id,
    })
  }

  // Label before write-ahead to pin routing and the original journal identity. Any later
  // quality correction writes through that same identity, never a second message operation.
  executionPayload = await labelPrincipalMailDerivedPayload({
    db,
    tenantId,
    toolName,
    payload: executionPayload,
    store: state.referenceStore,
  })

  let draftIdentity: CanonicalAgentExecutorRuntime['chatReplyDraftIdentity']
  let replySourceStatusNotice = ''
  const missingCoverageCounts = (content: string) => {
    const readState = currentOpenChatReadState(state.run.tool_scope_snapshot_json?.[OPEN_CHAT_READ_STATE], {
      turn_id: chatTurnId ?? '',
      source_message_id: typeof state.context.chat_source_message_id === 'string' ? state.context.chat_source_message_id : '',
    })
    const numbers = new Set(content.match(/[0-9]+/g) ?? [])
    const missing: ChatReadCoverageCount[] = []
    let applicable = false
    for (const count of readState.count_reads ?? []) {
      applicable = true
      if (!numbers.has(String(count.total))) missing.push(count)
    }
    for (const read of readState.coverage_reads ?? []) {
      const meta = read.read_adapter_meta
      if (!meta || meta.has_more !== true) continue
      const total = meta.current_count ?? meta.total
      const shown = meta.shown
      if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0 ||
          typeof shown !== 'number' || !Number.isSafeInteger(shown) || shown < 0) continue
      applicable = true
      if (numbers.has(String(total))) continue
      const superseded = typeof meta.superseded_count === 'number' && Number.isSafeInteger(meta.superseded_count) && meta.superseded_count >= 0
        ? meta.superseded_count : null
      missing.push({ domain: read.source.domain, total, shown, superseded })
    }
    return applicable ? missing : null
  }
  const recordCoverageVerdict = async (verdict: 'passed' | 'appended', missing: ChatReadCoverageCount[]) => {
    if (!state.run.tool_scope_hash) throw new Error('COVERAGE_REVIEW_SCOPE_UNAVAILABLE')
    const previous = jsonObject(state.run.tool_scope_snapshot_json.coverage_count_review)
    const history = Array.isArray(previous?.history) ? previous.history : []
    const snapshot = { ...state.run.tool_scope_snapshot_json, coverage_count_review: {
      verdict, history: [...history, { verdict, counts: missing }],
    } }
    const leaseFence = await isAgentRuntimeDurabilityReady({ db }) && state.run.lease_owner && state.run.lease_generation != null
      ? { owner: state.run.lease_owner, generation: state.run.lease_generation } : null
    const written = await writeRunToolScopeSnapshot({ db, tenantId, sessionId: state.session.id, runId: state.run.id,
      toolScopeHash: state.run.tool_scope_hash, toolScopeSnapshot: snapshot, leaseFence })
    if (!written) throw new Error('COVERAGE_REVIEW_RUN_UNAVAILABLE')
    state.run.tool_scope_snapshot_json = snapshot
  }
  const responseLanguage = () => typeof executionPayload.response_language === 'string'
    ? executionPayload.response_language
    : typeof executionPayload.content === 'string' ? detectCurrentMessageLanguage(executionPayload.content) ?? undefined : undefined
  const replyPresenter = () => createCanonicalChatReplyPresenter({
    tenantId, agentId, userId, toolName: 'chat_message_create', payload: executionPayload,
    referenceStore: state.referenceStore, runtime: { sessionId: state.session.id, runId: state.run.id, chatTurnId },
  }, responseLanguage())
  const missingCoverageSuffix = async (content: string, presented: string): Promise<string> => {
    // The existing writer must still recognize and refuse non-answer envelopes.
    if (!presented.trim() || isLegacyDeliveredChatMarker(content) || isChatUtilityOutputContent(content)) return ''
    const missing = missingCoverageCounts(presented)
    if (!missing) return ''
    await recordCoverageVerdict(missing.length ? 'appended' : 'passed', missing)
    if (!missing.length) return ''

    const language = responseLanguage() ?? detectCurrentMessageLanguage(presented)
      ?? jsonObject(state.context.user_language)?.primary_language
    return `\n\n${chatReadCoverageSentence(missing, typeof language === 'string' ? language : undefined)}`
  }
  const checkFinalDraft = async (runtime: CanonicalAgentExecutorInput['runtime']) => {
    if (sourceType !== 'chat' || toolName !== 'chat_message_create') return
    const readState = currentOpenChatReadState(state.run.tool_scope_snapshot_json?.[OPEN_CHAT_READ_STATE], {
      turn_id: chatTurnId ?? '',
      source_message_id: typeof state.context.chat_source_message_id === 'string' ? state.context.chat_source_message_id : '',
    })
    const proactive = jsonObject(state.context.proactive_snapshot)
    const proactiveReply = proactive?.schema === 'sara.proactive.run.v1' && typeof proactive.source_turn_id === 'string'
    const reads = process.env.CHAT_CLAIM_JUDGE !== '0'
      ? chatSourceCoverageReadsForFinalization(readState).filter(read => !proactiveReply || read.source.domain !== 'document') : []
    if (!reads.length && !proactiveReply) {
      console.info('[Chat source claim step]', { tenant_id: tenantId, run_id: state.run.id,
        status: 'skipped', reason: process.env.CHAT_CLAIM_JUDGE === '0' ? 'disabled' : 'no_restricted_source' })
      return
    }
    if (typeof executionPayload.thread_id !== 'string' || typeof executionPayload.content !== 'string') return
    const proactiveDeltas = proactive?.schema === 'sara.proactive.run.v1' && typeof proactive.source_turn_id === 'string'
      ? await readProactiveReplyDeltas(db, { tenantId, userId,
        threadId: executionPayload.thread_id, turnId: proactive.source_turn_id }) : null
    let sourceStatusNotice = proactiveReply ? proactiveUnavailableSourceNotice([
      ...[...new Set(reads.map(read => read.source.domain === 'email' ? 'mail' : 'calendar'))]
        .map(source => ({ source, status: 'unavailable' })),
      ...(Array.isArray(proactiveDeltas) ? proactiveDeltas : []),
    ]) : ''
    draftIdentity ??= { payload: structuredClone(executionPayload) }
    if (runtime?.stepId || runtime?.toolCallId) await recordChatReplyCheckpoint(context, runtime, 'chat_final_draft', {
      schema: 'sara.chat-final-draft.v1', quality: 'pending', payload: executionPayload, source_status_notice: sourceStatusNotice,
    })
    // Only the current server snapshot can require a quality check; text never mints coverage.
      if (reads.length) {
        const draftContent = executionPayload.content
        try {
          const repaired = await repairChatSourceClaims(db, {
          tenantId, userId, agentId, threadId: executionPayload.thread_id,
          turnId: chatTurnId!, sessionId: state.session.id, runId: state.run.id,
          content: executionPayload.content, proactive: proactiveReply,
          ...(typeof executionPayload.details === 'string' ? { details: executionPayload.details } : {}),
          sources: [...new Set(reads.map(read => read.source.domain === 'email' ? 'mail' : read.source.domain))],
          coverage: proactiveReply ? reads : readState?.coverage_reads ?? reads,
          ...(typeof jsonObject(state.context.user_language)?.primary_language === 'string'
            ? { userLanguage: String(jsonObject(state.context.user_language)!.primary_language) } : {}),
        })
          const { repairs, quality_failures, notice: claimNotice, ...reply } = repaired
          chatClaimRepairs = repairs ?? []
          qualityFailures.push(...(quality_failures ?? []))
          if (claimNotice && !sourceStatusNotice) sourceStatusNotice = claimNotice
          executionPayload = { ...executionPayload, ...reply,
            ...(replySourceOmissions.length ? { source_omission_names: sourceOmissionNames } : {}) }
          if (executionPayload.content !== draftContent || chatClaimRepairs.length ||
              (quality_failures?.length ?? 0) > 0) chatClaimReviewChanged = true
        } catch (error) {
          qualityFailed('CLAIM_REPAIR_FAILED', error)
          executionPayload = { ...executionPayload, content: proactiveReply ? draftContent : appendChatClaimFailureNotice(draftContent) }
          chatClaimReviewChanged = true
          if (!proactiveReply) chatClaimRepairFailed = true
        }
      }
    for (const repair of chatClaimRepairs) {
      if (typeof repair.sentence !== 'string' || !repair.sentence) continue
      if ((typeof executionPayload.content === 'string' && executionPayload.content.includes(repair.sentence)) ||
          (typeof executionPayload.details === 'string' && executionPayload.details.includes(repair.sentence))) {
        chatClaimRepairRetainedUnsafe = true
      }
    }
    if (proactive?.schema === 'sara.proactive.run.v1' && typeof proactive.source_turn_id === 'string' &&
        typeof executionPayload.thread_id === 'string' && typeof executionPayload.content === 'string') {
      const deltas = proactiveDeltas ?? []
      let unsupported: string[] = []
      let onlyUnsureClaims = false
      try {
        const judged = await judgeProactiveSourceClaims(db, {
        tenantId, userId, agentId, threadId: executionPayload.thread_id,
        turnId: chatTurnId ?? proactive.source_turn_id, sessionId: state.session.id, runId: state.run.id,
        content: executionPayload.content,
        details: typeof executionPayload.details === 'string' ? executionPayload.details : '', deltas,
      })
        unsupported = judged.unsupportedSources
        const flagged = judged.judgments.filter(judgment => judgment.decision !== 'no')
        onlyUnsureClaims = flagged.length > 0 && flagged.every(judgment => judgment.decision === 'unsure')
        qualityFailures.push(...(judged.quality_failures ?? []))
      } catch (error) { qualityFailed('CLAIM_JUDGMENT_FAILED', error) }
      if (unsupported.length && !onlyUnsureClaims && !context.chatReplySchemaCorrectionUsed) unavailableCountRefusal = formatStructuredError({
        error_code: 'SCHEMA_VALIDATION_FAILED',
        message: 'The reply has NOT been sent. The pinned wake sources listed below are unavailable and their counts are unknown. ' +
        'Remove unsupported zero/empty/no-new-entry claims for those sources from content and details. ' +
        'Keep the other verified results and report that these sources could not be checked; the runtime attaches their source status. ' +
        'Do not infer an empty inbox or other empty population from an unavailable change feed.',
        detected: { field: 'content/details', core_error_code: 'PROACTIVE_UNAVAILABLE_SOURCE_ZERO_CLAIM',
          unavailable_sources: unsupported, source_status: 'unavailable', counts_known: false },
        corrective_action: 'Issue one corrected chat_message_create call in this same run. Remove inbox/arrival zero or empty-population claims for the unavailable sources from content and details; retain verified results and say those sources could not be checked. The rejected reply was not sent. Do not repeat earlier reads or business writes.',
        runtime_retryable: false, planner_retryable: true,
      })
      if (deltas.length && !sourceStatusNotice) sourceStatusNotice = proactiveUnavailableSourceNotice(deltas)
    }
    replySourceStatusNotice = sourceStatusNotice
    return {
      quality: unavailableCountRefusal ? 'rejected' : qualityFailures.length ? 'failed' : 'checked',
      quality_failures: qualityFailures, source_status_notice: sourceStatusNotice,
    }
  }

  const projectResult = (result: string, refusalCode?: string) => {
    let projected = projectCanonicalWriteResult(toolName, executionPayload, result, refusalCode)
    if (customRecordChange || DATA_CHANGE_NATIVE_TOOL_NAMES.includes(toolName)) {
      const rawReceipt = jsonObject(projected)
      const receipt = rawReceipt ? addConfirmedWriteDisplay(rawReceipt) : null
      if (receipt?.display_labels && ['executed', 'executed_no_effect'].includes(String(receipt.outcome)) && !receipt.error_code && chatTurnId && userId) {
        let display = state.referenceStore.currentTurnWriteDisplays
        if (!display || display.turnId !== chatTurnId || display.runId !== state.run.id || display.tenantId !== tenantId || display.userId !== userId)
          display = state.referenceStore.currentTurnWriteDisplays = { tenantId, userId, turnId: chatTurnId, runId: state.run.id, receipts: {} }
        display.receipts[String(receipt.id)] = { outcome: receipt.outcome, display_labels: receipt.display_labels }
      }
      if (receipt) projected = JSON.stringify({...receipt, execution_provenance: {
        source: sourceType, recorded_at: new Date().toISOString(),
        executor: {type: 'ai_employee', id: agentId}, principal: {type: 'user', id: userId},
        tenant_id: tenantId, session_id: state.session.id, run_id: state.run.id, chat_turn_id: chatTurnId ?? null,
      }})
    }
    return applyExecutionToolErrorContract(toolName, projected)
  }
  if (answerCoreReview) {
    const presentDraft = async (stripReplyHeader = true) => {
      if (unavailableCountRefusal) throw new Error('ANSWER_CORE_FINAL_DRAFT_REFUSED')
      if (typeof executionPayload.content !== 'string') throw new Error('ANSWER_CORE_REVIEW_NO_TEXT')
      const input: CanonicalAgentExecutorInput = {
        tenantId, agentId, userId, toolName: 'chat_message_create', payload: executionPayload,
        referenceStore: state.referenceStore, runtime: { sessionId: state.session.id, runId: state.run.id, chatTurnId },
      }
      const presentation = replyPresenter()
      const present = (text: string) => presentation.present(text.trim(), false).text.trim()
      const presentedContent = presentation.present(executionPayload.content.trim(), stripReplyHeader)
      const presented = presentedContent.text.trim()
      if (!presented) throw new Error('ANSWER_CORE_REVIEW_NO_TEXT')
      const { sources, source_omissions } = resolveCanonicalChatReplySources(input, Array.isArray(executionPayload.sources) ? executionPayload.sources : [])
      const coverageSuffix = await missingCoverageSuffix(executionPayload.content, presented)
      const presentedDetails = typeof executionPayload.details === 'string' ? presentation.present(executionPayload.details, false) : null
      const details = presentedDetails?.text ?? null
      const omissions = [...source_omissions, ...presentedContent.source_omissions, ...(presentedDetails?.source_omissions ?? [])]
      if (omissions.length) sourceOmissionNames = unlinkedChatSourceNames(responseLanguage() ?? detectCurrentMessageLanguage(presented), {
        omissions, previous: { names: sourceOmissionNames, omissions: replySourceOmissions },
      })
      const content = presented + coverageSuffix
      replySourceOmissions = [...replySourceOmissions, ...omissions]
      executionPayload = { ...executionPayload, content,
        ...(replySourceOmissions.length ? { source_omissions: replySourceOmissions, source_omission_names: sourceOmissionNames } : {}) }
      if (Array.isArray(executionPayload.sources)) executionPayload.sources = sources
      if (details?.trim()) executionPayload.details = details
      else delete executionPayload.details
      return { content, sources, details: details?.trim() ? details : undefined, present, coverageSuffix }
    }

    // The independent reviewer sees the writer's presentation before any recoverable draft exists.
    answerCoreReview.assertActive()
    await checkFinalDraft(undefined)
    answerCoreReview.assertActive()
    const draft = await presentDraft()
    const repaired = await answerCoreReview(draft.content, true, draft.sources, draft.details, draft.present, draft.coverageSuffix)
    if (repaired !== null) {
      executionPayload = await attachReplySources({ ...executionPayload, content: repaired.content, sources: repaired.sources })
      await checkFinalDraft(undefined)
      answerCoreReview.assertActive()
      const repairedDraft = await presentDraft(repaired.content !== draft.content)
      await answerCoreReview(repairedDraft.content, false, repairedDraft.sources, repairedDraft.details, repairedDraft.present, repairedDraft.coverageSuffix)
    }
    draftIdentity = { payload: structuredClone(executionPayload), answerCoreReviewed: true }
    // Once a reviewed draft can enter write-ahead, the canonical writer owns completion.
    answerCoreReview.admitDelivery()
  }

  return {
    payload: executionPayload,
    answerCoreReviewed: draftIdentity?.answerCoreReviewed,
    projectResult,
    execute: async ({ runtime, progress }) => {
      const checkedDraft = answerCoreReview ? undefined : await checkFinalDraft(runtime)
      let coverageAppended = false
      if (!answerCoreReview && !unavailableCountRefusal && sourceType === 'chat' &&
          toolName === 'chat_message_create' && typeof executionPayload.content === 'string') {
        const original = executionPayload.content
        const suffix = await missingCoverageSuffix(original, replyPresenter().text(original))
        if (suffix) {
          draftIdentity ??= { payload: executionPayload }
          executionPayload = { ...executionPayload, content: original + suffix }
          coverageAppended = true
        }
      }
      if ((checkedDraft || coverageAppended) && (runtime?.stepId || runtime?.toolCallId)) {
        await recordChatReplyCheckpoint(context, runtime, 'chat_final_draft', {
          schema: 'sara.chat-final-draft.v1', quality: 'checked', source_status_notice: '',
          ...checkedDraft, payload: executionPayload,
        })
      }
      if (unavailableCountRefusal) return projectResult(unavailableCountRefusal)
      if (chatClaimRepairs.length) await recordChatReplyCheckpoint(context, runtime,
        'chat_source_claim_repairs', repairLogValue(chatClaimRepairs))
      // Planner reports, proposals, routine actions and Info decisions own their effect replay.
      const specialistOwnsEffectReplay = toolName === 'planner_report' || toolName === 'routine_set_state'
        || toolName === 'connected_change_propose' || toolName === 'routine_mark_delete'
        || (toolName === 'user_info_send' && executionPayload.needs_decision === true)
      const priorWrite = customRecordChange || isCanonicalBusinessWrite(toolName)
        ? await priorCanonicalWriteResult(context, toolName, executionPayload, specialistOwnsEffectReplay, runtime?.stepId)
        : null
      if (priorWrite?.reusedDenial) return priorWrite.result

      // Use the receipt pinned before this model call. A context refresh between
      // tools in the same batch is not evidence the model saw revised instructions.
      const handover = sourceType === 'task'
        ? state.run.tool_scope_snapshot_json?.delegation_handover as DelegationReceipt | undefined
        : undefined
      if (!priorWrite && sourceType === 'task' && isCanonicalBusinessWrite(toolName) &&
          (handover || state.context.task?.parent_task_id || state.context.delegationWorkGateContext?.status === 'unavailable')) {
        const permission = await checkDelegatedAction(db, tenantId, agentId, state.context.taskId, toolName, handover)
        if (permission !== 'current' && permission !== 'not_delegated') {
          return projectResult(formatStructuredError({
            error_code: permission === 'changed' ? 'STALE_SOURCE' : 'POLICY_DENIED',
            message: permission === 'changed'
              ? 'The delegated instructions changed. Read the refreshed task and its corrections before acting.'
              : 'Current delegation authority does not permit this action.',
            detected: { delegation_handover: handover, permission, tool: toolName },
            runtime_retryable: false, planner_retryable: permission === 'changed',
          }))
        }
      }

      if (sourceType === 'chat' && toolName === 'chat_message_create' &&
          typeof executionPayload.content === 'string') {
        const streamReady = context.onChatReplyFinalContent
          ? await context.onChatReplyFinalContent(executionPayload.content,
            { forceReplace: chatClaimReviewChanged || chatClaimRepairRetainedUnsafe || chatClaimRepairFailed })
          : true
        if (!streamReady) {
          return projectResult(formatStructuredError({
            error_code: 'CHAT_REPLY_STREAM_REPLACE_FAILED',
            message: 'The streamed answer could not be safely reconciled with the final reply. No answer was stored; please retry the request.',
            detected: { reason: 'visible_draft_withdrawal_unavailable' },
            runtime_retryable: false,
            planner_retryable: false,
          }))
        }
        if (chatClaimRepairRetainedUnsafe) {
          return projectResult(formatStructuredError({
            error_code: 'CHAT_REPLY_CLAIM_REPAIR_UNSAFE_RETAINED',
            message: 'The reply claim check could not remove an unsupported statement. No answer was stored; please retry the request.',
            detected: { reason: 'claim_repair_retained_unsupported_sentence' },
            runtime_retryable: false,
            planner_retryable: false,
          }))
        }
        if (chatClaimRepairFailed) {
          return projectResult(formatStructuredError({
            error_code: 'CHAT_REPLY_CLAIM_REPAIR_FAILED',
            message: 'The reply claim check could not complete. No answer was stored; please retry the request.',
            detected: { reason: 'claim_repair_exception' },
            runtime_retryable: false,
            planner_retryable: false,
          }))
        }
      }
      const result = (await repeatedSearchRefusal(context, toolName, executionPayload))
        ?? priorWrite?.result
        ?? (customRecordChange
          ? sourceType === 'chat'
            ? await measureToolExecution(() => executeCustomRecordChange(db, { tenantId, agentId, userId,
              toolName: 'board_create', payload: executionPayload, runtime, referenceStore: state.referenceStore }))
            : JSON.stringify({ status: 'rejected', outcome: 'rejected', error_code: 'POLICY_DENIED', message: 'Custom record data.change is offered only in Chat.' })
          : await dispatchCanonicalNativeTool(sourceAdapter, {
          tenantId,
          agentId,
          userId,
          toolName: toolName as CanonicalAgentExecutorInput['toolName'],
          payload: executionPayload,
          referenceStore: state.referenceStore,
          runtime: runtime ? { ...runtime, chatReplyRequestText, ...(handover ? { delegationHandover: handover } : {}), ...(draftIdentity ? { chatReplyDraftIdentity: draftIdentity } : {}),
            ...(replySourceStatusNotice ? { chatReplySourceStatusNotice: replySourceStatusNotice } : {}), recordArgumentRepairs: async repairs => {
            await recordAppliedDispatchRepair(context, runtime, repairs)
            await runtime.recordArgumentRepairs?.(repairs)
          } } : runtime,
          progress,
        } satisfies CanonicalAgentExecutorInput))
      if (answerCoreReview && parseCanonicalAgentToolError(result)?.detected?.core_error_code === ANSWER_CORE_DELIVERY_CHANGED) {
        await recordChatReplyCheckpoint(context, runtime, 'chat_final_draft', {
          // The changed writer projection was refused. The exact independently reviewed
          // input already owned by this step is the only draft eligible for recovery.
          schema: 'sara.chat-final-draft.v1', quality: 'checked', payload: draftIdentity?.payload ?? executionPayload,
          source_status_notice: '', answer_core_reviewed: true,
        })
      }
      // The executor owns handler error envelopes. projectResult above also serves
      // loop admission refusals, which never enter that executor boundary.
      return projectResult(result)
    },
  }
}
