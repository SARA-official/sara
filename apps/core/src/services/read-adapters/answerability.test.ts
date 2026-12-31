import { describe, expect, it } from 'vitest'
import { buildReadAdapterResult } from './ReadAdapter'

import {
  computeAnswerability,
  READ_SHAPE_KINDS,
  type AnswerabilityCoverage,
  type AnswerContract,
} from './answerability'

/** Shapes that actually ran a query. `unserved` is a declared gap and is asserted on its own. */
const EXECUTED_SHAPES = Object.entries(READ_SHAPE_KINDS)
  .filter(([, kind]) => kind !== 'unserved')
  .map(([shape]) => shape)

/**
 * The rule this file holds: **a read is authoritative when the shape that ran orders or aggregates
 * by the dimension the contract asks about — not when it examined a lot of rows.**
 *
 * The anchor case is the pair at the bottom of this file. "When did X last write?" through a ranked
 * pool must classify INSUFFICIENT even when the pool looks complete, and through the recency shape
 * must classify AUTHORITATIVE. If the first ever flips to a confident answer, the defect that put
 * the correct message at rank 89 of 41 examined has returned wearing a verdict.
 */

const complete: AnswerabilityCoverage = {
  has_more: false,
  predicate_exhausted: true,
  negative_claims_allowed: true,
  returned_count: 3,
}

const truncated: AnswerabilityCoverage = {
  has_more: true,
  predicate_exhausted: false,
  negative_claims_allowed: false,
  returned_count: 3,
}

const empty: AnswerabilityCoverage = {
  has_more: false,
  predicate_exhausted: true,
  negative_claims_allowed: true,
  returned_count: 0,
}

const verdictFor = (
  answerContract: AnswerContract,
  executedShape: string,
  coverage: AnswerabilityCoverage = complete,
  resolution?: { outcome: 'unambiguous' | 'ambiguous' | 'unresolved'; alternatives_count: number }
) => computeAnswerability({ answerContract, executedShape, coverage, resolution })

describe('answerability: the dimension decides, not the row count', () => {
  it('settles a fact from a scan ordered by the dimension the question asks about', () => {
    const result = verdictFor('fact', 'email.sender_recency', complete)
    expect(result.answerability).toBe('AUTHORITATIVE')
    expect(result.directive).toBeNull()
  })

  it('still settles that fact when rows remain behind the window', () => {
    // has_more is irrelevant to an extremum: the scan is ordered by the contract's own dimension,
    // so the rows behind the window are further from the answer, never closer.
    expect(verdictFor('fact', 'email.sender_recency', truncated).answerability).toBe(
      'AUTHORITATIVE'
    )
  })

  it('refuses a fact from a rank pool however complete the pool is', () => {
    const result = verdictFor('fact', 'email.ranked_search', complete)
    expect(result.answerability).toBe('INSUFFICIENT')
    expect(result.reason_code).toBe('dimension_mismatch_rank_pool')
    expect(result.directive).toContain('Do not state an answer')
  })

  it('refuses a list from a rank pool for the same reason', () => {
    expect(verdictFor('list', 'email.ranked_search').answerability).toBe('INSUFFICIENT')
  })
})

describe('answerability: identity comes before coverage', () => {
  it('refuses everything on an ambiguous name and says how many people matched', () => {
    const result = verdictFor('fact', 'email.sender_recency', complete, {
      outcome: 'ambiguous',
      alternatives_count: 2,
    })
    expect(result.answerability).toBe('INSUFFICIENT')
    expect(result.reason_code).toBe('resolution_ambiguous')
    expect(result.directive).toContain('matched 2 people')
  })

  it('does not let an unresolved name be reported as an absence of messages', () => {
    const result = verdictFor('fact', 'email.sender_recency', empty, {
      outcome: 'unresolved',
      alternatives_count: 0,
    })
    expect(result.answerability).toBe('INSUFFICIENT')
    expect(result.reason_code).toBe('resolution_unresolved')
    // The distinction that matters: "no such person here" is not "no messages from them".
    expect(result.directive).toContain('no such person here')
  })

  it('lets an unambiguous resolution through to the coverage rules', () => {
    expect(
      verdictFor('fact', 'email.sender_recency', complete, {
        outcome: 'unambiguous',
        alternatives_count: 0,
      }).answerability
    ).toBe('AUTHORITATIVE')
  })
})

