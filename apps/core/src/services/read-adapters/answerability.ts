/**
 * Contract-relative answerability: can this read establish the answer the caller asked for?
 *
 * The question this exists to stop being answered wrongly: "when did X last write?" was returned
 * from a pool ordered by term frequency, and the correct message sat at rank 89 of 41 examined. The
 * read was not incomplete -- it was complete over the wrong dimension. A pool ordered by A cannot
 * establish an extremum over B, however many rows it examined and however confident the prose. So
 * completeness alone is not the test; the test is whether the shape that ran orders or aggregates
 * by the dimension the contract asks about.
 *
 * Computed in exactly one place. A second site that also decides a tri-state is how a tri-state
 * becomes a relabeling: two callers drift, both keep returning a verdict, and the word AUTHORITATIVE
 * stops meaning anything. Adapters supply what they ran and what they covered; this decides.
 *
 * It does not re-route. The model chose the contract and the filters, the platform executed exactly
 * that and reports what the result can carry. Nothing here changes the query, picks a different
 * shape, or overrides the caller.
 */

/** The owner's answer-contract vocabulary, verbatim. No invented values. */
export const ANSWER_CONTRACTS = [
  'fact',
  'list',
  'aggregate',
  'relationship',
  'verify',
  'explain',
  'research',
] as const

export type AnswerContract = (typeof ANSWER_CONTRACTS)[number]

export type Answerability = 'AUTHORITATIVE' | 'USEFUL_PARTIAL' | 'INSUFFICIENT'

/** Measured source coverage; independent of whether a requested fact was answered. */
export type ReadCoverageStatus = 'complete' | 'partial' | 'unknown'

/**
 * What a query shape can structurally establish. Declared once per shape, by the code that runs it.
 *
 * - `temporal_scan`: walks its own predicate in time order. Its first row is the extremum of the
 *   filtered population, not the best-scoring member of a sample, so it settles `fact` even when
 *   more rows remain behind the window.
 * - `rank_pool`: a bounded pool ordered by relevance. Serves interpretive work and nothing else.
 *   It can never be authoritative, because "the highest-ranked row in the pool" is not a claim
 *   about the population.
 * - `direct_lookup`: one record addressed by a stable ref. The population is that record.
 * - `enumeration`: the complete population of a small closed set, in no meaningful order.
 * - `aggregate`: a true count or total over the filtered set.
 */
export type ReadShapeKind =
  | 'temporal_scan'
  | 'rank_pool'
  | 'direct_lookup'
  | 'enumeration'
  | 'aggregate'
  /** A bounded page whose ordering and continuation are explicit, not a full population by default. */
  | 'query_page'
  /** No shape ran, because none can serve the contract. A declared gap, not a failed read. */
  | 'unserved'

/**
 * Executed shape to what it can establish.
 *
 * An unrecognised shape resolves to INSUFFICIENT rather than to a default. A shape whose properties
 * nobody declared is a shape nobody reviewed, and guessing on its behalf is how an unreviewed query
 * comes to carry an authoritative verdict.
 */
