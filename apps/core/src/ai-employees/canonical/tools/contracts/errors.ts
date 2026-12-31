export const CANONICAL_AGENT_TOOL_RECOVERY_SCHEMA = 'sara.canonical-agent-tool-recovery.v1' as const

export type CanonicalAgentToolRecoveryCode =
  | 'runtime_alternative_required'
  | 'record_read_required'
  | 'semantic_read_restart_required'
  | 'capability_catalog_required'
  | 'human_notice_required'
  | 'governed_write_capability_selection_required'
  | 'governed_write_access_verification_required'

export type CanonicalAgentToolRecoveryStrategy =
  | 'use_an_available_tool_or_inform_the_human'
  | 'read_a_record_before_expanding_it'
  | 'start_a_new_semantic_read'
  | 'use_get_my_capabilities_or_inform_the_human'
  | 'inform_the_human'
  | 'select_one_exact_governed_capability'
  | 'verify_connection_resource_and_write_access'

export interface CanonicalAgentToolDerivedRecoveryHint {
  schema: typeof CANONICAL_AGENT_TOOL_RECOVERY_SCHEMA
  code: CanonicalAgentToolRecoveryCode
  strategy: CanonicalAgentToolRecoveryStrategy
  automatic: false
  tool_name?: string
}

/** Legacy recovery hints remain readable, but new Tool-Broker boundary errors use the closed form. */
export interface CanonicalAgentToolRecoveryHint {
  schema?: typeof CANONICAL_AGENT_TOOL_RECOVERY_SCHEMA
  code?: CanonicalAgentToolRecoveryCode
  strategy?: string
  automatic?: false
  tool_name?: string
  example?: unknown
}

export interface CanonicalAgentToolParsedError {
  schema?: 'canonical_agent_tool_error.v1'
  error_code: string
  message: string
  detected?: Record<string, unknown>
  recovery?: CanonicalAgentToolRecoveryHint
  runtime_retryable?: boolean
  planner_retryable?: boolean
  retryable_by_agent?: boolean
  what_went_wrong?: string
  corrective_action?: string
  retry_tool?: string
  retry_payload_example?: unknown
  dependency_missing?: string | null
  source_error_shape?:
    | 'canonical_agent_tool_error.v1'
    | 'legacy_structured'
    | 'legacy_prefix'
    | 'status_error'
}

export interface CanonicalAgentToolErrorEnvelope extends CanonicalAgentToolParsedError {
  schema: 'canonical_agent_tool_error.v1'
  what_went_wrong: string
  retryable_by_agent: boolean
  corrective_action: string
}

/** One row per stable code; colon-qualified policy details retain their original code. */
export interface CanonicalAgentToolErrorDefinition {
  code: string
  message: string
  what_went_wrong: string
  corrective_action: string
  retry: boolean
}

export function canonicalAgentToolErrorFromDefinition(
  definition: CanonicalAgentToolErrorDefinition,
  errorCode = definition.code,
  message = definition.message
): CanonicalAgentToolErrorEnvelope {
  return toCanonicalAgentToolErrorEnvelope({
    error_code: errorCode,
    message: message.trim() && message !== errorCode ? message : definition.message,
    what_went_wrong: definition.what_went_wrong,
    corrective_action: definition.corrective_action,
    retryable_by_agent: definition.retry,
    planner_retryable: definition.retry,
    runtime_retryable: false,
  })
}

export interface ParseCanonicalAgentToolErrorOptions {
  includeStatusErrorObject?: boolean
}

function objectRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

const CANONICAL_AGENT_TOOL_RECOVERY_CODES: ReadonlySet<string> =
  new Set<CanonicalAgentToolRecoveryCode>([
    'runtime_alternative_required',
    'record_read_required',
    'semantic_read_restart_required',
    'capability_catalog_required',
    'human_notice_required',
    'governed_write_capability_selection_required',
    'governed_write_access_verification_required',
  ])

function isCanonicalAgentToolRecoveryCode(value: unknown): value is CanonicalAgentToolRecoveryCode {
  return typeof value === 'string' && CANONICAL_AGENT_TOOL_RECOVERY_CODES.has(value)
}