describe('answerability: a list is bounded by its population, a verify by its coverage', () => {
  it('is authoritative for a complete list and partial for a truncated one', () => {
    expect(verdictFor('list', 'email.sender_recency', complete).answerability).toBe('AUTHORITATIVE')
    expect(verdictFor('list', 'email.sender_recency', truncated).answerability).toBe(
      'USEFUL_PARTIAL'
    )
  })

  it('denies a claim only when the scan exhausted its own predicate', () => {
    expect(verdictFor('verify', 'email.sender_recency', complete).answerability).toBe(
      'AUTHORITATIVE'
    )
    // A bounded window that came back with rows can confirm and cannot deny. Those are different
    // halves of verify, and the verdict keeps the half it can support rather than refusing both.
    const bounded = verdictFor('verify', 'email.sender_recency', truncated)
    expect(bounded.answerability).toBe('USEFUL_PARTIAL')
  })

  it('reads an empty exhausted scan as an authoritative negative, not as a failure', () => {
    const result = verdictFor('fact', 'email.sender_recency', empty)
    expect(result.answerability).toBe('AUTHORITATIVE')
    expect(result.reason_code).toBe('authoritative_negative')
  })

  it('will not turn an empty truncated scan into a negative', () => {
    const result = verdictFor('fact', 'email.sender_recency', {
      has_more: true,
      predicate_exhausted: false,
      negative_claims_allowed: false,
      returned_count: 0,
    })
    expect(result.answerability).toBe('INSUFFICIENT')
    expect(result.reason_code).toBe('empty_without_negative_claim')
  })
})

describe('answerability: a partial count is not a count', () => {
  it('refuses an aggregate from every executed shape that does not count', () => {
    const nonCountingShapes = Object.entries(READ_SHAPE_KINDS)
      .filter(([, kind]) => kind !== 'unserved' && kind !== 'aggregate')
      .map(([shape]) => shape)

    for (const shape of nonCountingShapes) {
      const result = verdictFor('aggregate', shape, complete)
      expect(result.answerability, `${shape} must not answer an aggregate`).toBe('INSUFFICIENT')
      expect(result.reason_code).toBe('aggregate_without_count_shape')
    }
  })

  it('authorizes the locked whole-transcript count only when its predicate is exhausted', () => {
    const countShapes = Object.entries(READ_SHAPE_KINDS)
      .filter(([, kind]) => kind === 'aggregate')
      .map(([shape]) => shape)

    expect(countShapes).toEqual(['chat.transcript_count'])
    expect(verdictFor('aggregate', 'chat.transcript_count', complete)).toEqual({
      answerability: 'AUTHORITATIVE',
      reason_code: 'true_count_over_filtered_set',
      directive: null,
    })
    expect(verdictFor('aggregate', 'chat.transcript_count', truncated)).toMatchObject({
      answerability: 'INSUFFICIENT',
      reason_code: 'aggregate_without_count_shape',
    })
  })
})