export const READ_SHAPE_KINDS: Readonly<Record<string, ReadShapeKind>> = Object.freeze({
  'email.sender_recency': 'temporal_scan',
  // Same authorized keyset scan, with each selector's exact sender/recipient role retained.
  'email.participant_recency': 'temporal_scan',
  'email.participant_open_threads': 'temporal_scan',
  'email.contact_sent_recency': 'temporal_scan',
  'email.mailbox_recency': 'temporal_scan',
  'email.draft_recency': 'temporal_scan',
  'email.waiting_on_me': 'temporal_scan',
  'email.participant_thread_recency': 'temporal_scan',
  'email.ranked_search': 'rank_pool',
  'email.text_search': 'query_page',
  'email.ranked_search_unavailable': 'unserved',
  // One message named by its own ref, read in full up to the disclosed cut: the same kind as the
  // calendar's event detail, and the reason a fact or verify contract can stand on one record.
  'email.message_detail': 'direct_lookup',
  // One selected authorized thread; byte windows and continuation describe any unread content.
  'email.thread_conversation': 'direct_lookup',
  'calendar.next_n': 'temporal_scan',
  'calendar.range_search': 'temporal_scan',
  'calendar.event_detail': 'direct_lookup',
  'calendar.calendars': 'enumeration',
  'email.aggregate_unavailable': 'unserved',
  // The person book is one small closed set (131 rows, counted 2026-08-26), and every contact shape
  // reads it whole before it returns a window. That is what an enumeration is: the population was
  // examined, so "there is no contact named X" is a fact about the book and not about the window.
  'contact.list': 'enumeration',
  'contact.by_email': 'enumeration',
  'contact.detail': 'direct_lookup',
  'contact.open_and_new': 'direct_lookup',
  'contact.relationship_unavailable': 'unserved',
  'contact.interpretive_unavailable': 'unserved',
  'contact.aggregate_unavailable': 'unserved',
  'task.due_scan': 'temporal_scan',
  /*
   * A bounded ordered scan that reports its own exhaustion, structurally identical to
   * `email.sender_recency` — not `enumeration`, whose contract here is a COMPLETE population. Under
   * `verify` the rule takes an enumeration as complete unconditionally, and this shape stops at its
   * cap, so declaring it one would turn a truncated window into an authoritative denial. The design
   * doc's word "enumeration" names what the shape is for; this names what it can establish.
   */
  'task.open_enumeration': 'temporal_scan',
  'task.recent_activity': 'temporal_scan',
  'task.direct_lookup': 'direct_lookup',
  'note.recency': 'temporal_scan',
  'note.literal_search': 'query_page',
  'note.direct_lookup': 'direct_lookup',
  'document.recency': 'temporal_scan',
  /*
   * Named `enumeration` for what it OFFERS -- a bounded walk with a continuation token -- and
   * declared `temporal_scan` for what it IS. The two are not the same claim and the difference is
   * load-bearing: `enumeration` here means the complete population of a small closed set, and it
   * reaches AUTHORITATIVE on a `verify` contract whatever the coverage says. A keyset page over
   * 1,220 documents ordered by `created_at DESC` is not that population; it is a scan walking its
   * own predicate in time order, which is exactly `temporal_scan`. Declaring it the other way would
   * hand an unearned "and there are no others" to a page that stopped at its own LIMIT.
   */
  'document.enumeration': 'temporal_scan',
  'document.direct_lookup': 'direct_lookup',
  // The initiative book and the company book are small closed sets (7 rows each, counted
  // 2026-08-28) that their overview and list shapes read to the end of the predicate under a
  // ceiling of 50 with a probe row. That is what an enumeration is: the population was examined, so
  // "there is no such initiative" is a fact about the book and not about the window.
  'initiative.overview': 'enumeration',
  'initiative.detail': 'direct_lookup',
  'initiative.interpretive_unavailable': 'unserved',
  'company.list': 'enumeration',
  'company.detail': 'direct_lookup',
  'company.interpretive_unavailable': 'unserved',
  'company.relationship_unavailable': 'unserved',
  // Chat history. The thread list walks `updated_at DESC` under the actor gate, so its first row is
  // the extremum of the user's own conversations rather than the best-scoring member of a sample.
  // The transcript addresses one conversation by its own reference; the messages inside it are that
  // record's content, and a page that stopped short says so through `has_more`.
  'chat.thread_recency': 'temporal_scan',
  'chat.topic_search': 'rank_pool',
  'chat.transcript': 'direct_lookup',
  'chat.run_summary': 'direct_lookup',
  // One exact COUNT over the transcript's conversation-message predicate, under the same locked
  // owner-visible thread revision. It returns the count, not a transcript page.
  'chat.transcript_count': 'aggregate',
  'chat.topic_search_unavailable': 'unserved',
  'chat.aggregate_unavailable': 'unserved',
  // Product Help is a generated, closed global catalogue. Search examines the complete catalogue
  // before returning its bounded window; detail and route context each resolve one stable article.
  'product_help.search': 'enumeration',
  'product_help.detail': 'direct_lookup',
  'product_help.for_route': 'direct_lookup',
  // Recorded knowledge. One subject's wiki page, addressed by its own reference or by a name the
  // server resolved to exactly one person: the population is that page, which is what a direct
  // lookup is. Historical cross-subject search serves dated summaries as a query page;
  // no counting shape has been reviewed, so aggregate remains a declared gap.
  // `knowledge.disabled` is the third: the rollout cell refuses before any query runs, and "not
  // switched on" and "nothing recorded" are opposite answers.
  'knowledge.object_page': 'direct_lookup',
  'knowledge.atomic_unit': 'direct_lookup',
  'knowledge.exact_subject': 'query_page',
  // Stored assertions for the authenticated actor, with explicit admission gaps and continuation.
  'knowledge.about_me': 'query_page',
  'knowledge.historical_search': 'query_page',
  'knowledge.atomic_search': 'query_page',
  'knowledge.historical_record': 'direct_lookup',
  'knowledge.atomic_record': 'direct_lookup',
  'knowledge.search_unavailable': 'unserved',
  'knowledge.aggregate_unavailable': 'unserved',
  'knowledge.disabled': 'unserved',
  // Activity Intelligence. `recents` and `daily_metrics` are ordered by the same temporal dimension
  // a fact/list question asks about (most recently opened, most recent day), so their first row
  // settles an extremum the way `chat.thread_recency` and `document.recency` do. `object_behavior`
  // and `task_support` each address one record by its own stable reference -- a computed profile
  // row or one task -- read whole.
  'activity.recents': 'temporal_scan',
  'activity.daily_metrics': 'temporal_scan',
  'activity.object_behavior': 'direct_lookup',
  'activity.task_support': 'direct_lookup',
  // Activity rows are recorded counters, not evidence to interpret and not a relationship graph, and
  // no counting shape has been reviewed over them: the same declared-gap treatment company gives its
  // own recorded facts.
  'activity.interpretive_unavailable': 'unserved',
  'activity.aggregate_unavailable': 'unserved',
  // Both the visible-Board directory and record query use explicit, potentially continuable pages.
  // A cursor page is only one window even when it happens to be the final page.
  'lagebild.overview': 'direct_lookup',
  'current_state.changes': 'temporal_scan',
  'current_state.changes_digest': 'temporal_scan',
  'current_state.news': 'temporal_scan',
  'current_state.open_and_new': 'direct_lookup',
  'my_background_work.actions': 'temporal_scan',
  'my_background_work.objects': 'query_page',
  'my_background_work.detail': 'direct_lookup',
  'my_background_work.topics': 'query_page',
  'my_background_work.topic_detail': 'direct_lookup',
  'my_background_work.messages': 'temporal_scan',
  'my_background_work.reports': 'enumeration',
  'my_background_work.status': 'direct_lookup',
  'my_background_work.stops': 'enumeration',
  'my_background_work.responsibility': 'enumeration',
  'routine.list': 'query_page',
  'routine.detail': 'direct_lookup',
  'board.list': 'query_page',
  'board.schema': 'query_page',
  'board.query_page': 'query_page',
})

