import { describe, expect, it } from 'vitest'

import { CompanySetupService } from './CompanySetupService'

type Occurrence = { occurred_at: Date | null }

function assertOccurrences(occurrences: Occurrence[], lookbackStart: string) {
  const prototype = CompanySetupService.prototype as unknown as {
    assertAnyOccurrenceWithinLookback(
      occurrences: Occurrence[] | null,
      lookbackStart: string | null
    ): void
  }
  prototype.assertAnyOccurrenceWithinLookback.call({}, occurrences, lookbackStart)
}

describe('CompanySetupService attachment occurrence windows', () => {
  it('accepts deduplicated attachment bytes when any authorized parent is in the finite window', () => {
    expect(() =>
      assertOccurrences(
        [
          { occurred_at: new Date('2026-01-01T00:00:00.000Z') },
          { occurred_at: new Date('2026-09-24T09:16:00.000Z') },
        ],
        '2026-07-01T00:00:00.000Z'
      )
    ).not.toThrow()
  })

  it('keeps an undated authorized parent unknown when no dated parent matches', () => {
    expect(() =>
      assertOccurrences(
        [{ occurred_at: new Date('2026-01-01T00:00:00.000Z') }, { occurred_at: null }],
        '2026-07-01T00:00:00.000Z'
      )
    ).toThrow('mail_attachment_occurrence_date_unknown')
  })
})
