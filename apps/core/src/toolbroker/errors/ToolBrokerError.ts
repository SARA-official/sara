import { CONNECTOR_READ_ACCESS_DISABLED_REASON } from '../../connectors/contracts'
import {
  redactSensitiveErrorMessage,
  redactSensitiveForLog,
  redactSensitiveText,
} from '../../services/logging/SensitiveLogRedaction'
import { driverErrorSqlstate, translateDriverError } from './DriverErrorTranslation'
import { retryAfterDelayMs } from '../BrokerConnectorRetry'

export type ToolBrokerErrorCode =
  | 'INVALID_ARGUMENT'
  | 'INVALID_EXECUTION_CONTEXT'
  | 'TOOL_DISABLED'
  | 'CAPABILITY_SNAPSHOT_UNAVAILABLE'
  | 'ADAPTER_MANIFEST_UNAVAILABLE'
  | 'ADAPTER_VERSION_UNAVAILABLE'
  | 'CONNECTOR_UNAVAILABLE'
  | 'AMBIGUOUS_CONNECTOR'
  | 'RESOURCE_UNAVAILABLE'
  | 'ASSET_TEXT_UNAVAILABLE'
  | 'AUTHORIZATION_DENIED'
  | 'PROVIDER_AUTH_REJECTED'
  | 'PROVIDER_REQUEST_FAILED'
  | 'INTERNAL_REQUEST_BUILD_FAILED'
  | 'RUN_ALREADY_ACTIVE'
  | 'ROLLOUT_STATE_CONFLICT'
  | 'PRIOR_RUN_TERMINAL'
  | 'CANCELLED'
  | 'PROVIDER_RESPONSE_INVALID'
  | 'UNSUPPORTED_INTENT'
  | 'AMBIGUOUS_ENTITY'
  | 'NO_RESULTS'
  | 'PAGINATION_UNSUPPORTED'
  | 'FILTER_FIELD_UNSUPPORTED'
  | 'SORT_FIELD_UNSUPPORTED'
  | 'AUTH_EXPIRED'
  | 'PARTIAL_RESULT'

export type ToolBrokerModelErrorCode =
  | 'SCHEMA_VALIDATION_FAILED'
  | 'AMBIGUOUS_MATCH'
  | 'NOT_FOUND'
  | 'ASSET_TEXT_UNAVAILABLE'
  | 'PERMISSION_DENIED'
  | 'UPSTREAM_ERROR'
  | 'UPSTREAM_UNAVAILABLE'
  | 'EXECUTION_ERROR'

export type ToolBrokerRecoveryStrategy =
  | 'correct_the_named_field_and_retry'
  | 'correct_the_request_and_retry'
  | 'select_one_connection_and_retry'
  | 'refine_entity_selector_and_retry'
  | 'refresh_connection_credential'
  | 'retry_or_use_another_semantic_read'
  | 'start_a_new_semantic_read'
  | 'use_an_available_semantic_capability_or_inform_the_human'
  | 'wait_for_active_run'
  | 'use_partial_result_or_inform_the_human'
  | 'inform_the_human'
  | 'no_recovery'

export const TOOL_BROKER_ERROR_SCHEMA_V2 = 'sara.tool-broker-error.v2' as const

export interface ToolBrokerErrorEnvelopeV2 {
  schema: typeof TOOL_BROKER_ERROR_SCHEMA_V2
  name: 'ToolBrokerError'
  code: ToolBrokerErrorCode
  message: string
  error_class: string
  model_error_code: ToolBrokerModelErrorCode
  /** Compatibility alias. It always means runtime retryability. */
  retryable: boolean
  runtime_retryable: boolean
  planner_retryable: boolean
  provider: string | null
  entity: string | null
  field: string | null
  safe_details: Record<string, unknown> | null
  /**
   * Diagnostics only. The redacted driver or transport text behind `message`, written so an operator
   * reading `tool_broker_run.error_json` can still see what actually failed. It is deliberately
   * absent from the model-facing projection in `formatToolBrokerError`; adding it back there is the
   * exact regression this field exists to make visible.
   *
   * Optional on the wire: envelopes without a raw text omit the key entirely, so every row written
   * before this field existed is byte-identical to one written after it.
   */
  raw_message?: string | null
  recovery: {
    strategy: ToolBrokerRecoveryStrategy
    /**
     * Whether the Broker already spent its automatic retry budget on this failure.
     *
     * `false` on every envelope written before `BrokerConnectorRetry` existed, and on every failure
     * class that does not earn a retry. `true` means "I already tried again for you" — the model
     * should not spend a step re-issuing the identical request.
     */
    automatic: boolean
  }
}

