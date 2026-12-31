// Chat wire projection is used during registry initialization. Keep this module independent
// of the tool registry and the adapters used to build full results.

export const CANONICAL_AGENT_PARTIAL_TOOL_RESULT_SCHEMA =
  'canonical_agent_tool_result_partial.v1' as const

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** JSON.parse must not round a business number while merely compacting its carrier. */
export function parseExactJson(text: string): { value: unknown } | null {
  const tokens = /"(?:\\.|[^"\\])*"|(-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/gu
  for (const token of text.matchAll(tokens)) {
    if (token[1] !== undefined && JSON.stringify(Number(token[1])) !== token[1]) return null
  }
  try {
    const value = JSON.parse(text)
    // Removing only inter-token whitespace must reproduce the parse exactly. Duplicate keys,
    // altered escaping/key order or another non-canonical value retain the complete original.
    const compactTokens = text.replace(/("(?:\\.|[^"\\])*")|\s+/gu, (whole, quoted: string | undefined) => quoted ?? '')
    return JSON.stringify(value) === compactTokens ? { value } : null
  } catch { return null }
}

/** The fingerprint is audit metadata. Coverage, the omission notice and recovery stay visible. */
function projectBudgetedToolResultForModel(value: Record<string, unknown>): Record<string, unknown> {
  const truncation = value.truncation
  if (!record(truncation) ||
      (value.schema !== CANONICAL_AGENT_PARTIAL_TOOL_RESULT_SCHEMA && value.schema !== 'canonical_agent_tool_error.v1') ||
      truncation.reason !== 'max_result_bytes_exceeded' || typeof truncation.original_result_sha256 !== 'string' ||
      !/^[a-f0-9]{64}$/u.test(truncation.original_result_sha256)) return value
  const { original_result_sha256: _auditFingerprint, ...visible } = truncation
  return { ...value, truncation: visible }
}

function projectExecutionReceiptForModel(value: Record<string, unknown>): Record<string, unknown> {
  const settlement = value.runtime_authority
  if (typeof value.message_id === 'string' && record(settlement) &&
      settlement.step_settled === true && typeof settlement.step_id === 'string') {
    const { step_id: _step, ...status } = settlement
    return { ...value, runtime_authority: status }
  }

  const provenance = value.execution_provenance
  if (!record(provenance)) return value
  const { tenant_id, run_id, session_id, chat_turn_id: _turn, executor, principal, ...context } = provenance
  if (!record(executor) || executor.type !== 'ai_employee' || !record(principal) || principal.type !== 'user' ||
      typeof tenant_id !== 'string' || typeof run_id !== 'string' || typeof session_id !== 'string') return value
  const { id: _executor, ...executorRole } = executor
  const { id: _principal, ...principalRole } = principal
  return { ...value, execution_provenance: { ...context, executor: executorRole, principal: principalRole } }
}

/** Applied to the dispatched result after the host has used the original Broker receipt.
 * Names are public capability selectors; the adapter identity is internal to the broker.
 * Run/session and source references still select the existing follow-up readers. */
export function projectChatToolReceiptForModel(value: Record<string, unknown>): Record<string, unknown> {
  const result = projectExecutionReceiptForModel(projectBudgetedToolResultForModel(value))
  if (result.mode === 'multi_source' && Array.isArray(result.sources)) {
    const originalSources = result.sources
    const sources = originalSources.map(source => {
      if (!record(source) || !record(source.output)) return source
      const output = projectChatToolReceiptForModel(source.output)
      return output === source.output ? source : { ...source, output }
    })
    return sources.every((source, index) => source === originalSources[index]) ? result : { ...result, sources }
  }

  const capability = result.capability
  if (typeof result.broker_run_id !== 'string' || !record(capability) || typeof capability.id !== 'string' ||
      typeof capability.version !== 'string' || typeof capability.adapter_version !== 'string' ||
      Object.hasOwn(capability, 'name') ||
      !(typeof capability.adapter_id === 'string' && Object.hasOwn(result, 'result') ||
        typeof capability.adapter_key === 'string' && Array.isArray(result.events))) return result

  const { id: name, adapter_id: _adapter, adapter_key: _adapterKey, adapter_version: _adapterVersion, ...selector } = capability
  const { trace_id: _trace, runtime_timings: _timings, capability_graph_snapshot_id: _snapshot, ...receipt } = result
  return { ...receipt, capability: { name, ...selector } }
}