export interface AnswerabilityCoverage {
  /** Rows matched the predicate beyond the returned window. */
  has_more: boolean
  /** The scan reached the end of its own predicate, so the returned set IS the filtered population. */
  predicate_exhausted: boolean
  /** Whether an empty result may be stated as "there is none". */
  negative_claims_allowed: boolean
  returned_count: number
  /**
   * Whether this shape hands back a token the request schema can carry into the next call.
   *
   * Read by exactly one directive, and it is there because that directive told seven domains to
   * "continue through the window" over a surface where two of nine could (doc 53B point 12). Advice
   * the caller cannot act on is worse than no advice: it spends the one line that is read first on a
   * door that is not there. Optional, and false when absent, so a caller that does not know stays on
   * the honest half of the sentence.
   */
  continuation_supported?: boolean
  /**
   * Whether a result read out of a DERIVED view is in sync with the source it derives from.
   *
   * Some reads do not touch the source rows at all: they serve a materialisation — a projection, a
   * rendering, a cache — that was built from those rows at some earlier moment. When that
   * materialisation is behind, every row in it is still a real row and none of them is necessarily
   * the current one, and no other field on this envelope can say so: `has_more` is about the window,
   * `predicate_exhausted` about the scan, and both are true of a view that is perfectly complete and
   * six hours out of date.
   *
   * Optional, and absent means "this read is not a derived view" — every shape that reads its own
   * tables leaves it unset and is decided exactly as before. Present and `false` can only LOWER a
   * verdict, never raise one: a stale view may still be useful, and it is never the last word.
   */
  derived_view_current?: boolean
}