export interface ToolBrokerErrorInput {
  code: ToolBrokerErrorCode
  message: string
  /** Compatibility alias for runtime_retryable. */
  retryable?: boolean
  provider?: string
  entity?: string
  field?: string
  safe_details?: Record<string, unknown>
  error_class?: string
  /** Diagnostics-only raw text; see `ToolBrokerErrorEnvelopeV2.raw_message`. */
  raw_message?: string | null
  /** Set when the Broker already retried this failure automatically and it stood. */
  automatic_recovery_attempted?: boolean
}

export interface NormalizeToolBrokerErrorContext {
  aborted?: boolean
  provider?: string | null
  entity?: string | null
  /** The Broker's automatic retry budget was spent on this failure before it was normalized. */
  automatic_recovery_attempted?: boolean
}

const TOOL_BROKER_ERROR_CODES: ReadonlySet<string> = new Set<ToolBrokerErrorCode>([
  'INVALID_ARGUMENT',
  'INVALID_EXECUTION_CONTEXT',
  'TOOL_DISABLED',
  'CAPABILITY_SNAPSHOT_UNAVAILABLE',
  'ADAPTER_MANIFEST_UNAVAILABLE',
  'ADAPTER_VERSION_UNAVAILABLE',
  'CONNECTOR_UNAVAILABLE',
  'AMBIGUOUS_CONNECTOR',
  'RESOURCE_UNAVAILABLE',
  'ASSET_TEXT_UNAVAILABLE',
  'AUTHORIZATION_DENIED',
  'PROVIDER_AUTH_REJECTED',
  'PROVIDER_REQUEST_FAILED',
  'INTERNAL_REQUEST_BUILD_FAILED',
  'RUN_ALREADY_ACTIVE',
  'ROLLOUT_STATE_CONFLICT',
  'PRIOR_RUN_TERMINAL',
  'CANCELLED',
  'PROVIDER_RESPONSE_INVALID',
  'UNSUPPORTED_INTENT',
  'AMBIGUOUS_ENTITY',
  'NO_RESULTS',
  'PAGINATION_UNSUPPORTED',
  'FILTER_FIELD_UNSUPPORTED',
  'SORT_FIELD_UNSUPPORTED',
  'AUTH_EXPIRED',
  'PARTIAL_RESULT',
])

const TOOL_BROKER_MODEL_ERROR_CODES: ReadonlySet<string> = new Set<ToolBrokerModelErrorCode>([
  'SCHEMA_VALIDATION_FAILED',
  'AMBIGUOUS_MATCH',
  'NOT_FOUND',
  'ASSET_TEXT_UNAVAILABLE',
  'PERMISSION_DENIED',
  'UPSTREAM_ERROR',
  'UPSTREAM_UNAVAILABLE',
  'EXECUTION_ERROR',
])

const TOOL_BROKER_RECOVERY_STRATEGIES: ReadonlySet<string> = new Set<ToolBrokerRecoveryStrategy>([
  'correct_the_named_field_and_retry',
  'correct_the_request_and_retry',
  'select_one_connection_and_retry',
  'refine_entity_selector_and_retry',
  'refresh_connection_credential',
  'retry_or_use_another_semantic_read',
  'start_a_new_semantic_read',
  'use_an_available_semantic_capability_or_inform_the_human',
  'wait_for_active_run',
  'use_partial_result_or_inform_the_human',
  'inform_the_human',
  'no_recovery',
])

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function safeString(value: string | null | undefined, maxLength = 2_000): string | null {
  if (typeof value !== 'string') return null
  const sanitized = redactSensitiveText(value).trim()
  return sanitized ? sanitized.slice(0, maxLength) : null
}

function safeDetails(value: unknown): Record<string, unknown> | null {
  const sanitized = redactSensitiveForLog(value)
  return isRecord(sanitized) ? sanitized : null
}

function safeUpstreamDetail(error: unknown): string | undefined {
  if (!isRecord(error) || !isRecord(error.safeDetails)) return undefined
  const detail = error.safeDetails.upstream_detail
  if (typeof detail !== 'string' || !detail.trim()) return undefined
  const sanitized = redactSensitiveText(detail.trim()).slice(0, 300)
  return sanitized || undefined
}

