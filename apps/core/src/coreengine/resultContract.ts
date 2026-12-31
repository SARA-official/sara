import type { CoreEngineResult, CoreExecutionContractStatus } from './types'

const DENIED_CODES = new Set(['LANE_POLICY_BLOCKED', 'FORBIDDEN', 'FEATURE_DISABLED'])

function toResultBody(result: CoreEngineResult): Record<string, unknown> {
  return {
    assistant_text: result.assistant_text,
    gate: result.gate,
    proposal_id: result.proposal_id ?? null,
    plan: result.plan ?? null,
    data: result.data ?? [],
    anchors: result.anchors,
    schema_version: result.schema_version,
    schema_hash: result.schema_hash,
    execution: result.execution,
    system_actions: result.system_actions,
    links: result.links,
    errors: result.errors,
    trace_id: result.trace_id,
  }
}

export function deriveContractStatus(result: CoreEngineResult): CoreExecutionContractStatus {
  if (result.execution.status === 'queued') return 'queued'
  if (result.execution.status === 'error') {
    if (result.errors.some((entry) => DENIED_CODES.has(entry.code))) return 'denied'
    return 'failed'
  }
  if (result.errors.some((entry) => DENIED_CODES.has(entry.code))) return 'denied'
  if (result.gate === 'confirm' && result.execution.status !== 'executed') return 'needs_input'
  return 'success'
}

export function normalizeCoreEngineResult(
  result: CoreEngineResult,
  actionLogId?: string | null
): CoreEngineResult {
  const status = deriveContractStatus(result)
  const normalizedActionLogId = actionLogId ?? result.action_log_id ?? null
  const resultJson = toResultBody(result)
  const errorJson = result.errors.length > 0 ? result.errors : null
  return {
    ...result,
    status,
    action_log_id: normalizedActionLogId,
    result_json: resultJson,
    error_json: errorJson,
  }
}
