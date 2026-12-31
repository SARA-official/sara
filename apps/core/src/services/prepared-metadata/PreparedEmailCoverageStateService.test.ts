import { describe, expect, it } from 'vitest'
import {
  derivePreparedEmailCoverageProjection,
  summarizePreparedEmailReplySearchCoverage,
  type PreparedEmailCoverageProjectionInput,
} from './PreparedEmailCoverageStateService'

const NOW = new Date('2026-07-12T10:00:00.000Z')

function input(
  overrides: Partial<PreparedEmailCoverageProjectionInput> = {}
): PreparedEmailCoverageProjectionInput {
  return {
    tenantId: '11111111-1111-4111-8111-111111111111',
    scopeKey: 'account:22222222-2222-4222-8222-222222222222',
    sourceAccountId: '22222222-2222-4222-8222-222222222222',
    mailboxIdentityProfileId: '33333333-3333-4333-8333-333333333333',
    identityEmail: 'Office@Example.test',
    sourceProvider: 'google',
    identityRole: 'business',
    roleSource: 'user_configured',
    isOwnedReplyIdentity: true,
    accountStatus: 'active',
    mailEnabled: true,
    accountUpdatedAt: new Date('2026-07-12T08:00:00.000Z'),
    profileUpdatedAt: new Date('2026-07-12T08:30:00.000Z'),
    profileSourceHash: 'profile-revision',
    latestRunId: '44444444-4444-4444-8444-444444444444',
    latestRunStatus: 'success',
    latestRunStartedAt: new Date('2026-07-12T09:00:00.000Z'),
    latestRunFinishedAt: new Date('2026-07-12T09:10:00.000Z'),
    latestSuccessfulRunId: '44444444-4444-4444-8444-444444444444',
    latestSuccessfulRunStartedAt: new Date('2026-07-12T09:00:00.000Z'),
    latestSuccessfulRunFinishedAt: new Date('2026-07-12T09:10:00.000Z'),
    latestSuccessfulRequestProfile: {
      email_preferences: {
        range_mode: 'months',
        months_back: 24,
        max_results: 20_000,
        include_sent: true,
      },
    },
    latestSuccessfulCounters: { fetched: 12_000, expected_total: 12_000, complete: true },
    messageCount: 12_000,
    inboundMessageCount: 7_000,
    outboundMessageCount: 5_000,
    firstMessageAt: new Date('2024-07-12T09:00:00.000Z'),
    lastMessageAt: new Date('2026-07-12T09:05:00.000Z'),
    latestMessageUpdatedAt: new Date('2026-07-12T09:05:00.000Z'),
    ...overrides,
  }
}