function modelErrorCode(code: ToolBrokerErrorCode): ToolBrokerModelErrorCode {
  switch (code) {
    case 'ASSET_TEXT_UNAVAILABLE':
      return 'ASSET_TEXT_UNAVAILABLE'
    case 'INVALID_ARGUMENT':
    case 'UNSUPPORTED_INTENT':
      return 'SCHEMA_VALIDATION_FAILED'
    case 'INVALID_EXECUTION_CONTEXT':
      return 'EXECUTION_ERROR'
    case 'AMBIGUOUS_CONNECTOR':
    case 'AMBIGUOUS_ENTITY':
      return 'AMBIGUOUS_MATCH'
    case 'CONNECTOR_UNAVAILABLE':
    case 'RESOURCE_UNAVAILABLE':
    case 'NO_RESULTS':
      return 'NOT_FOUND'
    case 'TOOL_DISABLED':
    case 'CAPABILITY_SNAPSHOT_UNAVAILABLE':
    case 'ADAPTER_MANIFEST_UNAVAILABLE':
    case 'ADAPTER_VERSION_UNAVAILABLE':
      return 'UPSTREAM_UNAVAILABLE'
    case 'AUTHORIZATION_DENIED':
    case 'PROVIDER_AUTH_REJECTED':
    case 'AUTH_EXPIRED':
      return 'PERMISSION_DENIED'
    case 'CANCELLED':
    case 'INTERNAL_REQUEST_BUILD_FAILED':
      return 'EXECUTION_ERROR'
    case 'PROVIDER_REQUEST_FAILED':
    case 'PROVIDER_RESPONSE_INVALID':
    case 'PAGINATION_UNSUPPORTED':
    case 'FILTER_FIELD_UNSUPPORTED':
    case 'SORT_FIELD_UNSUPPORTED':
    case 'PARTIAL_RESULT':
    case 'RUN_ALREADY_ACTIVE':
    case 'ROLLOUT_STATE_CONFLICT':
    case 'PRIOR_RUN_TERMINAL':
      return 'UPSTREAM_ERROR'
  }
}

/** Model-visible interpretation of typed facts, without changing persisted error policy. */
export function toolBrokerErrorInterpretation(code: ToolBrokerErrorCode): string | null {
  switch (code) {
    case 'CAPABILITY_SNAPSHOT_UNAVAILABLE':
      return 'The capability graph is unavailable; this does not establish a provider outage, an empty result, or a recovery time.'
    case 'TOOL_DISABLED':
      return 'Capability execution is disabled; this does not establish a provider outage, an empty result, or a recovery time.'
    case 'PROVIDER_REQUEST_FAILED':
      return 'The request failed; this does not establish an empty result or a recovery time.'
    case 'FILTER_FIELD_UNSUPPORTED':
      return 'The original predicate remains unserved and must not be silently dropped.'
    case 'ASSET_TEXT_UNAVAILABLE':
      return 'The named file has no readable text; its content was not searched. This does not establish a permission denial or absence of the requested content.'
    case 'NO_RESULTS':
      return 'This describes only the executed request scope and does not establish corpus-wide absence.'
    default:
      return null
  }
}