export function deriveCanonicalAgentToolRecovery(
  code: CanonicalAgentToolRecoveryCode
): CanonicalAgentToolDerivedRecoveryHint {
  switch (code) {
    case 'runtime_alternative_required':
      return {
        schema: CANONICAL_AGENT_TOOL_RECOVERY_SCHEMA,
        code,
        strategy: 'use_an_available_tool_or_inform_the_human',
        automatic: false,
      }
    case 'record_read_required':
      return {
        schema: CANONICAL_AGENT_TOOL_RECOVERY_SCHEMA,
        code,
        strategy: 'read_a_record_before_expanding_it',
        automatic: false,
      }
    case 'semantic_read_restart_required':
      return {
        schema: CANONICAL_AGENT_TOOL_RECOVERY_SCHEMA,
        code,
        strategy: 'start_a_new_semantic_read',
        automatic: false,
      }
    case 'capability_catalog_required':
      return {
        schema: CANONICAL_AGENT_TOOL_RECOVERY_SCHEMA,
        code,
        strategy: 'use_get_my_capabilities_or_inform_the_human',
        automatic: false,
      }
    case 'human_notice_required':
      return {
        schema: CANONICAL_AGENT_TOOL_RECOVERY_SCHEMA,
        code,
        strategy: 'inform_the_human',
        automatic: false,
      }
    case 'governed_write_capability_selection_required':
      return {
        schema: CANONICAL_AGENT_TOOL_RECOVERY_SCHEMA,
        code,
        strategy: 'select_one_exact_governed_capability',
        automatic: false,
        tool_name: 'get_my_capabilities',
      }
    case 'governed_write_access_verification_required':
      return {
        schema: CANONICAL_AGENT_TOOL_RECOVERY_SCHEMA,
        code,
        strategy: 'verify_connection_resource_and_write_access',
        automatic: false,
      }
  }
}

function recoveryHint(value: unknown): CanonicalAgentToolRecoveryHint | undefined {
  const record = objectRecord(value)
  if (!record) return undefined

  const claimsCanonicalShape =
    record.schema === CANONICAL_AGENT_TOOL_RECOVERY_SCHEMA ||
    'code' in record ||
    'automatic' in record
  if (claimsCanonicalShape) {
    if (
      record.schema !== CANONICAL_AGENT_TOOL_RECOVERY_SCHEMA ||
      !isCanonicalAgentToolRecoveryCode(record.code)
    ) {
      return undefined
    }
    const derived = deriveCanonicalAgentToolRecovery(record.code)
    if (
      record.strategy !== derived.strategy ||
      record.automatic !== false ||
      record.tool_name !== derived.tool_name
    ) {
      return undefined
    }
    return derived
  }

  return {
    strategy: typeof record.strategy === 'string' ? record.strategy : undefined,
    tool_name: typeof record.tool_name === 'string' ? record.tool_name : undefined,
    example: 'example' in record ? record.example : undefined,
  }
}

function unknownRecord(value: unknown): Record<string, unknown> | undefined {
  const record = objectRecord(value)
  return record ?? undefined
}

function parseJsonToolError(
  result: string,
  options: ParseCanonicalAgentToolErrorOptions
): CanonicalAgentToolParsedError | null {
  let parsed: unknown
  try {
    parsed = JSON.parse(result)
  } catch {
    return null
  }

  const record = objectRecord(parsed)
  if (!record) return null

  if (typeof record.error_code === 'string') {
    const message =
      typeof record.message === 'string' ? record.message : `Tool returned ${record.error_code}.`
    return {
      schema:
        record.schema === 'canonical_agent_tool_error.v1'
          ? 'canonical_agent_tool_error.v1'
          : undefined,
      error_code: record.error_code,
      message,
      detected: unknownRecord(record.detected),
      recovery: recoveryHint(record.recovery),
      runtime_retryable:
        typeof record.runtime_retryable === 'boolean' ? record.runtime_retryable : undefined,
      planner_retryable:
        typeof record.planner_retryable === 'boolean' ? record.planner_retryable : undefined,
      retryable_by_agent:
        typeof record.retryable_by_agent === 'boolean' ? record.retryable_by_agent : undefined,
      what_went_wrong:
        typeof record.what_went_wrong === 'string' ? record.what_went_wrong : undefined,
      corrective_action:
        typeof record.corrective_action === 'string' ? record.corrective_action : undefined,
      retry_tool: typeof record.retry_tool === 'string' ? record.retry_tool : undefined,
      retry_payload_example:
        'retry_payload_example' in record ? record.retry_payload_example : undefined,
      dependency_missing:
        typeof record.dependency_missing === 'string' || record.dependency_missing === null
          ? record.dependency_missing
          : undefined,
      source_error_shape:
        record.schema === 'canonical_agent_tool_error.v1'
          ? 'canonical_agent_tool_error.v1'
          : 'legacy_structured',
    }
  }

  if (
    options.includeStatusErrorObject &&
    record.status === 'error'
  ) {
    return {
      error_code: typeof record.code === 'string' ? record.code : 'EXECUTION_ERROR',
      message:
        typeof record.message === 'string' ? record.message : `Tool returned ${typeof record.code === 'string' ? record.code : 'status:error'}.`,
      detected: record,
      runtime_retryable: typeof record.retryable === 'boolean' ? record.retryable : undefined,
      planner_retryable: true,
      source_error_shape: 'status_error',
    }
  }

  return null
}