describe('PreparedEmailCoverageStateService projection contracts', () => {
  it('permits only an observed-window no-reply claim for a current complete projection', () => {
    const projection = derivePreparedEmailCoverageProjection(input(), { now: NOW })

    expect(projection.identity_email_norm).toBe('office@example.test')
    expect(projection.coverage_status).toBe('complete_for_observed_window')
    expect(projection.reply_search_coverage_status).toBe('complete_for_observed_window')
    expect(projection.negative_claim_scope).toBe('observed_window_only')
    expect(projection.observed_from_at).toBe('2024-07-12T09:00:00.000Z')
    expect(projection.coverage.absolute_provider_history_claimed).toBe(false)
  })

  it('treats an exhausted configured result limit as partial when total coverage is unknown', () => {
    const projection = derivePreparedEmailCoverageProjection(
      input({ latestSuccessfulCounters: { fetched: 20_000 } }),
      { now: NOW }
    )

    expect(projection.provider_result_truncated).toBe(true)
    expect(projection.coverage_status).toBe('partial')
    expect(projection.reply_search_coverage_status).toBe('partial_cross_account_coverage')
    expect(projection.negative_claim_scope).toBe('none')
  })

  it('does not infer reply coverage when Sent mail was not explicitly included', () => {
    const projection = derivePreparedEmailCoverageProjection(
      input({
        latestSuccessfulRequestProfile: {
          email_preferences: {
            range_mode: 'all',
            max_results: 20_000,
            include_sent: false,
          },
        },
      }),
      { now: NOW }
    )

    expect(projection.full_history_requested).toBe(true)
    expect(projection.sent_mail_included).toBe(false)
    expect(projection.coverage_status).toBe('partial')
    expect(projection.limitations).toContain(
      'Sent mail was not explicitly included in the observed sync scope.'
    )
  })

  it('marks an otherwise complete observation stale without discarding its boundaries', () => {
    const projection = derivePreparedEmailCoverageProjection(
      input({
        latestSuccessfulRunFinishedAt: new Date('2026-07-01T09:10:00.000Z'),
      }),
      { now: NOW, staleAfterMs: 24 * 60 * 60 * 1000 }
    )

    expect(projection.coverage_status).toBe('stale')
    expect(projection.freshness_status).toBe('stale')
    expect(projection.observed_from_at).not.toBeNull()
    expect(projection.negative_claim_scope).toBe('none')
  })

  it('keeps an unlinked identity visible as unknown coverage', () => {
    const projection = derivePreparedEmailCoverageProjection(
      input({
        scopeKey: 'profile:33333333-3333-4333-8333-333333333333',
        sourceAccountId: null,
        accountStatus: 'unlinked',
        mailEnabled: null,
        latestRunId: null,
        latestRunStatus: null,
        latestSuccessfulRunId: null,
        latestSuccessfulRunStartedAt: null,
        latestSuccessfulRunFinishedAt: null,
        latestSuccessfulRequestProfile: {},
        latestSuccessfulCounters: {},
      }),
      { now: NOW }
    )

    expect(projection.coverage_status).toBe('not_configured')
    expect(projection.reply_search_coverage_status).toBe('unknown_insufficient_coverage')
  })

  it('reports partial cross-account coverage when one owned identity misses the baseline', () => {
    const first = derivePreparedEmailCoverageProjection(input(), { now: NOW })
    const second = derivePreparedEmailCoverageProjection(
      input({
        scopeKey: 'account:55555555-5555-4555-8555-555555555555',
        sourceAccountId: '55555555-5555-4555-8555-555555555555',
        mailboxIdentityProfileId: null,
        identityEmail: 'alias@example.test',
        latestSuccessfulRequestProfile: {
          email_preferences: {
            range_mode: 'months',
            months_back: 6,
            max_results: 20_000,
            include_sent: true,
          },
        },
      }),
      { now: NOW }
    )
    const summary = summarizePreparedEmailReplySearchCoverage({
      projections: [first, second],
      baselineAt: new Date('2025-01-01T00:00:00.000Z'),
    })

    expect(summary.status).toBe('partial_cross_account_coverage')
    expect(summary.covered_owned_identity_count).toBe(1)
    expect(summary.incomplete_owned_identity_count).toBe(1)
    expect(summary.observed_window_negative_claim_allowed).toBe(false)
    expect(summary.absolute_negative_claim_allowed).toBe(false)
  })

  it('allows an observed-window statement only when every owned identity covers the baseline', () => {
    const first = derivePreparedEmailCoverageProjection(input(), { now: NOW })
    const second = derivePreparedEmailCoverageProjection(
      input({
        scopeKey: 'account:55555555-5555-4555-8555-555555555555',
        sourceAccountId: '55555555-5555-4555-8555-555555555555',
        mailboxIdentityProfileId: null,
        identityEmail: 'alias@example.test',
      }),
      { now: NOW }
    )
    const summary = summarizePreparedEmailReplySearchCoverage({
      projections: [first, second],
      baselineAt: new Date('2025-01-01T00:00:00.000Z'),
    })

    expect(summary.status).toBe('complete_for_observed_window')
    expect(summary.observed_window_negative_claim_allowed).toBe(true)
    expect(summary.absolute_negative_claim_allowed).toBe(false)
    expect(summary.covered_from_at).toBe('2024-07-12T09:00:00.000Z')
    expect(summary.covered_through_at).toBe('2026-07-12T09:10:00.000Z')
  })

  it('changes only the dependency revision when a sync boundary changes', () => {
    const first = derivePreparedEmailCoverageProjection(input(), { now: NOW })
    const second = derivePreparedEmailCoverageProjection(
      input({ latestSuccessfulCounters: { fetched: 12_001, expected_total: 12_001 } }),
      { now: NOW }
    )

    expect(second.source_revision).toBe(first.source_revision)
    expect(second.dependency_revision).not.toBe(first.dependency_revision)
    expect(first.source_revision).toHaveLength(64)
    expect(first.dependency_revision).toHaveLength(64)
  })

  it('keeps dependency revisions stable when equivalent JSON keys arrive in another order', () => {
    const first = derivePreparedEmailCoverageProjection(
      input({ latestSuccessfulCounters: { fetched: 12_000, expected_total: 12_000 } }),
      { now: NOW }
    )
    const second = derivePreparedEmailCoverageProjection(
      input({ latestSuccessfulCounters: { expected_total: 12_000, fetched: 12_000 } }),
      { now: NOW }
    )

    expect(second.dependency_revision).toBe(first.dependency_revision)
  })
})