function recoveryStrategy(
  code: ToolBrokerErrorCode,
  field: string | null,
  runtimeRetryable: boolean,
  details?: Record<string, unknown> | null
): ToolBrokerRecoveryStrategy {
  switch (code) {
    case 'INVALID_ARGUMENT':
    case 'FILTER_FIELD_UNSUPPORTED':
    case 'SORT_FIELD_UNSUPPORTED':
      return field ? 'correct_the_named_field_and_retry' : 'correct_the_request_and_retry'
    case 'INVALID_EXECUTION_CONTEXT':
    case 'ROLLOUT_STATE_CONFLICT':
    case 'PRIOR_RUN_TERMINAL':
      return 'start_a_new_semantic_read'
    case 'AMBIGUOUS_CONNECTOR':
      return 'select_one_connection_and_retry'
    case 'AMBIGUOUS_ENTITY':
      return 'refine_entity_selector_and_retry'
    case 'AUTHORIZATION_DENIED':
    case 'ASSET_TEXT_UNAVAILABLE':
    case 'INTERNAL_REQUEST_BUILD_FAILED':
      return 'inform_the_human'
    case 'PROVIDER_AUTH_REJECTED':
    case 'AUTH_EXPIRED':
      return 'refresh_connection_credential'
    case 'RUN_ALREADY_ACTIVE':
      return 'wait_for_active_run'
    case 'PARTIAL_RESULT':
      return 'use_partial_result_or_inform_the_human'
    case 'CANCELLED':
      return 'no_recovery'
    case 'PROVIDER_REQUEST_FAILED':
      return runtimeRetryable
        ? 'retry_or_use_another_semantic_read'
        : 'use_an_available_semantic_capability_or_inform_the_human'
    case 'PROVIDER_RESPONSE_INVALID':
      return details?.fault_origin === 'response_contract_validation'
        ? 'inform_the_human'
        : 'use_an_available_semantic_capability_or_inform_the_human'
    case 'TOOL_DISABLED':
    case 'CAPABILITY_SNAPSHOT_UNAVAILABLE':
    case 'ADAPTER_MANIFEST_UNAVAILABLE':
    case 'ADAPTER_VERSION_UNAVAILABLE':
    case 'CONNECTOR_UNAVAILABLE':
    case 'RESOURCE_UNAVAILABLE':
    case 'UNSUPPORTED_INTENT':
    case 'NO_RESULTS':
    case 'PAGINATION_UNSUPPORTED':
      return 'use_an_available_semantic_capability_or_inform_the_human'
  }
}

function plannerRetryable(code: ToolBrokerErrorCode, details?: Record<string, unknown> | null): boolean {
  return (
    // The search leaf already exhausted its retry; changing a query cannot repair this provider.
    !(code === 'PROVIDER_REQUEST_FAILED' && details?.capability_id === 'sara.web.research' &&
      details?.failure_code === 'provider_key_issue') &&
    // Changing query/count cannot repair a rejected declared response contract.
    !(code === 'PROVIDER_RESPONSE_INVALID' && details?.fault_origin === 'response_contract_validation') &&
    code !== 'INTERNAL_REQUEST_BUILD_FAILED' &&
    code !== 'AUTHORIZATION_DENIED' &&
    code !== 'ASSET_TEXT_UNAVAILABLE' &&
    code !== 'PROVIDER_AUTH_REJECTED' &&
    code !== 'AUTH_EXPIRED' &&
    code !== 'CANCELLED'
  )
}

function buildEnvelope(input: ToolBrokerErrorInput): ToolBrokerErrorEnvelopeV2 {
  const runtimeRetryable =
    input.code === 'AUTHORIZATION_DENIED' || input.code === 'INTERNAL_REQUEST_BUILD_FAILED'
      ? false
      : (input.retryable ?? false)
  const message = safeString(input.message) ?? 'The Tool Broker request failed.'
  const provider = safeString(input.provider, 256)
  const entity = safeString(input.entity, 256)
  const field = safeString(input.field, 256)
  const rawMessage = safeString(input.raw_message)
  const details = safeDetails(input.safe_details)
  return {
    schema: TOOL_BROKER_ERROR_SCHEMA_V2,
    name: 'ToolBrokerError',
    code: input.code,
    message,
    error_class: safeString(input.error_class, 256) ?? input.code,
    model_error_code: modelErrorCode(input.code),
    retryable: runtimeRetryable,
    runtime_retryable: runtimeRetryable,
    planner_retryable: plannerRetryable(input.code, details),
    provider,
    entity,
    field,
    safe_details: details,
    // Emitted only when there is one, so an envelope that never had a raw text keeps exactly the
    // key set it had before this field was introduced.
    ...(rawMessage ? { raw_message: rawMessage } : {}),
    recovery: {
      strategy: recoveryStrategy(input.code, field, runtimeRetryable, details),
      automatic: input.automatic_recovery_attempted === true,
    },
  }
}

