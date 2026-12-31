export interface MailboxDeliveryRetryPolicy {
  readonly initialDelayMs: number
  readonly multiplier: number
  readonly maximumDelayMs: number
  readonly maximumAttempts: number
}

export const DEFAULT_MAILBOX_DELIVERY_RETRY_POLICY: MailboxDeliveryRetryPolicy = Object.freeze({
  initialDelayMs: 1_000,
  multiplier: 2,
  maximumDelayMs: 60_000,
  maximumAttempts: 8,
})

function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`MAILBOX_DELIVERY_CONTRACT_INVALID: ${label}`)
  }
  return value
}

export function resolveMailboxDeliveryRetryDelayMs(
  attempt: number,
  policy: MailboxDeliveryRetryPolicy = DEFAULT_MAILBOX_DELIVERY_RETRY_POLICY
): number {
  const normalizedAttempt = positiveInteger(attempt, 'attempt')
  const initialDelayMs = positiveInteger(policy.initialDelayMs, 'initialDelayMs')
  const maximumDelayMs = positiveInteger(policy.maximumDelayMs, 'maximumDelayMs')
  positiveInteger(policy.maximumAttempts, 'maximumAttempts')
  if (!Number.isFinite(policy.multiplier) || policy.multiplier < 1) {
    throw new Error('MAILBOX_DELIVERY_CONTRACT_INVALID: multiplier')
  }

  const delay = initialDelayMs * policy.multiplier ** Math.max(0, normalizedAttempt - 1)
  return Math.min(maximumDelayMs, Math.max(initialDelayMs, Math.floor(delay)))
}

export function mailboxDeliveryRetryExhausted(
  attempt: number,
  policy: MailboxDeliveryRetryPolicy = DEFAULT_MAILBOX_DELIVERY_RETRY_POLICY
): boolean {
  return (
    positiveInteger(attempt, 'attempt') >=
    positiveInteger(policy.maximumAttempts, 'maximumAttempts')
  )
}