export interface AnswerabilityResolution {
  outcome: 'unambiguous' | 'ambiguous' | 'unresolved'
  alternatives_count: number
}

export interface AnswerabilityVerdict {
  answerability: Answerability
  /** Stable, machine-readable reason. The prose may be reworded; this may not. */
  reason_code: string
  /**
   * Under INSUFFICIENT this is the FIRST line of the tool result, never a footer.
   *
   * The weak fast model is the test condition, not a compromise: a caveat below the data is a
   * caveat that gets skipped. It still decides -- nothing here overrules it -- but the platform's
   * message sits where it cannot be missed.
   */
  directive: string | null
}

/** Recovery choices belong to the model; this reports the actual failed search and its scope. */
export function emailSearchRecoveryDirective(input: {
  topicTerms: readonly string[]
  scope: Record<string, unknown>
  timedOut: boolean
  relevanceUnresolved?: boolean
  lexicalMiss?: boolean
}): string {
  const search = `${JSON.stringify(input.topicTerms)} in ${JSON.stringify(input.scope)}`
  const outcome = input.timedOut
    ? `Deadline exceeded for ${search}; the number of matches is unknown.`
    : input.lexicalMiss
      ? `0 word matches on this page for ${search}; it contains only semantically ranked candidates, which do not automatically establish the requested fact.`
      : input.relevanceUnresolved
      ? `The returned metadata does not establish a topic match for ${search}; the number of relevant matches is unknown.`
      : `0 matches for ${search}.`
  return `${outcome} Next: a person alone (participants, without a topic), different words or word starts, a time range, or semantic search — choose yourself; research is not a substitute. For a match, briefly state how you found it.${input.lexicalMiss && !input.timedOut ? ' Choose different topic_terms or word starts instead of repeating the same word search unchanged.' : ''}`
}

const INTERPRETIVE_CONTRACTS: ReadonlySet<AnswerContract> = new Set([
  'relationship',
  'explain',
  'research',
])

function verdict(
  answerability: Answerability,
  reason_code: string,
  directive: string | null = null
): AnswerabilityVerdict {
  return { answerability, reason_code, directive }
}

function insufficient(reason_code: string, directive: string): AnswerabilityVerdict {
  return verdict('INSUFFICIENT', reason_code, directive)
}

export interface AnswerabilityInput {
  answerContract: AnswerContract
  executedShape: string
  coverage: AnswerabilityCoverage
  /** Omitted when the shape resolved no identity, which is not the same as resolving none. */
  resolution?: AnswerabilityResolution
}

/** Report only the source scope actually measured; no query or semantic route is selected. */
export function computeReadCoverageStatus(input: AnswerabilityInput): ReadCoverageStatus {
  const kind = READ_SHAPE_KINDS[input.executedShape]
  if (
    !kind ||
    kind === 'unserved' ||
    (input.resolution && input.resolution.outcome !== 'unambiguous')
  ) {
    return 'unknown'
  }
  return kind !== 'rank_pool' &&
    input.coverage.predicate_exhausted &&
    !input.coverage.has_more &&
    input.coverage.derived_view_current !== false
    ? 'complete'
    : 'partial'
}