function parseEnvelopeV2(value: Record<string, unknown>): ToolBrokerErrorEnvelopeV2 | null {
  const recovery = isRecord(value.recovery) ? value.recovery : null
  if (
    value.schema !== TOOL_BROKER_ERROR_SCHEMA_V2 ||
    value.name !== 'ToolBrokerError' ||
    typeof value.code !== 'string' ||
    !TOOL_BROKER_ERROR_CODES.has(value.code) ||
    typeof value.message !== 'string' ||
    !value.message.trim() ||
    typeof value.error_class !== 'string' ||
    !value.error_class.trim() ||
    typeof value.model_error_code !== 'string' ||
    !TOOL_BROKER_MODEL_ERROR_CODES.has(value.model_error_code) ||
    typeof value.retryable !== 'boolean' ||
    typeof value.runtime_retryable !== 'boolean' ||
    value.retryable !== value.runtime_retryable ||
    typeof value.planner_retryable !== 'boolean' ||
    !recovery ||
    typeof recovery.strategy !== 'string' ||
    !TOOL_BROKER_RECOVERY_STRATEGIES.has(recovery.strategy) ||
    typeof recovery.automatic !== 'boolean'
  ) {
    return null
  }
  const nullableStrings = [value.provider, value.entity, value.field]
  if (nullableStrings.some((entry) => entry !== null && typeof entry !== 'string')) return null
  if (value.safe_details !== null && !isRecord(value.safe_details)) return null
  if (
    value.raw_message !== undefined &&
    value.raw_message !== null &&
    typeof value.raw_message !== 'string'
  ) {
    return null
  }
  const code = value.code as ToolBrokerErrorCode
  const field = value.field as string | null
  const details = value.safe_details as Record<string, unknown> | null
  const currentPolicyMatches =
    value.planner_retryable === plannerRetryable(code, details) &&
    recovery.strategy === recoveryStrategy(code, field, value.runtime_retryable, details)
  // Durable v2 replay retains the original classification, including envelopes written before
  // response-contract refusals acquired a distinct planner policy. Do not rewrite that history.
  const originalPolicyMatches =
    code === 'PROVIDER_RESPONSE_INVALID' && details?.fault_origin === 'response_contract_validation' &&
    value.planner_retryable === plannerRetryable(code) &&
    recovery.strategy === recoveryStrategy(code, field, value.runtime_retryable)
  if (
    value.model_error_code !== modelErrorCode(code) ||
    (!currentPolicyMatches && !originalPolicyMatches)
  ) {
    return null
  }

  return {
    schema: TOOL_BROKER_ERROR_SCHEMA_V2,
    name: 'ToolBrokerError',
    code,
    message: value.message,
    error_class: value.error_class,
    model_error_code: value.model_error_code as ToolBrokerModelErrorCode,
    retryable: value.retryable,
    runtime_retryable: value.runtime_retryable,
    planner_retryable: value.planner_retryable,
    provider: value.provider as string | null,
    entity: value.entity as string | null,
    field,
    safe_details: value.safe_details as Record<string, unknown> | null,
    ...(typeof value.raw_message === 'string' ? { raw_message: value.raw_message as string } : {}),
    recovery: {
      strategy: recovery.strategy as ToolBrokerRecoveryStrategy,
      automatic: recovery.automatic as boolean,
    },
  }
}

/**
 * Rehydrates a sanitized failure stored on a durable Broker run.
 *
 * v2 rows retain the exact original classification. Legacy v1 rows retain only the fields that
 * were actually persisted; recovery remains null rather than being guessed from current code.
 */
export function replayStoredToolBrokerError(value: unknown): ToolBrokerError | null {
  if (!isRecord(value)) return null
  if (value.schema === TOOL_BROKER_ERROR_SCHEMA_V2) {
    const envelope = parseEnvelopeV2(value)
    return envelope ? ToolBrokerError.fromEnvelope(envelope) : null
  }
  if (
    typeof value.code !== 'string' ||
    !TOOL_BROKER_ERROR_CODES.has(value.code) ||
    typeof value.message !== 'string' ||
    !value.message.trim() ||
    typeof value.retryable !== 'boolean'
  ) {
    return null
  }

  return ToolBrokerError.fromLegacy({
    code: value.code as ToolBrokerErrorCode,
    message: value.message,
    retryable: value.retryable,
    provider: typeof value.provider === 'string' ? value.provider : undefined,
    entity: typeof value.entity === 'string' ? value.entity : undefined,
    field: typeof value.field === 'string' ? value.field : undefined,
    safe_details: isRecord(value.safe_details) ? value.safe_details : undefined,
    error_class: typeof value.error_class === 'string' ? value.error_class : undefined,
  })
}

/**
 * Sanitizes a transition payload immediately before durable persistence. Recognized Broker errors
 * are always written as v2. Other run families keep their existing shape but still pass through
 * the shared sensitive-value redactor.
 */
