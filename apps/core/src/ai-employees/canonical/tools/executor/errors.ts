import { DatabaseError } from 'pg'
import type { SubprocessPermittedAuthority } from '../../subprocess'
import {
  deriveCanonicalAgentToolRecovery,
  type CanonicalAgentToolRecoveryCode,
} from '../contracts/errors'

export type StructuredToolErrorCode =
  | 'SCHEMA_VALIDATION_FAILED'
  | 'MULTI_ENTITY_LOOKUP_NOT_ALLOWED'
  | 'AMBIGUOUS_MATCH'
  | 'NOT_FOUND'
  | 'ASSET_TEXT_UNAVAILABLE'
  | 'PERMISSION_DENIED'
  | 'POLICY_DENIED'
  | 'CONFIRMATION_REQUIRED'
  | 'STALE_SOURCE'
  | 'UPSTREAM_ERROR'
  | 'UPSTREAM_TIMEOUT'
  | 'UPSTREAM_UNAVAILABLE'
  | 'CIRCUIT_OPEN'
  | 'RATE_LIMITED'
  | 'TOOL_RESULT_OVERSIZE'
  | 'OCC_ERROR'
  | 'EXECUTION_ERROR'

export interface StructuredToolError {
  error_code: StructuredToolErrorCode
  message: string
  detected?: Record<string, unknown>
  retryable_by_agent?: boolean
  corrective_action?: string
  recovery?: {
    strategy: string
    /** Shared owner-facing refusal, also delivered verbatim to SARA. */
    user_message?: string
    instruction?: string
    tool_name?: string
    example?: unknown
  }
  runtime_retryable: boolean
  planner_retryable: boolean
}

export function formatStructuredError(error: StructuredToolError): string {
  return JSON.stringify(error, null, 2)
}

export function formatStructuredErrorWithDerivedRecovery(
  error: Omit<StructuredToolError, 'recovery'> & {
    recovery_code: CanonicalAgentToolRecoveryCode
  }
): string {
  const { recovery_code: recoveryCode, ...structuredError } = error
  return formatStructuredError({
    ...structuredError,
    recovery: deriveCanonicalAgentToolRecovery(recoveryCode),
  })
}

export function validationError(
  message: string,
  detected?: Record<string, unknown>,
  recovery?: StructuredToolError['recovery']
): string {
  return formatStructuredError({
    error_code: 'SCHEMA_VALIDATION_FAILED',
    message,
    detected,
    recovery,
    runtime_retryable: false,
    planner_retryable: true,
  })
}

/** A refusal in a sentence this product wrote itself, which a write result therefore keeps (writeResult.ts).
 * Never pass it text that was caught: that can quote the database, a provider or a record. */
export function ownRefusal(sentence: string): string {
  return validationError(sentence, { argument_refusal: true })
}

export function occError(message: string): string {
  return formatStructuredError({
    error_code: 'OCC_ERROR',
    message,
    runtime_retryable: false,
    planner_retryable: true,
  })
}

export function notFoundError(message: string): string {
  return formatStructuredError({
    error_code: 'NOT_FOUND',
    message,
    runtime_retryable: false,
    planner_retryable: true,
  })
}

export function policyDeniedError(message: string): string {
  return formatStructuredError({
    error_code: 'POLICY_DENIED',
    message,
    runtime_retryable: false,
    planner_retryable: false,
  })
}

export type WorkGateCorrectionSafeDetails =
  | {
      status: 'available'
      taskRef: string
      delegationRef: string
      taskStatus: string
      expectedTaskUpdatedAtExact: string
      authorizedRoles: readonly string[]
      definitionOfDoneCriterionRefs: readonly string[]
      evidenceRefs: readonly string[]
      currentResult: { ref: string; contentHash: string } | null
      subprocessResultBindings:
        | {
            status: 'available'
            items: readonly { subprocessRef: string; resultRef: string; contentHash: string }[]
          }
        | { status: 'none' | 'unavailable' | 'not_authorized' }
      review:
        | { status: 'none' }
        | { status: 'current'; ref: string; version: number; state: string }
        | { status: 'stale' | 'unavailable' }
    }
  | { status: 'unavailable' }

