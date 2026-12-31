import { describe, expect, it } from 'vitest'
import type { CoreEngineResult } from '../coreengine'
import { OperationError } from '../utils/errors'
import { getTaskDeleteHttpFailure } from './taskDeleteHttpContract'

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
      mutation_count: 1,
    },
    system_actions: [],
    links: [],
    errors: [],
    trace_id: 'trace-test',
  }
}

describe('task delete HTTP contract', () => {
  it('allows 204 only when CoreEngine executed a delete mutation', () => {
    expect(getTaskDeleteHttpFailure(baseResult())).toBeNull()
  })

  it('maps denied no-op deletes to a non-2xx policy error', () => {
    const result = baseResult()
    result.status = 'denied'
    result.execution = { status: 'noop', mutation_count: 0 }
    result.errors = [
      {
        code: 'LANE_POLICY_BLOCKED',
        message:
          'Destructive execution is blocked while hat autonomy level is Manual Only. Complete mandate profile first.',
      },
    ]

    expect(getTaskDeleteHttpFailure(result)).toEqual({
      statusCode: 403,
      body: {
        error: {
          code: 'LANE_POLICY_BLOCKED',
          message:
            'Destructive execution is blocked while hat autonomy level is Manual Only. Complete mandate profile first.',
        },
        trace_id: 'trace-test',
      },
    })
  })

  it('rejects zero-mutation success results so optimistic UI cannot hide undeleted tasks', () => {
    const result = baseResult()
    result.execution = { status: 'executed', mutation_count: 0 }

    expect(getTaskDeleteHttpFailure(result)).toEqual({
      statusCode: 409,
      body: {
        error: {
          code: 'DELETE_NOT_EXECUTED',
          message: 'Task delete did not execute',
        },
        trace_id: 'trace-test',
      },
    })
  })

  it('preserves wrapped OperationError codes for route-level status mapping', () => {
    const result = baseResult()
    result.status = 'failed'
    result.execution = { status: 'error', mutation_count: 0 }
    result.errors = [
      {
        code: 'EXECUTION_ERROR',
        message: 'Task not found',
        details: new OperationError('Task not found', 'NOT_FOUND'),
      },
    ]

    expect(getTaskDeleteHttpFailure(result)).toEqual({
      statusCode: 404,
      body: {
        error: {
          code: 'NOT_FOUND',
          message: 'Task not found',
        },
        trace_id: 'trace-test',
      },
    })
  })
})
