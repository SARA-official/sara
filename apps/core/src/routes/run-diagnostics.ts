import type { FastifyRequest } from 'fastify'

/** Called only after the route has authorized management or an ordinary read. */
export function canReadRunContent(request: FastifyRequest, creator?: string | null) {
  return Boolean(request.isPlatformAdmin || request.user?.is_platform_admin ||
    (creator && request.user?.id === creator))
}

export function diagnosticFields(row: object, fields: readonly string[]) {
  const values = row as Record<string, unknown>
  return Object.fromEntries(fields.filter(key => Object.hasOwn(row, key)).map(key => [key, values[key]]))
}

// These JSON objects can also contain source text and user-defined keys.
export function diagnosticCounts(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object') return {}
  const result: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    if (['completed', 'pending', 'failed', 'blocked', 'counts', 'usage', 'tokens', 'costs',
      'threads', 'mails', 'attachments', 'nodes', 'sources'].includes(key) && item && typeof item === 'object') {
      result[key] = diagnosticCounts(item)
    } else if (typeof item === 'number' && [
      'count', 'total', 'processed', 'completed', 'pending', 'blocked', 'failed', 'skipped', 'remaining',
      'candidates', 'findings', 'sources', 'threads', 'mails', 'attachments', 'reviewed', 'matched',
      'node_count', 'event_count', 'source_count', 'result_count', 'attempt_count', 'retry_count',
      'duration_ms', 'elapsed_ms', 'latency_ms', 'input_tokens', 'output_tokens', 'total_tokens',
      'prompt_tokens', 'completion_tokens', 'cached_input_tokens', 'reasoning_tokens',
      'cost', 'cost_usd', 'cost_micros', 'amount_micros',
    ].includes(key)) result[key] = item
  }
  return result
}

export function diagnosticError(value: unknown) {
  if (!value) return null
  const error = value as Record<string, unknown>
  const code = error.code ?? error.error_code ?? error.kind
  return { code: typeof code === 'string' && /^[a-zA-Z0-9_.:-]+$/.test(code) ? code : 'ERROR' }
}

export function diagnosticEvent(event: object) {
  return {
    ...diagnosticFields(event, ['id', 'run_id', 'node_id', 'sequence', 'event_type', 'category',
      'phase', 'status', 'created_at']),
    coverage: diagnosticCounts((event as { coverage?: unknown }).coverage),
    content_restricted: true,
  }
}

export function runDiagnostics(run: {
  metrics?: unknown
  coverage?: unknown
  events?: object[]
  nodes?: Array<{ metrics?: unknown; error?: unknown }>
}, error?: unknown) {
  return {
    ...diagnosticFields(run, ['id', 'trace_id', 'capability_id', 'capability_version', 'adapter_key',
      'adapter_version', 'status', 'mode', 'created_at', 'updated_at', 'started_at', 'completed_at',
      'semantic_progress_at', 'cancel_requested_at', 'cancelled_at', 'deadline_at', 'operation_deadline_at',
      'last_checkpoint_at', 'coverage_goal', 'coverage_status', 'control_version', 'can_change_coverage_goal',
      'provider_usage', 'source_review', 'execution_strategy']),
    content_restricted: true,
    error: diagnosticError(error),
    status_message: null,
    metrics: diagnosticCounts(run.metrics),
    coverage: diagnosticCounts(run.coverage),
    ...(run.events && { events: run.events.map(diagnosticEvent) }),
    ...(run.nodes && { nodes: run.nodes.map(node => ({
      ...diagnosticFields(node, ['id', 'parent_node_id', 'node_type', 'execution_pool', 'status',
        'required', 'priority', 'attempt', 'max_attempts', 'consecutive_no_progress_slices',
        'dispatched_at', 'started_at', 'finished_at']),
      metrics: diagnosticCounts(node.metrics),
      error: diagnosticError(node.error),
    })) }),
  }
}

export type RuntimeAccess = { wholeSession: boolean; readableRuns: Set<string> }

export function runtimeRun(run: { id: string; error_json?: unknown }, access: RuntimeAccess | null) {
  if (!access || access.readableRuns.has(run.id)) return run
  return {
    ...diagnosticFields(run, ['id', 'session_id', 'tenant_id', 'run_type', 'execution_mode', 'agent_loop_version',
      'decision_state_before', 'decision_state_after', 'stop_reason', 'model_id', 'cumulative_prompt_tokens',
      'cumulative_completion_tokens', 'executed_action_count', 'started_at', 'finished_at', 'created_at', 'updated_at']),
    error_json: diagnosticError(run.error_json),
    content_restricted: true,
  }
}

export function runtimeStep(step: { run_id: string | null; error_json?: unknown }, access: RuntimeAccess | null) {
  if (!access || (step.run_id && access.readableRuns.has(step.run_id))) return step
  return {
    ...diagnosticFields(step, ['id', 'session_id', 'tenant_id', 'run_id', 'step_index', 'tool_key', 'handler_kind',
      'status', 'result_status', 'latency_ms', 'token_usage_input', 'token_usage_output', 'attempt',
      'started_at', 'completed_at', 'created_at']),
    error_json: diagnosticError(step.error_json),
    content_restricted: true,
  }
}
