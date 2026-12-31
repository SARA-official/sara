/**
 * Bounds the email read surface and the email reader must agree on.
 *
 * A leaf on purpose: the model-facing schema caps topic terms and the retrieval gateway caps them
 * again, and if each owns its own literal the two will disagree the first time one moves. Neither
 * side should have to import the other to find out - the tool-disclosure layer depending on a
 * retrieval service, or the reverse, is a dependency that exists only to share a number.
 */
export const EMAIL_MAX_QUERY_TERMS = 6

/**
 * Declared mailbox-history window accepted by the canonical SARA email retrieval capability.
 *
 * This is deliberately separate from the result `count`: the former says how much source history
 * was searched per authorized mailbox, while the latter only budgets how many matching previews
 * are returned to the model. Neither boundary is defaulted or clamped at execution time.
 */
export const EMAIL_RETRIEVAL_MAILBOX_WINDOW_MIN = 100
export const EMAIL_RETRIEVAL_MAILBOX_WINDOW_MAX = 1_000

/**
 * The ceiling on the bounded "how many messages/threads actually match?" count.
 *
 * The direct email reads page with a `count + 1` probe row. The probe answers whether anything
 * remains; it does not answer how much, and publishing it as the remainder is what produced
 * `has_more: true` next to `omitted_count: 0` (doc 51 §3). This count answers the second question
 * without letting a mailbox read degenerate into a full scan: the inner `LIMIT` stops Postgres at
 * the ceiling, and the read discloses that the number is a floor when it gets there.
 *
 * Lower than the workspace ceiling on purpose. A mailbox is the largest table this surface touches
 * (18,998 messages in the owner tenant, measured 2026-08-30) and the exact size of a five-figure
 * remainder buys the model nothing that "more than 2,000" does not.
 */
export const EMAIL_COVERAGE_MATCH_CEILING = 2_000
