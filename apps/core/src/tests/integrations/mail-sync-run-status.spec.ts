import { describe, expect, it } from 'vitest'
import {
  isGoogleMessageGoneError,
  resolveMailSyncRunStatus,
} from '../../services/ExternalSyncService'

/**
 * `partial` is a claim of partial progress, not a euphemism for failure. Before this rule
 * the google mail lane reported `partial` with zero progress on every run while a single
 * defect failed every item (~1,950 runs/day measured 2026-08-13), making a broken lane
 * indistinguishable from a working one.
 */
describe('resolveMailSyncRunStatus', () => {
  it('is success only for an error-free, uncancelled run', () => {
    expect(
      resolveMailSyncRunStatus({ cancelRequested: false, errorCount: 0, progressCount: 0 })
    ).toBe('success')
    expect(
      resolveMailSyncRunStatus({ cancelRequested: false, errorCount: 0, progressCount: 12 })
    ).toBe('success')
  })

  it('is partial when errors occurred but real progress was made', () => {
    expect(
      resolveMailSyncRunStatus({ cancelRequested: false, errorCount: 3, progressCount: 1 })
    ).toBe('partial')
  })

  it('is error when errors occurred and nothing moved', () => {
    expect(
      resolveMailSyncRunStatus({ cancelRequested: false, errorCount: 3, progressCount: 0 })
    ).toBe('error')
    expect(
      resolveMailSyncRunStatus({ cancelRequested: false, errorCount: 1, progressCount: 0 })
    ).toBe('error')
  })

  it('an operator cancel is partial regardless of progress — the stop is not a failure', () => {
    expect(
      resolveMailSyncRunStatus({ cancelRequested: true, errorCount: 0, progressCount: 0 })
    ).toBe('partial')
    expect(
      resolveMailSyncRunStatus({ cancelRequested: true, errorCount: 5, progressCount: 0 })
    ).toBe('partial')
  })

  /**
   * The zero-progress rule concludes "this lane is broken" from "the whole range was attempted
   * and nothing moved". A wall-clock budget stop or a result cap (`budget_exhausted`,
   * `result_cap_reached`) removes that premise: the range was truncated by design, so an
   * attempt that covered no ground says nothing about the lane's health. Classifying it as
   * `error` would raise an integration issue against a sync working exactly as designed.
   */
  it('a resumable stop with zero progress stays partial, never error', () => {
    expect(
      resolveMailSyncRunStatus({
        cancelRequested: false,
        errorCount: 0,
        progressCount: 0,
        resumableStop: true,
      })
    ).toBe('partial')
    expect(
      resolveMailSyncRunStatus({
        cancelRequested: false,
        errorCount: 4,
        progressCount: 0,
        resumableStop: true,
      })
    ).toBe('partial')
  })

  it('a resumable stop is partial even when the truncated attempt was error-free', () => {
    // Without `resumableStop` this exact input is `success`, which would claim a truncated
    // walk covered its whole range.
    expect(
      resolveMailSyncRunStatus({
        cancelRequested: false,
        errorCount: 0,
        progressCount: 120,
        resumableStop: true,
      })
    ).toBe('partial')
    expect(
      resolveMailSyncRunStatus({ cancelRequested: false, errorCount: 0, progressCount: 120 })
    ).toBe('success')
  })

  it('an omitted resumableStop means "the attempt was not truncated"', () => {
    expect(
      resolveMailSyncRunStatus({
        cancelRequested: false,
        errorCount: 2,
        progressCount: 0,
        resumableStop: false,
      })
    ).toBe('error')
    expect(
      resolveMailSyncRunStatus({ cancelRequested: false, errorCount: 2, progressCount: 0 })
    ).toBe('error')
  })
})