/**
 * A missing WorkGate action is correctable only when the existing, tenant-scoped projection
 * returned the exact incoming delegation for an authorized role. Unavailable context never
 * carries references or invites a speculative retry.
 */
export function workGateRequiredCorrectionError(
  safeDetails: WorkGateCorrectionSafeDetails
): string {
  const available = safeDetails.status === 'available'
  return formatStructuredError({
    error_code: 'POLICY_DENIED',
    message: available
      ? 'WORK_GATE_REQUIRED: delegated Task transitions require an explicit governed WorkGate action. Use only the current exact-task context in detected.safe_details; if the details were compacted, refresh that Task context before retrying.'
      : 'WORK_GATE_REQUIRED: delegated Task transitions require an explicit governed WorkGate action, but its current authorized context could not be verified. Do not guess or retry with inferred references.',
    detected: { safe_details: { work_gate_context: safeDetails } },
    ...(available
      ? {
          recovery: {
            strategy: 'retry_task_status_move_with_current_work_gate_context',
            tool_name: 'task_status_move',
          },
        }
      : {}),
    retryable_by_agent: available,
    corrective_action: available
      ? 'Use the current Task revision and only its exact authorized refs with an explicit WorkGate action matching the current Task state and your authorized role. Author each required DoD assessment yourself; never infer or auto-fill it. If this error was compacted, refresh the exact Task context before retrying.'
      : 'Do not retry this transition or infer refs. Refresh the authoritative Task context or report that WorkGate authority is unavailable.',
    runtime_retryable: false,
    planner_retryable: available,
  })
}

/**
 * A spawn request that exceeds its parent authority can be retried with this exact server-derived
 * subset. Callers must use this only for the `authority` policy path; ref, principal, tenant, and
 * other denials remain ordinary non-retryable policy errors.
 */
export function subprocessScopeCorrectionError(
  permittedAuthority: SubprocessPermittedAuthority
): string {
  const permittedScope = {
    allowed_tools: permittedAuthority.allowed_tools,
    data_scopes: permittedAuthority.data_scopes,
    write_scopes: permittedAuthority.write_scopes,
  }
  return formatStructuredError({
    error_code: 'POLICY_DENIED',
    message:
      'SUBPROCESS_SCOPE_WIDENING: requested subprocess authority exceeded the parent authority; retry using only the permitted scope below.',
    detected: {
      subprocess_rejection_code: 'SUBPROCESS_SCOPE_WIDENING',
      permitted_scope: permittedScope,
    },
    recovery: {
      strategy: 'retry_spawn_subprocess_with_permitted_authority',
      tool_name: 'helper_run_start',
      example: permittedScope,
    },
    runtime_retryable: false,
    planner_retryable: true,
  })
}

/**
 * A read refused because the run acts for no workspace user, or for a different one. Typed
 * (`POLICY_DENIED`, not retryable) and carrying `inform_the_human`, so the refusal reaches the
 * person instead of reading as an empty result or being retried.
 */
export function actingUserRefusalError(message: string, detected: Record<string, unknown>): string {
  return formatStructuredErrorWithDerivedRecovery({
    error_code: 'POLICY_DENIED',
    message,
    detected,
    recovery_code: 'human_notice_required',
    runtime_retryable: false,
    planner_retryable: false,
  })
}

export function confirmationRequiredError(message: string): string {
  return formatStructuredError({
    error_code: 'CONFIRMATION_REQUIRED',
    message,
    recovery: {
      strategy: 'request_explicit_human_review_or_confirmation',
    },
    runtime_retryable: false,
    planner_retryable: true,
  })
}

export function staleSourceError(message: string): string {
  return formatStructuredError({
    error_code: 'STALE_SOURCE',
    message,
    recovery: {
      strategy: 'refresh_source_and_create_a_new_candidate',
    },
    runtime_retryable: false,
    planner_retryable: true,
  })
}