describe('answerability: Board pages report only the window they actually returned', () => {
  const terminalCursorPage: AnswerabilityCoverage = {
    has_more: false,
    predicate_exhausted: false,
    negative_claims_allowed: false,
    returned_count: 2,
  }

  it('does not infer a population-wide fact from an honored but arbitrary Board sort', () => {
    const result = verdictFor('fact', 'board.query_page', complete)

    expect(result.answerability).toBe('USEFUL_PARTIAL')
    expect(result.reason_code).toBe('query_page_sort_does_not_prove_question_dimension')
    expect(result.directive).toContain('requested query sort was applied')
    expect(result.directive).toContain('do not claim that the first row is the overall answer')
  })

  it('treats an exhausted initial page as a full list, but every continuation page as partial', () => {
    expect(verdictFor('list', 'board.query_page', complete).answerability).toBe('AUTHORITATIVE')
    expect(verdictFor('list', 'board.query_page', truncated).answerability).toBe('USEFUL_PARTIAL')
    expect(verdictFor('list', 'board.query_page', terminalCursorPage).answerability).toBe(
      'USEFUL_PARTIAL'
    )
    expect(verdictFor('list', 'board.list', terminalCursorPage).answerability).toBe(
      'USEFUL_PARTIAL'
    )
  })

  it('confirms returned rows but refuses a negative from an incomplete Board page', () => {
    expect(verdictFor('verify', 'board.query_page', truncated).answerability).toBe('USEFUL_PARTIAL')
    const emptyPage = verdictFor('verify', 'board.query_page', {
      ...terminalCursorPage,
      returned_count: 0,
    })
    expect(emptyPage.answerability).toBe('INSUFFICIENT')
    expect(emptyPage.directive).toContain('can neither confirm nor deny')
    expect(verdictFor('verify', 'board.query_page', empty).answerability).toBe('AUTHORITATIVE')
  })
})

describe('answerability: interpretive contracts have a ceiling', () => {
  it('never reaches authoritative, whatever the shape and coverage', () => {
    for (const contract of ['research', 'explain', 'relationship'] as const) {
      for (const shape of EXECUTED_SHAPES) {
        expect(
          verdictFor(contract, shape, complete).answerability,
          `${contract} over ${shape}`
        ).toBe('USEFUL_PARTIAL')
      }
    }
  })
})

describe('answerability: an unreviewed shape gets no verdict', () => {
  it('fails closed on a shape whose properties nobody declared', () => {
    const result = verdictFor('fact', 'email.something_nobody_reviewed', complete)
    expect(result.answerability).toBe('INSUFFICIENT')
    expect(result.reason_code).toBe('unknown_executed_shape')
    expect(result.directive).toContain('no declared answerability properties')
  })
})

describe('answerability: the anchor pair', () => {
  /**
   * "Wann kam die letzte Mail von Nora?" — the question that returned a date 19 days wrong.
   * Both halves must hold. If the first ever flips, the defect class is back.
   */
  it('classifies the ranked shape INSUFFICIENT and the recency shape AUTHORITATIVE', () => {
    const resolution = { outcome: 'unambiguous' as const, alternatives_count: 0 }

    const ranked = computeAnswerability({
      answerContract: 'fact',
      executedShape: 'email.ranked_search',
      // Deliberately the most flattering coverage a rank pool can have. It changes nothing.
      coverage: { ...complete, returned_count: 41 },
      resolution,
    })
    expect(ranked.answerability).toBe('INSUFFICIENT')

    const recency = computeAnswerability({
      answerContract: 'fact',
      executedShape: 'email.sender_recency',
      coverage: truncated,
      resolution,
    })
    expect(recency.answerability).toBe('AUTHORITATIVE')
  })
})

describe('answerability: a contract nothing can serve is a gap, not an empty result', () => {
  it('says no query ran, in the first line, rather than reporting an absence of data', () => {
    const result = verdictFor('aggregate', 'email.aggregate_unavailable', empty)

    expect(result.answerability).toBe('INSUFFICIENT')
    expect(result.reason_code).toBe('no_shape_serves_contract')
    // "Nothing is built for this" and "there is nothing to find" are opposite answers, and only
    // one of them is true here.
    expect(result.directive).toContain('ran no query at all')
    expect(result.directive).toContain('Do not report this as an empty result')
  })

  it('stays a gap for every contract, since the gap is the shape and not the question', () => {
    for (const contract of ['fact', 'list', 'verify', 'research'] as const) {
      expect(verdictFor(contract, 'email.aggregate_unavailable', complete).answerability).toBe(
        'INSUFFICIENT'
      )
    }
  })
})

