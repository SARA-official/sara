import type {
  CoordinationFeatureGateState,
  CoordinationFeatureOperation,
  CoordinationFeatureOperationDecision,
} from './contracts'

export function evaluateCoordinationFeatureOperation(input: {
  readonly state: CoordinationFeatureGateState
  readonly operation: CoordinationFeatureOperation
}): CoordinationFeatureOperationDecision {
  if (input.operation === 'create') {
    return {
      gate: input.state.gate,
      operation: input.operation,
      allowed: input.state.creationEnabled,
      reason: input.state.creationEnabled ? 'CREATION_ENABLED' : 'CREATION_DISABLED',
    }
  }
  return {
    gate: input.state.gate,
    operation: input.operation,
    allowed: true,
    reason: 'DURABLE_LIFECYCLE_PRESERVED',
  }
}
