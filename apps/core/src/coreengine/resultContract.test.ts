import { describe, expect, it } from 'vitest'
import { deriveContractStatus, normalizeCoreEngineResult } from './resultContract'
import type { CoreEngineResult } from './types'

function baseResult(): CoreEngineResult {
  return {
    status: 'success',
    action_log_id: null,
    result_json: null,
    error_json: null,
    assistant_text: 'ok',
    gate: 'instant',
    plan: null,
    data: [],
    anchors: {
      last_email_thread_id: null,
      last_task_id: null,
      last_run_id: null,
      last_entity_refs: [],
    },
    schema_version: 'v-test',
    schema_hash: 'hash-test',
    execution: {
      status: 'executed',
      mutation_count: 0,
    },
    system_actions: [],
    links: [],
    errors: [],
    trace_id: 'trace-test',
  }
}

describe('coreengine result contract normalization', () => {
  it('maps executed response to success', () => {
    const result = baseResult()
    expect(deriveContractStatus(result)).toBe('success')
  })

  it('maps queued response to queued', () => {
    const result = baseResult()
    result.execution.status = 'queued'
    expect(deriveContractStatus(result)).toBe('queued')
  })

  it('maps lane-policy errors to denied', () => {
    const result = baseResult()
    result.execution.status = 'noop'
    result.errors = [{ code: 'LANE_POLICY_BLOCKED', message: 'blocked' }]
    expect(deriveContractStatus(result)).toBe('denied')
  })

  it('maps confirm/noop to needs_input', () => {
    const result = baseResult()
    result.execution.status = 'noop'
    result.gate = 'confirm'
    expect(deriveContractStatus(result)).toBe('needs_input')
  })

  it('maps an executed confirmed action to success while keeping confirm/noop at needs_input', () => {
    const executed = baseResult()
    executed.gate = 'confirm'
    executed.execution.mutation_count = 1
    expect(deriveContractStatus(executed)).toBe('success')
    expect(normalizeCoreEngineResult(executed).status).toBe('success')

    executed.execution.status = 'noop'
    executed.execution.mutation_count = 0
    expect(normalizeCoreEngineResult(executed).status).toBe('needs_input')
  })

  it('maps execution errors to failed unless denied code', () => {
    const result = baseResult()
    result.execution.status = 'error'
    result.errors = [{ code: 'EXECUTION_ERROR', message: 'failed' }]
    expect(deriveContractStatus(result)).toBe('failed')
  })

  it('attaches action_log_id and contract payload fields', () => {
    const normalized = normalizeCoreEngineResult(baseResult(), 'action-log-123')
    expect(normalized.action_log_id).toBe('action-log-123')
    expect(normalized.result_json).toBeTruthy()
    expect(normalized.error_json).toBeNull()
    expect(normalized.status).toBe('success')
  })
})