describe('answerability: verify keeps the half it can support', () => {
  it('states confirming rows from a bounded window instead of suppressing them', () => {
    // The rows are in hand. It can confirm and it cannot deny, and refusing both would suppress
    // evidence already retrieved - its own way of being wrong.
    const result = verdictFor('verify', 'email.sender_recency', truncated)

    expect(result.answerability).toBe('USEFUL_PARTIAL')
    expect(result.reason_code).toBe('verify_confirmed_without_complete_coverage')
  })

  it('refuses both halves when the bounded window found nothing', () => {
    const result = verdictFor('verify', 'email.sender_recency', {
      has_more: true,
      predicate_exhausted: false,
      negative_claims_allowed: false,
      returned_count: 0,
    })

    expect(result.answerability).toBe('INSUFFICIENT')
    expect(result.directive).toContain('neither confirm nor deny')
  })
})

describe('answerability: a direct lookup that did not fit is not a whole record', () => {
  const detailShapes = Object.entries(READ_SHAPE_KINDS)
    .filter(([, kind]) => kind === 'direct_lookup')
    .map(([shape]) => shape)

  /**
   * A direct lookup is normally its own population: one record, addressed by its own key, read
   * whole. A chat transcript breaks that assumption -- the reference resolves to one conversation
   * whose CONTENT can be longer than the page, so the first 30 messages of a 90-message
   * conversation would come back marked complete. "We never agreed on that" about something agreed
   * on message 61 is the same defect class as answering an extremum from a rank pool.
   */
  it("drops to partial when the record's own content ran past the window", () => {
    expect(detailShapes.length).toBeGreaterThan(0)
    for (const shape of detailShapes) {
      for (const contract of ['fact', 'list', 'verify'] as const) {
        const result = verdictFor(contract, shape, truncated)
        expect(result.answerability, `${contract} over a truncated ${shape}`).toBe('USEFUL_PARTIAL')
        expect(result.reason_code).toBe('single_record_content_truncated')
      }
    }
  })

  it.each(['email.message_detail', 'knowledge.atomic_record'])(
    'keeps a terminal %s tail partial when earlier content is absent from this result',
    (shape) => {
      const terminalTail: AnswerabilityCoverage = {
        has_more: false,
        predicate_exhausted: false,
        negative_claims_allowed: false,
        returned_count: 1,
      }

      for (const contract of ['fact', 'list', 'verify'] as const) {
        const result = verdictFor(contract, shape, terminalTail)
        expect(result.answerability).toBe('USEFUL_PARTIAL')
        expect(result.reason_code).toBe('single_record_content_incomplete')
        expect(result.directive).toBeNull()
      }
    }
  )

  it('preserves the complete default verdict of every other direct-lookup adapter', () => {
    const otherAdapterShapes = detailShapes.filter((shape) => shape !== 'email.message_detail')
    expect(otherAdapterShapes).toEqual([
      'email.thread_conversation',
      'calendar.event_detail',
      'contact.detail',
      'contact.open_and_new',
      'task.direct_lookup',
      'note.direct_lookup',
      'document.direct_lookup',
      'initiative.detail',
      'company.detail',
      'chat.transcript',
      'product_help.detail',
      'product_help.for_route',
      'knowledge.object_page',
      'knowledge.atomic_unit',
      'knowledge.historical_record',
      'knowledge.atomic_record',
      'activity.object_behavior',
      'activity.task_support',
      'lagebild.overview',
      'current_state.open_and_new',
      'my_background_work.detail',
      'my_background_work.topic_detail',
      'my_background_work.status',
      'routine.detail',
    ])

    for (const shape of otherAdapterShapes) {
      expect(verdictFor('fact', shape, complete), `fact over ${shape}`).toEqual({
        answerability: 'AUTHORITATIVE',
        reason_code: 'contract_dimension_ordering',
        directive: null,
      })
      expect(verdictFor('list', shape, complete), `list over ${shape}`).toEqual({
        answerability: 'AUTHORITATIVE',
        reason_code: 'single_record_population',
        directive: null,
      })
      expect(verdictFor('verify', shape, complete), `verify over ${shape}`).toEqual({
        answerability: 'AUTHORITATIVE',
        reason_code: 'complete_population_scan',
        directive: null,
      })
    }
  })

  /**
   * And the guard changes nothing for the shapes that existed before it. Calendar and contact
   * detail reads return one whole record and set has_more false, so they keep the verdicts they
   * had; this pins that the new branch is unreachable for them rather than merely unused today.
   */
  it('leaves a whole record exactly as authoritative as it was', () => {
    for (const shape of detailShapes) {
      expect(verdictFor('fact', shape, complete).answerability).toBe('AUTHORITATIVE')
      expect(verdictFor('list', shape, complete).reason_code).toBe('single_record_population')
      expect(verdictFor('verify', shape, complete).reason_code).toBe('complete_population_scan')
    }
  })

  it('still refuses a count from a truncated direct lookup rather than softening it', () => {
    const result = verdictFor('aggregate', 'chat.transcript', truncated)
    expect(result.answerability).toBe('INSUFFICIENT')
    expect(result.reason_code).toBe('aggregate_without_count_shape')
  })
})

