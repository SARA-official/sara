import {
  getPreparationLaneOperationalPolicy,
  resolvePreparationLane,
} from './PreparationLaneRegistry'

export type PreparedWorkErrorClass =
  | 'timeout'
  | 'rate_limit'
  | 'provider_5xx'
  | 'transient_io'
  | 'policy'
  | 'auth'
  | 'invalid_input'
  | 'unsupported'
  | 'unknown'

export interface PreparedWorkErrorClassification {
  errorClass: PreparedWorkErrorClass
  retryable: boolean
  retryAt: Date | null
  maxAttempts: number
  backoffSeconds: number | null
}

function errorCode(error: Record<string, unknown>): string {
  return `${String(error.code ?? '')} ${String(error.message ?? '')}`.toUpperCase()
}

export function classifyPreparedWorkError(input: {
  lane: string
  attempt: number
  error: Record<string, unknown>
  now?: Date
}): PreparedWorkErrorClassification {
  const lane = resolvePreparationLane(input.lane)
  if (!lane) {
    return {
      errorClass: 'unsupported',
      retryable: false,
      retryAt: null,
      maxAttempts: 1,
      backoffSeconds: null,
    }
  }
  const policy = getPreparationLaneOperationalPolicy(lane.id)
  const code = errorCode(input.error)
  let errorClass: PreparedWorkErrorClass = 'unknown'
  if (/TIMEOUT|TIMED OUT|ETIMEDOUT/.test(code)) errorClass = 'timeout'
  else if (/RATE|429|TOO MANY REQUESTS/.test(code)) errorClass = 'rate_limit'
  else if (/\b5\d\d\b|PROVIDER_5XX|UPSTREAM/.test(code)) errorClass = 'provider_5xx'
  else if (/ECONN|SOCKET|TRANSIENT|TEMPORARY|LEASE_EXPIRED/.test(code)) {
    errorClass = 'transient_io'
  } else if (/POLICY|NO_AI_USAGE|DELETED|CANCELLED/.test(code)) errorClass = 'policy'
  else if (/AUTH|401|403|CREDENTIAL|PERMISSION/.test(code)) errorClass = 'auth'
  else if (/INVALID|SCHEMA|MALFORMED|VALIDATION/.test(code)) errorClass = 'invalid_input'
  else if (/UNSUPPORTED|NOT_IMPLEMENTED/.test(code)) errorClass = 'unsupported'

  const explicitlyRetryable = policy.retry.retryableErrorClasses.includes(errorClass)
  const explicitlyPermanent = policy.retry.permanentErrorClasses.includes(errorClass)
  const attemptsRemain = input.attempt < policy.retry.maxAttempts
  const retryable =
    attemptsRemain && !explicitlyPermanent && (explicitlyRetryable || errorClass === 'unknown')
  if (!retryable) {
    return {
      errorClass,
      retryable: false,
      retryAt: null,
      maxAttempts: policy.retry.maxAttempts,
      backoffSeconds: null,
    }
  }

  const backoffSeconds = Math.min(
    policy.retry.baseDelaySeconds * 2 ** Math.max(0, input.attempt - 1),
    15 * 60
  )
  return {
    errorClass,
    retryable: true,
    retryAt: new Date((input.now ?? new Date()).getTime() + backoffSeconds * 1000),
    maxAttempts: policy.retry.maxAttempts,
    backoffSeconds,
  }
}
