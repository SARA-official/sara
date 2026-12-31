import { getDatabase } from '../../../config/database'
import { ToolBrokerSessionService } from '../../../toolbroker/ToolBrokerSessionService'
import type { AgentLoopRunResult } from '../../types'
import { CanonicalAgentRuntimeDeadlineError } from './loopLifecycle'
import { beginStepRecord } from './stepRecovery'
import { isToolResultError, type ParsedToolError } from './loopToolSupport'
import { truncateLine } from './loopPromptCompaction'

class PostDispatchToolExecutionError extends Error {
  runtimeTimings: Record<string, number> = {}
  readonly causeValue: unknown

  constructor(
    readonly stepId: string,
    readonly stepIdentity: Parameters<typeof beginStepRecord>[0],
    readonly toolCall: {
      id: string
      name: string
      payload: Record<string, unknown>
      validationError?: { code: string; message: string }
    },
    readonly normalizedPayload: Record<string, unknown>,
    readonly executionPayload: Record<string, unknown>,
    readonly latencyMs: number,
    readonly knownNoEffectRead: boolean,
    cause: unknown
  ) {
    super(cause instanceof Error ? cause.message : String(cause))
    this.name = 'PostDispatchToolExecutionError'
    this.causeValue = cause
  }
}

/** Continuation decisions are private control data, never assistant prose. */
function parseKnowledgeContinuationDecision(content: string | null | undefined):
  { outcome: 'no_useful_addition' } | { outcome: 'supplement'; content: string } | null {
  if (!content?.trim()) return { outcome: 'no_useful_addition' }
  try {
    const value: unknown = JSON.parse(content)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    const result = value as Record<string, unknown>
    if (result.outcome === 'no_useful_addition' && Object.keys(result).length === 1) {
      return { outcome: 'no_useful_addition' }
    }
    if (result.outcome === 'supplement' && Object.keys(result).length === 2 &&
        typeof result.content === 'string' && result.content.trim()) {
      return { outcome: 'supplement', content: result.content }
    }
  } catch { /* Malformed output is not permission to publish it. */ }
  return null
}

const REPEATED_NON_RETRYABLE_TOOL_FAILURE_REASON = 'repeated_non_retryable_tool_failure'
const REPEATED_NON_RETRYABLE_TOOL_FAILURE_ERROR_CODE = 'REPEATED_NON_RETRYABLE_TOOL_FAILURE'

const PRINCIPAL_MAIL_OUTPUT_BLOCKED_REASON = 'principal_mail_output_blocked'
const PRINCIPAL_MAIL_OUTPUT_BLOCKED_ERROR_CODE = 'PRINCIPAL_MAIL_OUTPUT_BLOCKED'
const TASK_FAILURE_REPORTING_TOOL = 'task_comment_create'

function safeRuntimeFailureCode(error: unknown): string | null {
  if (error instanceof CanonicalAgentRuntimeDeadlineError) {
    return (error as Error & { code?: unknown }).code === 'CHAT_PREPARATION_TIMEOUT'
      ? 'CHAT_PREPARATION_TIMEOUT' : 'CHAT_RUNTIME_DEADLINE_EXCEEDED'
  }
  if (!error || typeof error !== 'object') return null
  const code = 'code' in error ? error.code : null
  return typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(code) ? code : null
}

function safeRuntimeFailureName(error: unknown): string {
  const name = error instanceof Error ? error.name : null
  return name && /^[A-Za-z][A-Za-z0-9_.-]{0,79}$/.test(name) ? name : 'UnknownError'
}

type Db = ReturnType<typeof getDatabase>

class CommittedSessionWakeCauseAcknowledgementError extends Error {
  readonly originalErrorName: string | null
  readonly originalErrorCode: string | null

  constructor(
    readonly terminalStatus: AgentLoopRunResult['status'],
    readonly acknowledgementOutcome: 'not_terminal' | 'fenced' | 'write_failed',
    originalError?: unknown
  ) {
    super(
      `Durable ${terminalStatus} run could not acknowledge its staged session wake causes: ${acknowledgementOutcome}.`
    )
    this.name = 'CommittedSessionWakeCauseAcknowledgementError'
    this.originalErrorName =
      originalError === undefined ? null : safeRuntimeFailureName(originalError)
    this.originalErrorCode =
      originalError === undefined ? null : safeRuntimeFailureCode(originalError)
  }
}