function parseLegacyPrefixToolError(result: string): CanonicalAgentToolParsedError | null {
  if (result.startsWith('OCC_ERROR:')) {
    return {
      error_code: 'OCC_ERROR',
      message: result.slice('OCC_ERROR:'.length).trim(),
      source_error_shape: 'legacy_prefix',
    }
  }
  if (result.startsWith('VALIDATION_ERROR:')) {
    return {
      error_code: 'SCHEMA_VALIDATION_FAILED',
      message: result.slice('VALIDATION_ERROR:'.length).trim(),
      source_error_shape: 'legacy_prefix',
    }
  }
  if (result.startsWith('NOT_FOUND:')) {
    return {
      error_code: 'NOT_FOUND',
      message: result.slice('NOT_FOUND:'.length).trim(),
      source_error_shape: 'legacy_prefix',
    }
  }
  return null
}

export function parseCanonicalAgentToolError(
  result: string,
  options: ParseCanonicalAgentToolErrorOptions = {}
): CanonicalAgentToolParsedError | null {
  return parseJsonToolError(result, options) ?? parseLegacyPrefixToolError(result)
}

function inferWhatWentWrong(error: CanonicalAgentToolParsedError): string {
  if (error.what_went_wrong?.trim()) return error.what_went_wrong.trim()
  return error.message
}

function inferCorrectiveAction(error: CanonicalAgentToolParsedError): string {
  if (error.corrective_action?.trim()) return error.corrective_action.trim()
  if (error.recovery?.strategy) {
    return `Follow recovery strategy ${error.recovery.strategy}.`
  }

  switch (error.error_code) {
    case 'SCHEMA_VALIDATION_FAILED':
      return 'Fix the tool payload so it matches the schema, then retry the tool.'
    case 'MULTI_ENTITY_LOOKUP_NOT_ALLOWED':
      return 'Split the request into one entity per lookup, or use the batch lookup tool when available.'
    case 'AMBIGUOUS_MATCH':
      return 'Narrow the selector with an id, email address, company, contact, or other connection before retrying.'
    case 'NOT_FOUND':
      return 'Search by name, text, or connection first; retry only after finding a valid id.'
    case 'PERMISSION_DENIED':
      return 'Use a tool that does not require the missing context, or explain the missing permission or session context.'
    case 'UPSTREAM_UNAVAILABLE':
    case 'SEARCH_PROVIDER_UNAVAILABLE':
      return 'Use another available tool or explain that the runtime dependency is unavailable; do not retry the same unavailable dependency.'
    case 'OCC_ERROR':
      return 'Refresh state and retry the mutation with fresh optimistic-concurrency values.'
    default:
      return 'Correct the next tool call mechanically, use a different suitable tool, or report the limitation to the human.'
  }
}

function inferRetryableByAgent(error: CanonicalAgentToolParsedError): boolean {
  if (typeof error.retryable_by_agent === 'boolean') return error.retryable_by_agent
  if (typeof error.planner_retryable === 'boolean') return error.planner_retryable
  if (error.error_code === 'UPSTREAM_TIMEOUT' || error.error_code === 'RATE_LIMITED') return true
  return true
}

function inferRetryTool(error: CanonicalAgentToolParsedError): string | undefined {
  return error.retry_tool ?? error.recovery?.tool_name
}

function inferRetryPayloadExample(error: CanonicalAgentToolParsedError): unknown {
  return error.retry_payload_example ?? error.recovery?.example
}

export function toCanonicalAgentToolErrorEnvelope(
  error: CanonicalAgentToolParsedError
): CanonicalAgentToolErrorEnvelope {
  const normalizedError = { ...error, recovery: recoveryHint(error.recovery) }
  const retryTool = inferRetryTool(normalizedError)
  const retryPayloadExample = inferRetryPayloadExample(normalizedError)
  return {
    schema: 'canonical_agent_tool_error.v1',
    error_code: error.error_code,
    message: error.message,
    what_went_wrong: inferWhatWentWrong(normalizedError),
    retryable_by_agent: inferRetryableByAgent(normalizedError),
    corrective_action: inferCorrectiveAction(normalizedError),
    detected: error.detected,
    recovery: normalizedError.recovery,
    runtime_retryable: error.runtime_retryable ?? false,
    planner_retryable: error.planner_retryable ?? inferRetryableByAgent(normalizedError),
    retry_tool: retryTool,
    retry_payload_example: retryPayloadExample,
    dependency_missing: error.dependency_missing,
    source_error_shape: error.source_error_shape,
  }
}

export function formatCanonicalAgentToolErrorEnvelope(
  error: CanonicalAgentToolParsedError
): string {
  return JSON.stringify(toCanonicalAgentToolErrorEnvelope(error), null, 2)
}

export function upgradeCanonicalAgentToolErrorForAgent(result: string): string {
  const parsed = parseCanonicalAgentToolError(result, { includeStatusErrorObject: true })
  return parsed ? formatCanonicalAgentToolErrorEnvelope(parsed) : result
}