export function normalizeToolBrokerErrorForPersistence(
  value: Record<string, unknown>
): Record<string, unknown> {
  if (value.schema === TOOL_BROKER_ERROR_SCHEMA_V2) {
    return (
      replayStoredToolBrokerError(value)?.toJSON() ?? {
        schema: TOOL_BROKER_ERROR_SCHEMA_V2,
        name: 'ToolBrokerError',
        code: 'PROVIDER_RESPONSE_INVALID',
        message: 'The stored Tool Broker error envelope was invalid.',
        error_class: 'INVALID_ERROR_ENVELOPE',
        model_error_code: 'UPSTREAM_ERROR',
        retryable: false,
        runtime_retryable: false,
        planner_retryable: true,
        provider: null,
        entity: null,
        field: null,
        safe_details: null,
        recovery: {
          strategy: 'inform_the_human',
          automatic: false,
        },
      }
    )
  }
  if (
    typeof value.code === 'string' &&
    TOOL_BROKER_ERROR_CODES.has(value.code) &&
    typeof value.message === 'string' &&
    value.message.trim()
  ) {
    return new ToolBrokerError({
      code: value.code as ToolBrokerErrorCode,
      message: value.message,
      retryable: value.retryable === true,
      provider: typeof value.provider === 'string' ? value.provider : undefined,
      entity: typeof value.entity === 'string' ? value.entity : undefined,
      field: typeof value.field === 'string' ? value.field : undefined,
      safe_details: isRecord(value.safe_details) ? value.safe_details : undefined,
      error_class: typeof value.error_class === 'string' ? value.error_class : undefined,
    }).toJSON()
  }
  const sanitized = redactSensitiveForLog(value)
  return isRecord(sanitized) ? sanitized : {}
}

