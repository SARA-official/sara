import type { CoreEngineResult } from '../coreengine'
import { OperationError } from '../utils/errors'

export type TaskDeleteHttpFailure = {
  statusCode: number
  body: {
    error: {
      message: string
      code: string
    }
    trace_id: string
  }
}

type OperationErrorLike = {
  message: string
  code: string
  statusCode?: number
}

function isObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object'
}

function getOperationErrorLike(result: CoreEngineResult): OperationErrorLike | null {
  const details = result.errors[0]?.details
  if (details instanceof OperationError) {
    return {
      message: details.message,
      code: details.code,
      statusCode: details.statusCode,
    }
  }
  if (!isObject(details)) return null
  if (typeof details.message !== 'string' || typeof details.code !== 'string') return null
  return {
    message: details.message,
    code: details.code,
    statusCode: typeof details.statusCode === 'number' ? details.statusCode : undefined,
  }
}

function getErrorPayload(result: CoreEngineResult): { message: string; code: string } {
  const operationError = getOperationErrorLike(result)
  if (operationError) {
    return {
      message: operationError.message,
      code: operationError.code,
    }
  }

  const firstError = result.errors[0]
  if (firstError) {
    return {
      message: firstError.message || 'Failed to delete task',
      code: firstError.code || 'DELETE_ERROR',
    }
  }

  return {
    message: 'Task delete did not execute',
    code: 'DELETE_NOT_EXECUTED',
  }
}

function getStatusCode(result: CoreEngineResult, errorCode: string): number {
  if (result.status === 'denied') return 403
  if (errorCode === 'NOT_FOUND') return 404
  if (errorCode === 'CONFLICT') return 409
  if (result.status === 'needs_input' || result.status === 'queued') return 409
  if (result.status === 'success' && result.execution.mutation_count < 1) return 409
  if (result.execution.status === 'noop' && result.errors.length === 0) return 409
  return 400
}

export function getTaskDeleteHttpFailure(result: CoreEngineResult): TaskDeleteHttpFailure | null {
  if (
    result.status === 'success' &&
    result.execution.status === 'executed' &&
    result.execution.mutation_count > 0
  ) {
    return null
  }

  const error = getErrorPayload(result)
  return {
    statusCode: getStatusCode(result, error.code),
    body: {
      error,
      trace_id: result.trace_id,
    },
  }
}
