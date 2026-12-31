export interface LaneExecutionResult {
  success: boolean
  item_id: string
  error?: string
}

export class LaneExecutionFailedError extends Error {
  constructor(result: LaneExecutionResult) {
    super(result.error || `Lane executor failed for ${result.item_id}.`)
    this.name = 'LaneExecutionFailedError'
  }
}

/**
 * BullMQ marks a processor as completed when it resolves, regardless of a
 * payload-level `success` flag. Convert failed executor results into thrown
 * errors so queue retry and failure telemetry remain truthful.
 */
export function assertLaneExecutionSucceeded<T extends LaneExecutionResult>(result: T): T {
  if (!result.success) {
    throw new LaneExecutionFailedError(result)
  }
  return result
}