// Per-wakeup circuit breaker to stop infinite billing hallucinations.
// This limits a single wake cycle, not the overall task lifecycle.
const MAX_ITERATIONS = 30

type ToolBrokerSessionTurnFinalizer = () => Promise<void>

export function isCanonicalToolBrokerPreExecutionFailure(
  toolName: string,
  toolResult: string
): boolean {
  return (
    (toolName === 'connected_system_read' ||
      toolName === 'connected_result_read' ||
      toolName === 'workspace_read') &&
    isToolResultError(toolResult)
  )
}

export function createToolBrokerSessionTurnFinalizer(params: {
  db: Db
  tenantId: string
  sessionId: string
  agentSessionRunId: string
  baselineBrokerRunId: string | null
  shouldFinalize: () => boolean
}): ToolBrokerSessionTurnFinalizer {
  let finalized = false

  return async () => {
    if (finalized) return
    finalized = true
    if (!params.shouldFinalize()) return

    try {
      const session = await (params.db as any)
        .selectFrom('tool_broker_session')
        .select(['last_broker_run_id'])
        .where('tenant_id', '=', params.tenantId)
        .where('id', '=', params.sessionId)
        .executeTakeFirst()
      if (!session) {
        console.warn('[Canonical agent runtime] Failed to finalize Tool Broker session', {
          session_id: params.sessionId,
          reason: 'pre_execution_failure',
          error: 'session_missing_during_turn_finalization',
        })
        return
      }
      if (session.last_broker_run_id !== params.baselineBrokerRunId) return

      // Session bookkeeping can project the link after the Broker has committed the read.
      const linkedRun = await params.db.selectFrom('tool_broker_run')
        .select('id')
        .where('tenant_id', '=', params.tenantId)
        .where('tool_broker_session_id', '=', params.sessionId)
        .where('agent_session_run_id', '=', params.agentSessionRunId)
        .where('status', 'in', ['completed', 'partial'])
        .limit(1)
        .executeTakeFirst()
      if (linkedRun) return

      const closeResult = await new ToolBrokerSessionService(params.db as any).close({
        tenantId: params.tenantId,
        sessionId: params.sessionId,
        status: 'failed',
        safePayload: { reason: 'pre_execution_failure' },
      })
      if (closeResult == null) {
        console.warn('[Canonical agent runtime] Failed to finalize Tool Broker session', {
          session_id: params.sessionId,
          reason: 'pre_execution_failure',
          error: 'session_close_returned_null',
        })
      }
    } catch (error: unknown) {
      console.warn('[Canonical agent runtime] Failed to finalize Tool Broker session', {
        session_id: params.sessionId,
        reason: 'pre_execution_failure',
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }
}

const isKnownPreDispatchChatReplySchemaFailure = (sourceType: string, chatMessagesCreated: number, input: {
  toolName: string
  toolResultIsError: boolean
  parsedToolError: ParsedToolError | null
  stepId: string | null
  refusalKind: string | null
  actionLogId: string | null
}): boolean =>
  sourceType === 'chat' &&
  chatMessagesCreated === 0 &&
  input.toolName === 'chat_message_create' &&
  input.toolResultIsError &&
  input.actionLogId === null &&
  ((input.stepId !== null && input.refusalKind === null) ||
    (input.stepId === null && input.refusalKind === 'invalid_provider_arguments' &&
      (input.parsedToolError?.detected?.provider_argument_error_code === 'TOOL_ARGUMENTS_INVALID_JSON' ||
        input.parsedToolError?.detected?.provider_argument_error_code === 'PROVIDER_OUTPUT_TRUNCATED' ||
        input.parsedToolError?.detected?.provider_argument_error_code === 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED'))) &&
  input.parsedToolError?.error_code === 'SCHEMA_VALIDATION_FAILED' &&
  (input.parsedToolError.source_error_shape === 'legacy_structured' ||
    (input.parsedToolError.source_error_shape === 'canonical_agent_tool_error.v1' &&
      input.parsedToolError.detected?.core_error_code === 'PROACTIVE_UNAVAILABLE_SOURCE_ZERO_CLAIM')) &&
  input.parsedToolError.runtime_retryable === false &&
  input.parsedToolError.planner_retryable === true

/**
 * A rejected `chat_message_create` that stored nothing can be corrected inside the same run:
 * the model still owns the next call and the rejection is already in its transcript. Background
 * work (proactive) always keeps that correction open, bounded only by the step budget; the
 * interactive Chat keeps its existing single-correction allowance in the loop.
 */
const isCorrectableChatReplyRejection = (
  chatMessagesCreated: number,
  input: { actionLogId: string | null; parsedToolError: ParsedToolError | null }
): boolean =>
  chatMessagesCreated === 0 &&
  input.actionLogId === null &&
  input.parsedToolError?.error_code === 'SCHEMA_VALIDATION_FAILED' &&
  input.parsedToolError.runtime_retryable === false &&
  input.parsedToolError.planner_retryable === true

/**
 * The durable reason a rejected reply is reported with. A schema or capability rejection is not a
 * persistence failure: the writer never accepted a payload, so every reader gets the real cause
 * instead of `chat_reply_persistence_failed`.
 */
type ChatReplyRejectionReason =
  | 'schema_validation_failed'
  | 'capability_not_loaded'
  | 'chat_reply_persistence_failed'

function chatReplyRejectionReason(error: ParsedToolError | null): ChatReplyRejectionReason {
  if (error?.error_code !== 'SCHEMA_VALIDATION_FAILED') return 'chat_reply_persistence_failed'
  const provider = error.detected?.provider_argument_error_code
  const sourceReason = error.detected?.source_error_code
  return provider === 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED' ||
    (typeof sourceReason === 'string' && sourceReason.includes('CAPABILITY_NOT_LOADED_OR_AUTHORIZED'))
    ? 'capability_not_loaded'
    : 'schema_validation_failed'
}

/** The durable run notice matches the reason: nothing was stored, so this is not a lost reply. */
function chatReplyRejectionMessage(reason: ChatReplyRejectionReason): string {
  return reason === 'chat_reply_persistence_failed'
    ? 'SARA could not persist this reply. The chat has been released; please retry the request.'
    : 'SARA could not store this reply: the runtime rejected the write before any message existed. The chat has been released; please retry the request.'
}

/** Recovery sentence for the next model turn; the upgraded envelope may have replaced the
 * honest cause with the code's generic default, so the recorded source reason wins. */
function buildChatReplyRejectionDiagnostic(error: ParsedToolError): string {
  const sourceReason =
    typeof error.detected?.source_error_code === 'string' ? error.detected.source_error_code.trim() : ''
  const reason = truncateLine(sourceReason || error.message, 240)
  return `The previous chat_message_create call was rejected and nothing was stored (${error.error_code}). ${reason} Correct the named call and issue exactly one corrected chat_message_create in this same run; do not repeat reads or business writes.`
}

export {
  chatReplyRejectionReason,
  chatReplyRejectionMessage,
  buildChatReplyRejectionDiagnostic,
  isCorrectableChatReplyRejection,
  isKnownPreDispatchChatReplySchemaFailure,
  PostDispatchToolExecutionError,
  parseKnowledgeContinuationDecision,
  REPEATED_NON_RETRYABLE_TOOL_FAILURE_REASON,
  REPEATED_NON_RETRYABLE_TOOL_FAILURE_ERROR_CODE,
  PRINCIPAL_MAIL_OUTPUT_BLOCKED_REASON,
  PRINCIPAL_MAIL_OUTPUT_BLOCKED_ERROR_CODE,
  TASK_FAILURE_REPORTING_TOOL,
  safeRuntimeFailureCode,
  safeRuntimeFailureName,
  CommittedSessionWakeCauseAcknowledgementError,
  MAX_ITERATIONS,
}
export type { Db, ToolBrokerSessionTurnFinalizer }
