import { describe, expect, it, vi } from 'vitest'
import { applyExecutionToolErrorContract, EXECUTION_TOOL_ERROR_TABLES, executionToolErrorDefinition } from './executionToolErrors'
import { executeCanonicalAgentTool } from './index'

function apply(tool: string, value: unknown) {
  return JSON.parse(applyExecutionToolErrorContract(tool, JSON.stringify(value)))
}

describe('execution result error contract', () => {
  it('renders all registered tool rows with an actionable envelope, never a bare-code message', () => {
    for (const [tool, rows] of Object.entries(EXECUTION_TOOL_ERROR_TABLES)) for (const row of rows) {
      const result = apply(tool, { status: 'rejected', error_code: row.code, message: row.code })
      expect(result, `${tool}:${row.code}`).toMatchObject({ schema: 'canonical_agent_tool_error.v1',
        error_code: row.code, message: row.message, what_went_wrong: row.what_went_wrong,
        corrective_action: row.corrective_action, retryable_by_agent: row.retry })
      expect(result.message).not.toBe(result.error_code)
      expect(result.status).toBe('rejected')
    }
  })

  it('preserves explicit safe corrections, exact retry examples and non-retryable denials', () => {
    const original = { error_code: 'POLICY_DENIED', message: 'Use only the exact current task context.',
      corrective_action: 'Refresh the exact task context; never infer WorkGate refs.',
      retryable_by_agent: true, planner_retryable: false, runtime_retryable: false,
      retry_tool: 'get_my_capabilities', retry_payload_example: { include_schemas: true },
      detected: { safe_details: { status: 'unavailable' } } }
    const result = apply('task_status_move', original)
    expect(result).toMatchObject({ ...original, retryable_by_agent: false })
  })

  it('selects the registered subtype hint while retaining public error code and diagnostics', () => {
    const result = apply('connected_system_read', { error_code: 'UPSTREAM_ERROR', message: 'UPSTREAM_ERROR',
      detected: { broker_error_code: 'PROVIDER_AUTH_REJECTED', provider: 'tenant-provider' } })
    expect(result.error_code).toBe('UPSTREAM_ERROR')
    expect(result.corrective_action).toBe(executionToolErrorDefinition('connected_system_read', 'PROVIDER_AUTH_REJECTED')!.corrective_action)
    expect(result.detected).toMatchObject({ broker_error_code: 'PROVIDER_AUTH_REJECTED', provider: 'tenant-provider' })
  })

  it('preserves legacy status-error retry semantics and lower-case provider names', () => {
    const result = apply('web_search', { status: 'error', code: 'provider_key_issue', message: 'provider_key_issue', retryable: true })
    expect(result).toMatchObject({ error_code: 'provider_key_issue', status: 'error', runtime_retryable: true })
    expect(result.message).not.toBe('provider_key_issue')
    expect(result.corrective_action).toBe(executionToolErrorDefinition('web_search', 'provider_key_issue')!.corrective_action)
  })

  it('replaces a known coded throw message with its contract without losing the qualified cause', () => {
    const code = 'RUNTIME_WAIT_TASK_DUE_WAKE_NOT_READY:already_consumed'
    const result = apply('task_wait', { error_code: 'EXECUTION_ERROR', message: code })
    expect(result.message).not.toBe(code)
    expect(result.detected.source_error_code).toBe(code)
    expect(result.corrective_action).toBe(executionToolErrorDefinition('task_wait', code)!.corrective_action)
  })

  it('keeps unknown dependency failures explicit and non-retryable instead of inventing a recovery', () => {
    const result = apply('task_create', { status: 'unconfirmed', error_code: 'NEW_PROVIDER_FAILURE', message: 'NEW_PROVIDER_FAILURE' })
    expect(result).toMatchObject({ error_code: 'NEW_PROVIDER_FAILURE', status: 'unconfirmed', retryable_by_agent: false })
    expect(result.message).not.toBe(result.error_code)
    expect(result.what_went_wrong).toContain('not described')
  })

  it('envelopes nested execution failures while retaining partial successful results and all business data', () => {
    const record = { id: 'invoice', error_code: 'business_label', message: 'business_label' }
    const original = { status: 'partial', records: [record], data: { errors: [record] },
      results: [{ status: 'success', records: [record] }, { status: 'error', code: 'UPSTREAM_TIMEOUT', message: 'UPSTREAM_TIMEOUT' }],
      errors: [{ code: 'NOT_FOUND', message: 'NOT_FOUND' }] }
    const result = apply('workspace_read', original)
    expect(result.status).toBe('partial')
    expect(result.records).toEqual(original.records)
    expect(result.data).toEqual(original.data)
    expect(result.results[0]).toEqual(original.results[0])
    expect(result.results[1].message).not.toBe(result.results[1].error_code)
    expect(result.errors[0]).toMatchObject({ schema: 'canonical_agent_tool_error.v1', error_code: 'NOT_FOUND' })
  })

  it('preserves successful and unknown non-error payloads byte for byte', () => {
    for (const raw of ['plain text', 'null', '[]', '{"status":"success","result":{"error_code":"A","message":"A"}}', '{ "status": "success", "records": [{"error_code":"A","message":"A"}], "results": [{"error_code":"A","message":"A"}] }']) {
      expect(applyExecutionToolErrorContract('workspace_read', raw)).toBe(raw)
    }
  })

  it('normalizes early denied admission in the real canonical entry without handler effects', async () => {
    const selectFrom = vi.fn(() => { throw new Error('Unexpected database access') })
    const result = JSON.parse(await executeCanonicalAgentTool({ toolName: 'memory_commit', payload: { entries: [] },
      tenantId: '11111111-1111-4111-8111-111111111111', agentId: 'agent' }, { selectFrom } as any))
    expect(result).toMatchObject({ schema: 'canonical_agent_tool_error.v1', status: 'rejected',
      error_code: 'POLICY_DENIED', outcome: 'rejected', reason: 'not_offered', retryable_by_agent: false })
    expect(result.corrective_action).toBeTruthy()
    expect(selectFrom).not.toHaveBeenCalled()
  })

  it('uses the same entry for a successful permitted calculation and a schema rejection, with no database access', async () => {
    const selectFrom = vi.fn(() => { throw new Error('Unexpected database access') })
    const input = { toolName: 'calculate' as const, payload: { operation: 'arithmetic', expression: '2+3' },
      tenantId: '11111111-1111-4111-8111-111111111111', agentId: 'agent' }
    const success = JSON.parse(await executeCanonicalAgentTool(input, { selectFrom } as any))
    expect(success).not.toHaveProperty('error_code')
    const denied = JSON.parse(await executeCanonicalAgentTool({ ...input, payload: { operation: 'arithmetic' } }, { selectFrom } as any))
    expect(denied).toMatchObject({ schema: 'canonical_agent_tool_error.v1', error_code: 'SCHEMA_VALIDATION_FAILED' })
    expect(denied.message).not.toBe(denied.error_code)
    expect(selectFrom).not.toHaveBeenCalled()
  })
})
