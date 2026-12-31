import {
  subprocessDelegationEnvelopeSchema,
  type CancelSubprocessActionInput,
  type CancelSubprocessIntentInput,
  type SpawnSubprocessActionInput,
  type SpawnSubprocessIntentInput,
} from './contracts'

export function validateSpawnIntentActionCorrelation(input: {
  intent: SpawnSubprocessIntentInput
  action: SpawnSubprocessActionInput
}): void {
  const envelope = subprocessDelegationEnvelopeSchema.parse(input.intent.envelope)
  subprocessDelegationEnvelopeSchema.parse(input.action.envelope)

  if (
    input.intent.idempotencyKey !== input.action.idempotencyKey ||
    input.intent.idempotencyKey !== envelope.idempotency_key ||
    input.action.idempotencyKey !== input.action.envelope.idempotency_key
  ) {
    throw new Error('SUBPROCESS_IDEMPOTENCY_MISMATCH')
  }
  if (
    input.intent.correlationId !== input.action.correlationId ||
    input.intent.correlationId !== envelope.correlation_id ||
    input.action.correlationId !== input.action.envelope.correlation_id
  ) {
    throw new Error('SUBPROCESS_CORRELATION_MISMATCH')
  }
  if (JSON.stringify(input.intent.envelope) !== JSON.stringify(input.action.envelope)) {
    throw new Error('SUBPROCESS_STATE_CONFLICT: action must preserve the exact immutable envelope')
  }
}

export function validateCancelIntentActionCorrelation(input: {
  intent: CancelSubprocessIntentInput
  action: CancelSubprocessActionInput
}): void {
  if (input.intent.idempotencyKey !== input.action.idempotencyKey) {
    throw new Error('SUBPROCESS_IDEMPOTENCY_MISMATCH')
  }
  if (input.intent.correlationId !== input.action.correlationId) {
    throw new Error('SUBPROCESS_CORRELATION_MISMATCH')
  }
  const intentPayload = { ...input.intent, intent: undefined }
  const actionPayload = { ...input.action, type: undefined }
  if (JSON.stringify(intentPayload) !== JSON.stringify(actionPayload)) {
    throw new Error('SUBPROCESS_STATE_CONFLICT: cancel action must preserve the exact intent')
  }
}
