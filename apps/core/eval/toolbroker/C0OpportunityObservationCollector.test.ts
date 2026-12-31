import { describe, expect, it, vi } from 'vitest'

import { C0OpportunityObservationCollector } from './C0OpportunityObservationCollector'
import { loadC0ResearchFixturePack } from './C0ResearchFixtureRegistry'

describe('C0OpportunityObservationCollector', () => {
  it('feeds model classifications through the real grouping and adaptive coverage contract', async () => {
    const { pack } = await loadC0ResearchFixturePack()
    const fixtures = pack.fixtures.filter((fixture) => fixture.kind === 'opportunity')
    const generate = vi.fn(async () => ({
      final_text: JSON.stringify({
        reviews: fixtures.map((fixture, index) => ({
          ref: `email_message:00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`,
          classification: fixture.expected.semantic_classification,
          response_expected: true,
          commercial_value: fixture.expected.positive_opportunity ? 'commercial' : 'none',
          confidence: 0.8,
          reason: 'Synthetic model observation for collector contract coverage.',
        })),
      }),
    }))
    const collector = new C0OpportunityObservationCollector({ generate } as any)

    const observations = await collector.collect({ tenantId: 'fixture:tenant' })

    expect(generate).toHaveBeenCalledTimes(1)
    expect(observations).toHaveLength(fixtures.length)
    expect(
      observations.every(
        (observation) => !Object.prototype.hasOwnProperty.call(observation, 'source_authorization')
      )
    ).toBe(true)
    for (const fixture of fixtures) {
      expect(observations, fixture.fixture_key).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            fixture_key: fixture.fixture_key,
            semantic_classification: fixture.expected.semantic_classification,
            candidate_group: fixture.expected.candidate_group,
            confidence_semantics: 'ranking_only',
            metadata_narrowing_before_body_read: true,
          }),
        ])
      )
    }
    expect(observations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          fixture_key: 'opportunity-large-mailbox-resume',
          pages_screened: 2,
          continuation_exercised: true,
        }),
      ])
    )
  })
})