export function normalizeToolBrokerError(
  error: unknown,
  context: NormalizeToolBrokerErrorContext = {}
): ToolBrokerError {
  const automaticRecoveryAttempted = context.automatic_recovery_attempted === true
  if (error instanceof ToolBrokerError) {
    return error.withAutomaticRecoveryAttempted(automaticRecoveryAttempted)
  }
  if (context.aborted) {
    return new ToolBrokerError({
      code: 'CANCELLED',
      message: 'Tool Broker read was cancelled while the request was active.',
      provider: context.provider ?? undefined,
      entity: context.entity ?? undefined,
    })
  }

  const upstreamCode = isRecord(error) && typeof error.code === 'string' ? error.code.trim() : ''
  const providerStatus =
    isRecord(error) && typeof error.status === 'number' && Number.isFinite(error.status)
      ? error.status
      : null
  if (upstreamCode === 'UPLOAD_RESOURCE_QUOTA_EXCEEDED') {
    return new ToolBrokerError({
      // Keep the existing unknown-error classification/retry contract; this adds explanation
      // and operator diagnostics, not another quota policy or recovery owner.
      code: 'PROVIDER_REQUEST_FAILED',
      message: 'Das Dateikontingent für diesen Abruf ist erreicht. Der Abruf wurde nicht abgeschlossen.',
      retryable: true,
      provider: context.provider ?? undefined,
      entity: context.entity ?? undefined,
      error_class: upstreamCode,
      safe_details: {
        limit_key: isRecord(error) && typeof error.limitKey === 'string' ? error.limitKey : null,
      },
      raw_message: redactSensitiveErrorMessage(error) || null,
      automatic_recovery_attempted: automaticRecoveryAttempted,
    })
  }
  if (upstreamCode === 'CONNECTION_READ_ACCESS_DISABLED') {
    return new ToolBrokerError({
      code: 'AUTHORIZATION_DENIED',
      message: CONNECTOR_READ_ACCESS_DISABLED_REASON,
      retryable: false,
      provider: context.provider ?? undefined,
      entity: context.entity ?? undefined,
      error_class: upstreamCode,
      safe_details: {
        reason_code: upstreamCode,
        settings_path: '/settings/integrations',
        provider_request_sent: false,
      },
    })
  }
  if (upstreamCode === 'PROVIDER_AUTH_REJECTED' || upstreamCode === 'PROVIDER_PERMISSION_DENIED') {
    return new ToolBrokerError({
      code: 'PROVIDER_AUTH_REJECTED',
      message:
        upstreamCode === 'PROVIDER_PERMISSION_DENIED'
          ? `The ${context.provider ?? 'configured'} credential lacks permission for this protected read.`
          : `The ${context.provider ?? 'configured'} provider rejected the configured connection credential.`,
      retryable: false,
      provider: context.provider ?? undefined,
      entity: context.entity ?? undefined,
      safe_details: { status: providerStatus },
      error_class: upstreamCode,
    })
  }
  if (upstreamCode === 'PROVIDER_RATE_LIMITED' || upstreamCode === 'PROVIDER_REQUEST_FAILED') {
    const upstreamDetail =
      providerStatus !== null && providerStatus >= 500 ? safeUpstreamDetail(error) : undefined
    const retryAfter = providerStatus === 429 ? retryAfterDelayMs(error) : null
    const operationKey = isRecord(error) && typeof error.operation_key === 'string'
      ? error.operation_key : null
    return new ToolBrokerError({
      code: 'PROVIDER_REQUEST_FAILED',
      message:
        upstreamCode === 'PROVIDER_RATE_LIMITED'
          ? `The ${context.provider ?? 'configured'} provider rate-limited the protected read.`
          : `The ${context.provider ?? 'configured'} provider request failed${providerStatus ? ` with HTTP ${providerStatus}` : ''}.`,
      retryable:
        upstreamCode === 'PROVIDER_RATE_LIMITED' ||
        (providerStatus !== null && providerStatus >= 500),
      provider: context.provider ?? undefined,
      entity: context.entity ?? undefined,
      safe_details: {
        status: providerStatus,
        ...(retryAfter !== null ? { retry_after_ms: retryAfter } : {}),
        ...(operationKey ? { operation_key: operationKey } : {}),
        ...(upstreamDetail ? { upstream_detail: upstreamDetail } : {}),
      },
      error_class: upstreamCode,
      automatic_recovery_attempted: automaticRecoveryAttempted,
    })
  }

  if (upstreamCode === 'CONNECTOR_READ_BINDING_NOT_ADMITTED') {
    return new ToolBrokerError({
      code: 'INTERNAL_REQUEST_BUILD_FAILED',
      message: 'Our connector read compiler could not admit the requested capability in the current authorization graph, so this read failed before contacting the provider.',
      retryable: false,
      provider: context.provider ?? undefined,
      entity: context.entity ?? undefined,
      error_class: upstreamCode,
      safe_details: {
        fault_origin: 'our_code',
        stored_reason: 'requested_connector_read_binding_not_admitted',
        provider_request_sent: false,
      },
      raw_message: redactSensitiveErrorMessage(error),
      automatic_recovery_attempted: automaticRecoveryAttempted,
    })
  }

  // These exact local guards fail before provider egress. Do not attribute arbitrary unknown
  // failures to our request builder, or expose their diagnostics as a model-visible cause.
  const requestBuildReason = error instanceof Error ? error.message : null
  if (
    requestBuildReason === 'Pagination cursors must use the dedicated cursor input' ||
    requestBuildReason === 'Requested connector operation is not an exact compiled read path.'
  ) {
    return new ToolBrokerError({
      code: 'INTERNAL_REQUEST_BUILD_FAILED',
      message:
        requestBuildReason === 'Pagination cursors must use the dedicated cursor input'
          ? 'Our connector request builder put the pagination cursor in the wrong input, so this read failed before contacting the provider.'
          : 'Our connector request resolver could not match the requested operation to a compiled read path, so this read failed before contacting the provider.',
      retryable: false,
      provider: context.provider ?? undefined,
      entity: context.entity ?? undefined,
      safe_details: { fault_origin: 'our_code', stored_reason: requestBuildReason },
      raw_message: requestBuildReason,
      automatic_recovery_attempted: automaticRecoveryAttempted,
    })
  }

  /*
   * Driver failures, translated before the catch-all can quote them.
   *
   * Everything thrown inside a read that is not already a ToolBrokerError lands here — which is the
   * entire SQL surface of every internal capability. The SQLSTATE is on the error and was already
   * being copied into `error_class`; this is the step that writes the sentence from it.
   */
  const translated = translateDriverError(error)
  if (translated) {
    return new ToolBrokerError({
      code: translated.code,
      message: translated.message,
      error_class: translated.error_class,
      retryable: translated.retryable,
      provider: context.provider ?? undefined,
      entity: context.entity ?? undefined,
      raw_message: redactSensitiveErrorMessage(error),
      safe_details: { sqlstate: driverErrorSqlstate(error) },
      automatic_recovery_attempted: automaticRecoveryAttempted,
    })
  }

  /*
   * The tail is for genuinely unrecognised errors, and it must not quote them either. A fixed
   * sentence plus a diagnostics-only `raw_message` is what stops the next unknown driver from
   * reopening the hole that `translateDriverError` was written to close.
   */
  return new ToolBrokerError({
    code: 'PROVIDER_REQUEST_FAILED',
    message: 'The read failed for an unrecognised reason.',
    retryable: true,
    provider: context.provider ?? undefined,
    entity: context.entity ?? undefined,
    error_class: upstreamCode || (error instanceof Error ? error.name : 'Error'),
    raw_message: redactSensitiveErrorMessage(error) || null,
    automatic_recovery_attempted: automaticRecoveryAttempted,
  })
}

