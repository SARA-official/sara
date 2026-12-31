import type { EmailSemanticSourceFamily } from './EmailSemanticSourceContracts'

export const EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_ID_BY_FAMILY = Object.freeze({
  email_message: 'atomic-units.email-message-extraction',
  email_thread: 'atomic-units.email-thread-extraction',
  email_attachment: 'atomic-units.email-attachment-visual',
}) satisfies Readonly<Record<EmailSemanticSourceFamily, string>>

export const EMAIL_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION = '1.0.0' as const

export const EMAIL_MESSAGE_ATOMIC_UNIT_MATERIALIZATION_PROFILE =
  'email-message-materialization.v1' as const
export const EMAIL_THREAD_ATOMIC_UNIT_MATERIALIZATION_PROFILE =
  'email-thread-materialization.v1' as const
export const EMAIL_ATTACHMENT_ATOMIC_UNIT_MATERIALIZATION_PROFILE =
  'email-attachment-materialization.v1' as const
export const EMAIL_ATOMIC_UNIT_MATERIALIZATION_PROFILE_BY_FAMILY = Object.freeze({
  email_message: EMAIL_MESSAGE_ATOMIC_UNIT_MATERIALIZATION_PROFILE,
  email_thread: EMAIL_THREAD_ATOMIC_UNIT_MATERIALIZATION_PROFILE,
  email_attachment: EMAIL_ATTACHMENT_ATOMIC_UNIT_MATERIALIZATION_PROFILE,
}) satisfies Readonly<Record<EmailSemanticSourceFamily, string>>

/**
 * v2 (quality wave 2): the prompt now harvests the shared person.* human-knowledge vocabulary
 * alongside the eight work-state labels, and the envelope moved from one proposal per call to a
 * bounded multi-proposal shape with a per-proposal basis_index (owner decisions
 *). Prompt identity is generation
 * identity, so the bump moves EMAIL_ATOMIC_UNIT_PROCESSING_REVISION and re-admits every email
 * source under fresh idempotency keys.
 *
 * v3 (owner decision): a `thread` subject selection
 * now also returns the named non-participant in `subject_selection.subject_name`, and every
 * person.* candidate carries the about-subject as a `person_subject.v1` qualifier. The extraction
 * OUTPUT changed, so the same rule applies: this bump moves the processing revision and re-admits
 * every email source. That re-harvest is the intended cost - without it the existing 155 person
 * units stay unmarked and keep rendering exactly where they render today.
 *
 * v4: full prepared source input, no importance/proposal-count selection, and explicit
 * unsupported-statement outcomes. Existing call budgets remain; this revision does not widen
 * source admission or authorize live reprocessing.
 *
 * v5: every message subject is a canonical structured-field evidence basis, bound into both
 * message and thread source generations. Body coordinates remain unchanged.
 *
 * v6 (owner E10 B): authentication credentials produce source-mail references, without
 * copying credential values into extracted statements or other output fields.
 */
/** v11 mail / v10 thread: project and document facts and event dates. */
export const EMAIL_ATOMIC_UNIT_EXTRACTION_PROMPT_VERSION_BY_FAMILY = Object.freeze({
  email_message: 'email-message-extraction.v11',
  email_thread: 'email-thread-extraction.v10',
})

/**
 * Provider output-token budget per model-extraction family. Part of the processing-revision hash:
 * a truncated envelope and a complete one are different generations of the same source, so a
 * budget change deliberately re-admits every email source.
 *
 * History: 6,000 for the single-proposal v1 prompt was measured, not guessed (ledger issues
 * 0803/0806, calibration of 2026-09-01): deepseek-v4-flash spends its reasoning tokens INSIDE
 * this budget and emits the envelope only afterwards, so a cap the reasoning exhausts returns
 * EMPTY content (observed: reasoning_tokens == output_tokens == cap at both 1,200 and 2,400, 18
 * of 27 drain runs). At an 8,000-token probe cap, completed v1 extractions needed 460-3,665
 * total tokens; 6,000 was ~1.6x that maximum.
 *
 * Re-measured 2026-09-02 for the multi-proposal v2 prompt on live
 * waiver-scope mails — FOURTH instance of the reasoning-starvation class (0803/0806 email v1,
 * 0813 wiki writer): at a 10,000 probe cap the model exhausted the whole budget on reasoning
 * with EMPTY content on 3 of 5 mails (reasoning_tokens == output_tokens == cap). At a 32,000
 * probe the same mail completed at 21,927 output tokens (21,736 reasoning + 191 content,
 * 174 s) — the same magnitude the calibrated wiki writer measured (21,862). 32,000 is ~1.46x
 * that maximum and the largest value proven accepted by the provider in a live call; a mail
 * whose reasoning wants more settles as an explained abstention and is retried by a later
 * generation. email_thread cannot take 2x headroom beyond the proven provider maximum, so both
 * families share the cap.
 */
export const EMAIL_ATOMIC_UNIT_EXTRACTION_MAX_OUTPUT_TOKENS_BY_FAMILY = Object.freeze({
  email_message: 32_000,
  email_thread: 32_000,
})

export const EMAIL_ATOMIC_UNIT_IDEMPOTENCY_PREFIX = 'email-semantic-materialization:' as const