describe('answerability: a derived view that is behind cannot be the last word', () => {
  /**
   * The knowledge domain serves a PROJECTION: statements rendered from Atomic Units at some earlier
   * moment, not the units themselves. When the units move on, every statement in the projection is
   * still a real statement and none of them is necessarily the current one -- and no other field on
   * the envelope can say so. `has_more` is about the window, `predicate_exhausted` about the scan,
   * and both are true of a view that is perfectly complete and six hours out of date. Answering
   * "does she still want the June date?" AUTHORITATIVELY from a page written before she changed her
   * mind is the same defect class as answering an extremum from a rank pool.
   */
  it('caps an otherwise authoritative verdict at partial while the view is behind', () => {
    for (const contract of ['fact', 'list', 'verify'] as const) {
      const stale = verdictFor(contract, 'knowledge.object_page', {
        ...complete,
        derived_view_current: false,
      })
      expect(stale.answerability, `${contract} over a stale projection`).toBe('USEFUL_PARTIAL')
      expect(stale.reason_code).toBe('derived_view_stale')
      // Not a refusal, so no directive speaks over the domain's own account of what moved.
      expect(stale.directive).toBeNull()
    }
  })

  it('leaves a current view exactly as authoritative as the shape makes it', () => {
    for (const contract of ['fact', 'list', 'verify'] as const) {
      const current = verdictFor(contract, 'knowledge.object_page', {
        ...complete,
        derived_view_current: true,
      })
      expect(current.answerability).toBe('AUTHORITATIVE')
      expect(current.reason_code).not.toBe('derived_view_stale')
    }
  })

  /**
   * The cap can only LOWER. A read whose shape already refused does not get a softer verdict for
   * also being stale -- that would turn "this cannot answer you" into "this is partly an answer",
   * which is the wrong direction on the one axis this whole file exists to protect.
   */
  it('never raises a refusal to partial just because the view is stale', () => {
    const ranked = verdictFor('fact', 'email.ranked_search', {
      ...complete,
      derived_view_current: false,
    })
    expect(ranked.answerability).toBe('INSUFFICIENT')
    expect(ranked.reason_code).toBe('dimension_mismatch_rank_pool')

    const unserved = verdictFor('list', 'knowledge.search_unavailable', {
      ...complete,
      derived_view_current: false,
    })
    expect(unserved.answerability).toBe('INSUFFICIENT')
    expect(unserved.reason_code).toBe('no_shape_serves_contract')

    const ambiguous = verdictFor(
      'fact',
      'knowledge.object_page',
      { ...complete, derived_view_current: false },
      { outcome: 'ambiguous', alternatives_count: 3 }
    )
    expect(ambiguous.answerability).toBe('INSUFFICIENT')
    expect(ambiguous.reason_code).toBe('resolution_ambiguous')
  })

  /**
   * And every shape that is not a derived view is decided exactly as it was before the field
   * existed. Absent means the question does not apply, which is what makes this additive rather
   * than a re-decision of nine domains' verdicts.
   */
  it('changes nothing for a read that leaves the field unset', () => {
    for (const shape of EXECUTED_SHAPES) {
      for (const contract of ['fact', 'list', 'verify', 'aggregate'] as const) {
        const withoutField = verdictFor(contract, shape, complete)
        const withTrue = verdictFor(contract, shape, { ...complete, derived_view_current: true })
        expect(withTrue, `${contract} over ${shape}`).toEqual(withoutField)
      }
    }
  })
})