export class ToolBrokerError extends Error {
  readonly code: ToolBrokerErrorCode
  /** The failure class: an upstream code, a read-failure class, or the Broker code as a fallback. */
  readonly error_class: string
  readonly retryable: boolean
  readonly runtime_retryable: boolean
  readonly planner_retryable: boolean
  readonly model_error_code: ToolBrokerModelErrorCode
  readonly provider: string | null
  readonly entity: string | null
  readonly field: string | null
  readonly safe_details: Record<string, unknown> | null
  /** Diagnostics only. Never project this into a model-facing tool result. */
  readonly raw_message: string | null
  readonly recovery: ToolBrokerErrorEnvelopeV2['recovery'] | null
  readonly error_schema: typeof TOOL_BROKER_ERROR_SCHEMA_V2 | null
  private readonly persistedEnvelope: ToolBrokerErrorEnvelopeV2 | null
  private readonly legacyPayload: Record<string, unknown> | null

  constructor(
    input: ToolBrokerErrorInput,
    replay?: { envelope?: ToolBrokerErrorEnvelopeV2; legacy?: boolean }
  ) {
    const envelope = replay?.envelope ?? buildEnvelope(input)
    super(envelope.message)
    this.name = 'ToolBrokerError'
    this.code = envelope.code
    this.error_class = envelope.error_class
    this.retryable = envelope.runtime_retryable
    this.runtime_retryable = envelope.runtime_retryable
    this.planner_retryable = replay?.legacy ? false : envelope.planner_retryable
    this.model_error_code = envelope.model_error_code
    this.provider = envelope.provider
    this.entity = envelope.entity
    this.field = envelope.field
    this.safe_details = envelope.safe_details
    this.raw_message = replay?.legacy ? null : (envelope.raw_message ?? null)
    this.recovery = replay?.legacy ? null : envelope.recovery
    this.error_schema = replay?.legacy ? null : TOOL_BROKER_ERROR_SCHEMA_V2
    this.persistedEnvelope = replay?.legacy ? null : envelope
    this.legacyPayload = replay?.legacy
      ? {
          name: this.name,
          code: this.code,
          message: this.message,
          retryable: this.retryable,
          provider: this.provider,
          entity: this.entity,
          field: this.field,
          safe_details: this.safe_details,
          ...(input.error_class ? { error_class: input.error_class } : {}),
        }
      : null
  }

  static fromEnvelope(envelope: ToolBrokerErrorEnvelopeV2): ToolBrokerError {
    return new ToolBrokerError(
      {
        code: envelope.code,
        message: envelope.message,
        retryable: envelope.runtime_retryable,
        provider: envelope.provider ?? undefined,
        entity: envelope.entity ?? undefined,
        field: envelope.field ?? undefined,
        safe_details: envelope.safe_details ?? undefined,
        error_class: envelope.error_class,
      },
      { envelope }
    )
  }

  static fromLegacy(input: ToolBrokerErrorInput): ToolBrokerError {
    return new ToolBrokerError(input, { legacy: true })
  }

  /**
   * Records that the Broker already spent its automatic retry on this failure.
   *
   * Monotonic on purpose: a caller that did not retry cannot clear a flag a caller that did retry
   * already set, and re-normalizing an error can never downgrade the claim. Legacy replays have no
   * envelope to amend and are returned untouched.
   */
  withAutomaticRecoveryAttempted(attempted: boolean): ToolBrokerError {
    if (!attempted) return this
    const envelope = this.persistedEnvelope
    if (!envelope || envelope.recovery.automatic) return this
    return ToolBrokerError.fromEnvelope({
      ...envelope,
      recovery: { ...envelope.recovery, automatic: true },
    })
  }

  toJSON(): Record<string, unknown> {
    return (this.persistedEnvelope ?? this.legacyPayload ?? {}) as Record<string, unknown>
  }
}
