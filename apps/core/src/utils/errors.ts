/**
 * Custom Error Classes
 *
 * Application-specific error types for better error handling
 */

export class OperationError extends Error {
  constructor(
    message: string,
    public code: string,
    public statusCode: number = 500,
    public params?: Record<string, string | number | boolean | null>
  ) {
    super(message)
    this.name = 'OperationError'
  }
}

export class ValidationError extends OperationError {
  constructor(message: string, field?: string) {
    super(message, 'VALIDATION_ERROR', 400)
    this.name = 'ValidationError'
  }
}

export class NotFoundError extends OperationError {
  constructor(resource: string) {
    super(`${resource} not found`, 'NOT_FOUND', 404)
    this.name = 'NotFoundError'
  }
}

export class ConflictError extends OperationError {
  constructor(message: string) {
    super(message, 'CONFLICT', 409)
    this.name = 'ConflictError'
  }
}

/**
 * ACT-09: thrown when an optimistic-concurrency write to automation_graph loses a race -- the
 * caller's expected graph_version no longer matches the stored row (or a row exists where the
 * caller expected none). The write is rejected outright, not merged or retried automatically; the
 * caller must reload the current graph and re-apply its change. See
 * apps/core/src/services/WorkflowBuilderService.ts (writeGraphWithOcc) for the writer side.
 */
export class WorkflowGraphStaleWriteError extends OperationError {
  constructor(
    message: string,
    public currentGraphVersion: number | null,
    public currentGraphHash: string | null
  ) {
    super(message, 'WORKFLOW_GRAPH_STALE_WRITE', 409)
    this.name = 'WorkflowGraphStaleWriteError'
  }
}