describe('answerability: an empty direct lookup is not a complete population', () => {
  /**
   * `verify` took `direct_lookup` as a complete population unconditionally, and for a lookup that
   * RESOLVED to a record that is right: the record is the population, so what is not in it is not
   * there. A lookup that came back with nothing is the opposite case, and the branch could not tell
   * them apart -- so "we have nothing recorded about that meeting" would have been answerable as
   * "that meeting did not happen", from zero records, marked AUTHORITATIVE. The `list` branch had
   * this guard already; this is the same guard on the same shape one contract over.
   */
  const emptyWithoutNegativeClaims: AnswerabilityCoverage = {
    has_more: false,
    predicate_exhausted: true,
    negative_claims_allowed: false,
    returned_count: 0,
  }

  it('refuses to deny from a lookup that resolved to nothing', () => {
    const result = verdictFor('verify', 'knowledge.object_page', emptyWithoutNegativeClaims)
    expect(result.answerability).toBe('INSUFFICIENT')
    expect(result.reason_code).toBe('verify_without_record')
    expect(result.directive).toContain('neither confirm nor deny')
  })

  /**
   * An enumeration that came back empty IS its population -- the whole book was read and nobody is
   * in it -- so the guard is narrowed to `direct_lookup` and the person book keeps its
   * authoritative "there is no contact named X".
   */
  it('leaves an empty enumeration authoritative, because that IS the population', () => {
    expect(verdictFor('verify', 'contact.list', emptyWithoutNegativeClaims).answerability).toBe(
      'AUTHORITATIVE'
    )
  })

  it('changes nothing for a lookup that returned its record, or one allowed to deny', () => {
    const detailShapes = Object.entries(READ_SHAPE_KINDS)
      .filter(([, kind]) => kind === 'direct_lookup')
      .map(([shape]) => shape)
    for (const shape of detailShapes) {
      expect(verdictFor('verify', shape, complete).reason_code).toBe('complete_population_scan')
      expect(
        verdictFor('verify', shape, {
          ...emptyWithoutNegativeClaims,
          negative_claims_allowed: true,
        }).reason_code
      ).toBe('complete_population_scan')
    }
  })
})

