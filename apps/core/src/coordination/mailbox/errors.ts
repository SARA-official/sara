export type MailboxFoundationErrorCode =
  | 'INVALID_INPUT'
  | 'SUBPROCESS_PROHIBITED'
  | 'EMPLOYEE_INELIGIBLE'
  | 'RELATED_OBJECT_FORBIDDEN'
  | 'REPLY_CORRELATION_INVALID'
  | 'IDEMPOTENCY_CONFLICT'
  | 'INVALID_STATE_TRANSITION'

export class MailboxFoundationError extends Error {
  constructor(
    readonly code: MailboxFoundationErrorCode,
    message: string
  ) {
    super(message)
    this.name = 'MailboxFoundationError'
  }
}
