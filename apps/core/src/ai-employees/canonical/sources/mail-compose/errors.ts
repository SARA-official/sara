export class MailComposeError extends Error {
  supporting_read_deadline?: boolean
  stage_timings_ms?: { admission_ms: number; context_ms: number; resolver_ms: number; writing_ms: number; checking_ms: number; rewriting_ms: number; total_ms: number }
  constructor(readonly code: string, message: string, readonly status = 422) { super(message) }
}