describe('answerability: an authoritative empty list is a negative claim', () => {
  it('will not call an empty list complete while negative claims are forbidden', () => {
    const result = verdictFor('list', 'email.sender_recency', {
      has_more: false,
      predicate_exhausted: true,
      negative_claims_allowed: false,
      returned_count: 0,
    })

    expect(result.answerability).toBe('INSUFFICIENT')
    expect(result.reason_code).toBe('empty_without_negative_claim')
  })

  it('still calls a complete non-empty list authoritative', () => {
    expect(verdictFor('list', 'email.sender_recency', complete).answerability).toBe('AUTHORITATIVE')
  })

  /**
   * The guard-order regression, pinned per shape rather than per adapter.
   *
   * The empty check used to sit BELOW an unconditional `single_record_population` for
   * `direct_lookup`, so the one shape most likely to come back empty — a lookup of a ref that
   * resolves to nothing — was the one shape that could never reach the guard. It would have been
   * reported AUTHORITATIVE with zero records, which reads as "the record is empty" when the truth
   * is "this read found no such record, and may not be allowed to see one that exists".
   *
   * Every declared direct_lookup shape is asserted, not just today's, so a domain added later
   * inherits the rule instead of re-deriving it.
   */
  it('never calls an empty direct lookup a single-record population, for any direct_lookup shape', () => {
    const lookups = Object.entries(READ_SHAPE_KINDS)
      .filter(([, kind]) => kind === 'direct_lookup')
      .map(([shape]) => shape)

    expect(
      lookups.length,
      'the rule needs at least one direct_lookup shape to hold'
    ).toBeGreaterThan(0)

    for (const shape of lookups) {
      const result = verdictFor('list', shape, {
        has_more: false,
        predicate_exhausted: true,
        negative_claims_allowed: false,
        returned_count: 0,
      })

      expect(result.answerability, `${shape} claimed authority over an empty lookup`).toBe(
        'INSUFFICIENT'
      )
      expect(result.reason_code).toBe('empty_without_negative_claim')
      expect(result.directive).toContain('Do not state that the list is empty')
    }
  })

  it('keeps calling a direct lookup that found its record authoritative', () => {
    // The other half: the guard must not swallow the case it was never about.
    for (const shape of ['calendar.event_detail', 'note.direct_lookup', 'document.direct_lookup']) {
      const result = verdictFor('list', shape, complete)

      expect(result.answerability).toBe('AUTHORITATIVE')
      expect(result.reason_code).toBe('single_record_population')
    }
  })

  it('leaves a truncated window on its existing partial verdict', () => {
    // The `!has_more` half of the guard. A window that reports rows behind it and returned none is
    // a combination no adapter produces; this pins that the fix did not re-decide it on the way past.
    const result = verdictFor('list', 'email.sender_recency', {
      has_more: true,
      predicate_exhausted: false,
      negative_claims_allowed: false,
      returned_count: 0,
    })

    expect(result.answerability).toBe('USEFUL_PARTIAL')
    expect(result.reason_code).toBe('contract_dimension_ordering_incomplete_population')
  })
})

describe('answerability: the directive offers only the door the shape has', () => {
  const nothingInWindow: AnswerabilityCoverage = {
    has_more: true,
    predicate_exhausted: false,
    negative_claims_allowed: false,
    returned_count: 0,
  }

  it('does not tell seven domains to continue through a window they cannot page', () => {
    // The one shared sentence on this surface said "or continue through the window" to every
    // domain, over a read surface where two of nine could (doc 53B point 12). Advice the caller
    // cannot act on is worse than none: it spends the line that is read first on a door that is not
    // there.
    const verdict = verdictFor('verify', 'email.participant_thread_recency', nothingInWindow)

    expect(verdict.answerability).toBe('INSUFFICIENT')
    expect(verdict.directive).not.toContain('continue through the window')
    expect(verdict.directive).toContain('no continuation token')
  })

  it('offers the token exactly where one is issued', () => {
    const verdict = verdictFor('verify', 'email.participant_thread_recency', {
      ...nothingInWindow,
      continuation_supported: true,
    })

    expect(verdict.directive).toContain('continuation token')
    expect(verdict.directive).toContain('Narrow the filters')
  })
})