export function multiEntityLookupError(field: string): string {
  return formatStructuredError({
    error_code: 'MULTI_ENTITY_LOOKUP_NOT_ALLOWED',
    message: `Input field '${field}' appears to contain multiple entities.`,
    detected: { field, violation: 'multi_entity_heuristic' },
    recovery: {
      strategy: 'parallel_single_contact_calls',
      tool_name: 'crm_contact_lookup_one',
      example: [
        { selector_type: 'name', first_name: 'Alice' },
        { selector_type: 'name', first_name: 'Bob' },
      ],
    },
    runtime_retryable: false,
    planner_retryable: true,
  })
}

export function executionError(
  message: string,
  detected?: Record<string, unknown>,
  recovery?: StructuredToolError['recovery'],
  options?: { runtimeRetryable?: boolean; plannerRetryable?: boolean }
): string {
  return formatStructuredError({
    error_code: 'EXECUTION_ERROR',
    message,
    detected,
    recovery,
    runtime_retryable: options?.runtimeRetryable ?? false,
    planner_retryable: options?.plannerRetryable ?? true,
  })
}

export function upstreamError(
  message: string,
  detected?: Record<string, unknown>,
  recovery?: StructuredToolError['recovery']
): string {
  return formatStructuredError({
    error_code: 'UPSTREAM_ERROR',
    message,
    detected,
    recovery: recovery ?? {
      strategy: 'try_a_different_tool_or_inform_the_human',
      example: {
        instruction:
          'The database query failed. Try a different tool or use your human-facing communication tool to explain the failure. Do not stay silent.',
      },
    },
    runtime_retryable: false,
    planner_retryable: true,
  })
}

export function upstreamUnavailableError(
  message: string,
  detected?: Record<string, unknown>,
  recovery?: StructuredToolError['recovery']
): string {
  return formatStructuredError({
    error_code: 'UPSTREAM_UNAVAILABLE',
    message,
    detected,
    recovery: recovery ?? {
      strategy: 'use_an_available_tool_or_inform_the_human',
      example: {
        instruction:
          'This tool is unavailable in the current runtime. Use another available tool or explain the limitation to the human. Do not retry the same unavailable tool.',
      },
    },
    runtime_retryable: false,
    planner_retryable: true,
  })
}

export function resultPayloadString(result: unknown): string {
  return typeof result === 'string' ? result : JSON.stringify(result, null, 2)
}

export function normalizeExecutorError(error: unknown): string {
  const message = error instanceof Error ? error.message : resultPayloadString(error)

  if (message.startsWith('{')) {
    return message
  }

  if (message.startsWith('VALIDATION_ERROR:')) {
    return validationError(message.slice('VALIDATION_ERROR:'.length).trim())
  }
  if (message.startsWith('NOT_FOUND:')) {
    return notFoundError(message.slice('NOT_FOUND:'.length).trim())
  }
  if (message.startsWith('POLICY_BLOCKED:')) {
    return policyDeniedError(message.slice('POLICY_BLOCKED:'.length).trim())
  }
  if (message.startsWith('CONFIRMATION_REQUIRED:')) {
    return confirmationRequiredError(message.slice('CONFIRMATION_REQUIRED:'.length).trim())
  }
  if (message.startsWith('STALE_SOURCE:')) {
    return staleSourceError(message.slice('STALE_SOURCE:'.length).trim())
  }
  if (message.startsWith('OCC_ERROR:')) {
    return occError(message.slice('OCC_ERROR:'.length).trim())
  }

  if (error instanceof Error) {
    const databaseError = error as Error & {
      code?: string
      severity?: string
      detail?: string
      schema?: string
      table?: string
      constraint?: string
      routine?: string
    }

    if (
      error instanceof DatabaseError &&
      (typeof databaseError.code === 'string' ||
        typeof databaseError.severity === 'string' ||
        typeof databaseError.detail === 'string' ||
        typeof databaseError.routine === 'string')
    ) {
      return upstreamError(message, {
        code: databaseError.code ?? null,
        severity: databaseError.severity ?? null,
        detail: databaseError.detail ?? null,
        schema: databaseError.schema ?? null,
        table: databaseError.table ?? null,
        constraint: databaseError.constraint ?? null,
        routine: databaseError.routine ?? null,
      })
    }
  }

  return executionError(message)
}