/**
 * Gmail answers `messages.get` for a provider-deleted message with a permanent
 * 404, but the enumeration step still names the id, so the same handful of ids is rediscovered
 * and re-fetched on every run. Counted as errors they made every run `partial` forever —
 * measured live 2026-08-17: 11,102 `partial` against 4,794 `success` over ten days — which
 * makes a genuine partial indistinguishable from the standing noise.
 *
 * The classifier must be narrow: only a not-found 404 is permanent. Anything that could succeed
 * on the next run stays an error, or this becomes a way to make failures invisible.
 */
describe('isGoogleMessageGoneError', () => {
  it('recognises the provider-deleted 404 in each shape the Google client reports it', () => {
    expect(
      isGoogleMessageGoneError({ code: 404, message: 'Requested entity was not found.' })
    ).toBe(true)
    expect(
      isGoogleMessageGoneError({
        response: { status: 404, data: { error: { message: 'Requested entity was not found.' } } },
      })
    ).toBe(true)
    expect(isGoogleMessageGoneError({ status: 404, errors: [{ reason: 'notFound' }] })).toBe(true)
  })

  it('refuses every failure that might succeed on the next run', () => {
    // A 404 is the only permanent shape. These must stay errors, or a transient outage would be
    // silently reclassified as "the provider deleted it".
    expect(isGoogleMessageGoneError({ code: 403, message: 'Rate Limit Exceeded' })).toBe(false)
    expect(isGoogleMessageGoneError({ code: 429, message: 'Too Many Requests' })).toBe(false)
    expect(isGoogleMessageGoneError({ code: 500, message: 'Backend Error' })).toBe(false)
    expect(isGoogleMessageGoneError({ code: 503, message: 'Service Unavailable' })).toBe(false)
    expect(isGoogleMessageGoneError({ message: 'socket hang up' })).toBe(false)
    expect(isGoogleMessageGoneError({ code: 401, message: 'Invalid Credentials' })).toBe(false)
    expect(isGoogleMessageGoneError(null)).toBe(false)
    expect(isGoogleMessageGoneError(undefined)).toBe(false)
  })

  it('refuses a 404 whose reason is not a missing entity', () => {
    // Status alone is not enough: a 404 carrying an unrelated reason is not evidence the
    // message is gone.
    expect(
      isGoogleMessageGoneError({ code: 404, message: 'quota exceeded for this project' })
    ).toBe(false)
  })
})

/**
 * Deliberately NOT inside the `isGoogleMessageGoneError` block: this exercises
 * `resolveMailSyncRunStatus` alone and would pass even if the classifier were deleted, so
 * grouping it with the classifier's tests would claim coverage it does not provide. It is kept
 * because it records the consequence the reclassification is FOR, and it is named so nobody
 * mistakes it for a regression guard on that reclassification.
 */
describe('what reclassifying provider-deleted messages does to the run status (illustrative)', () => {
  it('is the difference between partial-forever and an honest success', () => {
    // Three provider-deleted ids, nothing else wrong. Before: three errors -> partial forever.
    expect(
      resolveMailSyncRunStatus({ cancelRequested: false, errorCount: 3, progressCount: 40 })
    ).toBe('partial')
    // After: they are skips, not errors, so the run reports what actually happened.
    expect(
      resolveMailSyncRunStatus({ cancelRequested: false, errorCount: 0, progressCount: 40 })
    ).toBe('success')
  })

  /**
   * The load-bearing consequence, named explicitly because it is the one a reader should be
   * uneasy about: `resolveMailSyncRunStatus` returns 'success' on zero errors regardless of
   * progress. A run whose failures are ENTIRELY absorbed into skipped_provider_deleted therefore
   * reports 'success', where before it reported 'error'. That is intended - but it means the
   * status field's honesty now rests on the classifier being narrow, which is what the tests
   * above pin down.
   */
  it('reports success once every error is absorbed, even with zero progress', () => {
    expect(
      resolveMailSyncRunStatus({ cancelRequested: false, errorCount: 0, progressCount: 0 })
    ).toBe('success')
    expect(
      resolveMailSyncRunStatus({ cancelRequested: false, errorCount: 1, progressCount: 0 })
    ).toBe('error')
  })
})