describe('coverage truth is independent of answerability', () => {
  const makeRead = (queryShape: string, overrides: Record<string, unknown> = {}) =>
    buildReadAdapterResult({
      records: [],
      sourceRefs: [],
      examinedCount: 0,
      hasMore: false,
      predicateExhausted: false,
      negativeClaimsAllowed: false,
      authority: {
        entity: 'email_message',
        source_of_truth: 'canonical-reader',
        tenant_scoped: true,
        read_path: 'canonical_domain_service',
      },
      queryShape,
      answerContract: 'list',
      ...overrides,
    })
  it('marks unserved and unresolved reads unknown without licensing absence', () => {
    const ranked = makeRead('email.ranked_search', {
      predicateExhausted: true,
      negativeClaimsAllowed: true,
    })
    expect(ranked.meta.coverage.status).toBe('partial')
    const unserved = makeRead('email.ranked_search_unavailable')
    expect(unserved.meta.coverage).toMatchObject({
      status: 'unknown',
      complete_for_request: false,
      negative_claims_allowed: false,
    })
    const unresolved = makeRead('email.sender_recency', {
      resolution: {
        input_kind: 'name',
        method: 'person_book',
        outcome: 'unresolved',
        matched_person_count: 0,
        address_count: 0,
        alternatives_count: 0,
      },
    })
    expect(unresolved.meta.coverage.status).toBe('unknown')
    expect(unresolved.meta.answerability.reason_code).toBe('resolution_unresolved')
  })
  it('keeps scoped authoritative contact negatives complete', () => {
    const result = makeRead('contact.list', {
      examinedCount: 1,
      predicateExhausted: true,
      negativeClaimsAllowed: true,
    })
    expect(result.meta.coverage).toMatchObject({
      status: 'complete',
      complete_for_request: true,
      negative_claims_allowed: true,
    })
    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
  })
  it('separates an answered extremum from an unfinished population scan', () => {
    const result = makeRead('email.sender_recency', {
      records: [{ ref: 'email_message:one' }],
      answerContract: 'fact',
      hasMore: true,
      examinedCount: 40,
    })
    expect(result.meta.coverage).toMatchObject({
      status: 'partial',
      complete_for_request: true,
      predicate_exhausted: false,
    })
  })
  it('never licenses a requested-question negative from an unserved predicate', () => {
    const result = makeRead('contact.list', {
      predicateExhausted: true,
      negativeClaimsAllowed: true,
      predicateFacts: { requested: { name: 'Example' }, executed: null, unserved_fields: ['name'] },
    })
    expect(result.meta.coverage).toMatchObject({
      status: 'unknown',
      complete_for_request: false,
      negative_claims_allowed: false,
      predicate_exhausted: true,
    })
    expect(result.meta.answerability.answerability).toBe('INSUFFICIENT')
  })
  it('keeps the requested and executed predicates intact', () => {
    const predicateFacts = {
      requested: {
        participants: [{ name: 'Example Sender', role: 'sender' }],
        topic_terms: ['Project Cedar', 'share'],
      },
      executed: {
        topic_terms_operator: 'or',
        indexed_fields: ['subject', 'body_text'],
        returned_content: 'metadata_preview',
      },
      unserved_fields: ['participants'],
    }
    const result = makeRead('email.ranked_search', { answerContract: 'research', predicateFacts })
    expect(result.meta.predicate_facts).toEqual(predicateFacts)
    expect(result.meta.answerability.answerability).toBe('INSUFFICIENT')
  })
})


it('5.46 participant recency exposes delivered evidence as partial without upgrading incomplete coverage', () => {
  expect(verdictFor('list','email.participant_recency',truncated).answerability).toBe('USEFUL_PARTIAL')
  expect(verdictFor('list','email.participant_recency',truncated).directive).toBeNull()
  expect(verdictFor('verify','email.participant_recency',truncated).answerability).toBe('USEFUL_PARTIAL')
  expect(verdictFor('list','email.participant_recency',truncated,{input_kind:'name',method:'person_book',
    outcome:'unresolved',matched_person_count:0,address_count:0,alternatives_count:0}).answerability).toBe('INSUFFICIENT')
})