/**
 * The one rule, plus the one cap a derived view owes on top of it.
 *
 * The cap is applied here rather than inside `decide` so it cannot be reasoned about as a branch
 * somebody might take instead of the shape rules: it runs after them, it reads one field, and it can
 * only move a verdict down. A read that is not a derived view leaves the field unset and comes back
 * byte-identical, which is what makes this additive rather than a rewrite of every domain's verdict.
 */
export function computeAnswerability(input: AnswerabilityInput): AnswerabilityVerdict {
  const decided = decide(input)
  if (input.coverage.derived_view_current !== false) return decided
  if (decided.answerability !== 'AUTHORITATIVE') return decided
  return verdict(
    'USEFUL_PARTIAL',
    'derived_view_stale',
    // No directive: USEFUL_PARTIAL is not a refusal, and the domain's own limitations say what
    // moved and when the view was built. A second sentence here would speak over them.
    null
  )
}

function decide(input: AnswerabilityInput): AnswerabilityVerdict {
  const kind = READ_SHAPE_KINDS[input.executedShape]
  if (kind === 'unserved') {
    // Said in the first line, where it belongs. "Nothing is built for this" and "there is nothing
    // to find" are opposite answers, and the generic unknown-shape sentence says neither.
    return insufficient(
      'no_shape_serves_contract',
      'This read ran no query at all: no reviewed shape can serve the requested kind of answer here. Do not report this as an empty result - it is a gap in what can be read, and the honest reply says so.'
    )
  }
  if (!kind) {
    return insufficient(
      'unknown_executed_shape',
      `This read cannot establish the requested answer: the executed shape '${input.executedShape}' has no declared answerability properties, so what it covers is unknown. Do not state an answer from it.`
    )
  }

  // Identity first. Everything downstream is a statement about a person or a thread, so an
  // uncertain identity makes every one of those statements uncertain, whatever the coverage.
  if (input.resolution && input.resolution.outcome !== 'unambiguous') {
    return input.resolution.outcome === 'ambiguous'
      ? insufficient(
          'resolution_ambiguous',
          `This read cannot establish the requested answer: the name matched ${input.resolution.alternatives_count} people and this read will not pick one for you. Do not state an answer. Ask which of the listed people is meant, or supply the exact address.`
        )
      : insufficient(
          'resolution_unresolved',
          'This read cannot establish the requested answer: the name matched nobody with a known address, so nothing was read. Do not state an answer, and do not report this as "no messages" - it is "no such person here". Supply the exact address, or ask.'
        )
  }

  if (INTERPRETIVE_CONTRACTS.has(input.answerContract)) {
    // Ceiling, not a floor. Interpretive work over retrieved evidence is never the last word on the
    // population, so this contract does not reach AUTHORITATIVE from any shape.
    return verdict('USEFUL_PARTIAL', 'interpretive_contract_partial_ceiling')
  }

  if (input.answerContract === 'aggregate') {
    return kind === 'aggregate' && input.coverage.predicate_exhausted
      ? verdict('AUTHORITATIVE', 'true_count_over_filtered_set')
      : insufficient(
          'aggregate_without_count_shape',
          'This read cannot establish the requested answer: it examined a bounded set rather than counting the filtered population, and a partial count is not a count. Do not state a number.'
        )
  }

  // A direct lookup normally IS its population: one record, addressed by its own key, read whole.
  // When the record's own content did not fit the window, that stops being true — the reference
  // resolved, and what came back is part of the thing. Deliberately placed after the aggregate
  // branch so a partial count still refuses outright rather than softening to partial, and before
  // the rank-pool branch, which no direct lookup can reach. No shape that existed before chat can
  // produce this combination: calendar and contact detail reads return one whole record and set
  // has_more false, which the answerability tests pin.
  if (kind === 'direct_lookup' && input.coverage.has_more) {
    return verdict('USEFUL_PARTIAL', 'single_record_content_truncated')
  }

  /*
   * Reaching the end of a later page does not put the earlier pages back into this result.
   *
   * `has_more=false` answers only whether content remains AFTER the returned window. A direct
   * lookup can therefore have a non-empty terminal tail while still saying truthfully that this
   * result did not exhaust the addressed record. The existing predicate fact is the distinction:
   * every one-page detail adapter leaves it true, while a continuation tail sets it false. Ignoring
   * that fact turns characters 2001-2500 into an authoritative account of all 2500 characters.
   *
   * The non-empty guard preserves the stricter empty-lookup branches below: no record at all is
   * insufficient, not a useful fragment.
   */
  if (
    kind === 'direct_lookup' &&
    input.coverage.returned_count > 0 &&
    !input.coverage.predicate_exhausted
  ) {
    return verdict('USEFUL_PARTIAL', 'single_record_content_incomplete')
  }

  if (kind === 'rank_pool') {
    return insufficient(
      'dimension_mismatch_rank_pool',
      'This read cannot establish the requested answer: the candidates were ordered by how well they match the search words, not by the dimension the question asks about, so the first result is the best-matching row and not the answer. Do not state an answer from it. Ask for the shape that orders by that dimension.'
    )
  }

  if (kind === 'query_page') {
    if (input.answerContract === 'fact') {
      if (input.coverage.returned_count > 0) {
        return verdict(
          'USEFUL_PARTIAL',
          'query_page_sort_does_not_prove_question_dimension',
          'The requested query sort was applied, but this page alone does not prove that its sort field matches the dimension asked about or establishes a population-wide extremum. State only the returned record facts; do not claim that the first row is the overall answer.'
        )
      }
      return input.coverage.predicate_exhausted && input.coverage.negative_claims_allowed
        ? verdict('AUTHORITATIVE', 'authoritative_negative')
        : insufficient(
            'empty_without_negative_claim',
            'This page returned no records but does not cover the full filtered set. Do not state that there are none.'
          )
    }

    if (input.answerContract === 'list') {
      if (input.coverage.returned_count === 0 && !input.coverage.negative_claims_allowed) {
        return insufficient(
          'empty_without_negative_claim',
          'This page returned no records but cannot establish that the full filtered set is empty. Do not state that there are none.'
        )
      }
      return input.coverage.predicate_exhausted && !input.coverage.has_more
        ? verdict('AUTHORITATIVE', 'contract_dimension_ordering_complete_population')
        : verdict('USEFUL_PARTIAL', 'contract_dimension_ordering_incomplete_population')
    }

    if (input.answerContract === 'verify') {
      if (input.coverage.returned_count > 0) {
        return input.coverage.predicate_exhausted && !input.coverage.has_more
          ? verdict('AUTHORITATIVE', 'complete_population_scan')
          : verdict('USEFUL_PARTIAL', 'verify_confirmed_without_complete_coverage')
      }
      return input.coverage.predicate_exhausted && input.coverage.negative_claims_allowed
        ? verdict('AUTHORITATIVE', 'complete_population_scan')
        : insufficient(
            'verify_without_complete_coverage',
            'This page found no matching records but does not cover the full filtered set, so it can neither confirm nor deny. Continue with the returned Board cursor or narrow the filters; do not state that the claim is false.'
          )
    }
  }

  if (input.answerContract === 'fact') {
    // has_more is deliberately irrelevant here. The scan is ordered by the contract's own dimension,
    // so the extremum is settled by the first row; the rows behind the window are further from it,
    // not closer. This is the row that turns the anchor question from a wrong date into a right one.
    if (kind === 'temporal_scan' || kind === 'direct_lookup' || kind === 'enumeration') {
      return input.coverage.returned_count > 0
        ? verdict('AUTHORITATIVE', 'contract_dimension_ordering')
        : input.coverage.negative_claims_allowed
          ? verdict('AUTHORITATIVE', 'authoritative_negative')
          : insufficient(
              'empty_without_negative_claim',
              'This read returned nothing and cannot say whether that means there is nothing. Do not state that there is none.'
            )
    }
    return insufficient('dimension_mismatch', 'This read cannot establish the requested answer.')
  }

  if (input.answerContract === 'list') {
    /*
     * The empty guard runs BEFORE the direct_lookup shortcut, and the order is the whole point.
     *
     * An authoritative empty list IS the negative claim "there are none", so it needs the same
     * permission a negative claim needs. This guard used to sit at the bottom, below an
     * unconditional `single_record_population` for direct_lookup -- so the one shape most likely to
     * come back empty was also the one shape that could never reach the guard, and a lookup of a ref
     * that resolved to nothing would have been reported AUTHORITATIVE with zero records.
     *
     * `!has_more` keeps every other path byte-identical: a window that reports more rows behind it
     * and returned none is a contradiction no adapter produces, and it kept its USEFUL_PARTIAL
     * verdict below rather than being re-decided here as a side effect of this fix.
     */
    if (
      input.coverage.returned_count === 0 &&
      !input.coverage.negative_claims_allowed &&
      !input.coverage.has_more
    ) {
      return insufficient(
        'empty_without_negative_claim',
        'This read returned nothing and cannot say whether that means there is nothing. Do not state that the list is empty.'
      )
    }
    if (kind === 'direct_lookup') {
      return verdict('AUTHORITATIVE', 'single_record_population')
    }
    if (input.coverage.has_more) {
      return verdict('USEFUL_PARTIAL', 'contract_dimension_ordering_incomplete_population')
    }
    return verdict('AUTHORITATIVE', 'contract_dimension_ordering_complete_population')
  }

  // verify: a claim is confirmed or denied, and a denial is the hard half. Denying from a bounded
  // pool is the same error as answering an extremum from one.
  if (kind === 'direct_lookup' || kind === 'enumeration') {
    /*
     * The same empty guard the `list` branch already carries, for the same reason, on the one shape
     * whose emptiness is not a population.
     *
     * An enumeration that came back empty IS the population -- the whole book was read and nobody is
     * in it -- so "there is no contact named X" stands. A direct lookup that came back with nothing
     * is the opposite: there is no record to confirm or deny FROM, and reporting that as a complete
     * population scan lets "we have nothing recorded about that" be answered as "that did not
     * happen". Gated on `!negative_claims_allowed`, so a domain that has established its emptiness
     * as a fact about the world keeps the verdict it had; only a domain that says it cannot make
     * negative claims is held to that.
     */
    if (
      kind === 'direct_lookup' &&
      input.coverage.returned_count === 0 &&
      !input.coverage.negative_claims_allowed
    ) {
      return insufficient(
        'verify_without_record',
        'This read resolved the reference and found nothing recorded under it, and it is not allowed to state that as an absence. It can neither confirm nor deny. Do not say that this did not happen - say that nothing about it is recorded here.'
      )
    }
    return verdict('AUTHORITATIVE', 'complete_population_scan')
  }
  if (input.coverage.negative_claims_allowed) {
    return verdict('AUTHORITATIVE', 'predicate_exhausted_scan')
  }
  // A bounded window that came back with rows still holds those rows. It can confirm and it cannot
  // deny, and those are different halves of verify: refusing both would suppress evidence that is
  // already in hand, which is its own way of being wrong.
  return input.coverage.returned_count > 0
    ? verdict('USEFUL_PARTIAL', 'verify_confirmed_without_complete_coverage')
    : insufficient(
        'verify_without_complete_coverage',
        `This read examined a bounded window rather than the whole filtered set and found nothing in it, so it can neither confirm nor deny. Do not state that something did not happen. Narrow the filters until the set is complete${
          input.coverage.continuation_supported
            ? ', or continue through the window with the returned continuation token.'
            : '; this shape has no continuation token, so narrowing is the only way to the rest.'
        }`
      )
}
