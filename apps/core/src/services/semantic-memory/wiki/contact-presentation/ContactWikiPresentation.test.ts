import { describe, expect, it } from 'vitest'
import type { ObjectWikiPage, WikiItem } from '@sara/contracts'
import { presentContactWiki } from './ContactWikiPresentation'

function item(index: number, section: WikiItem['section']): WikiItem {
  return {
    item_key: `wi_${String(index).padStart(24, '0')}`,
    section,
    statement: `Claim ${index}`,
    rendering: 'deterministic',
    unit_ids: [`unit-${index}`],
    unit_heads: [],
    support_state: 'supported',
    confirmation_state: 'unreviewed',
    contested: false,
    observed_at: null,
    valid_from: null,
    valid_until: null,
    limitations: [],
    sources: [
      {
        source_ref: `email_message:${String(index).padStart(36, '0')}`,
        object_type: 'email_message',
        label: `Source ${index}`,
        observed_at: null,
        href: null,
      },
    ],
    last_revision_id: null,
  }
}

describe('contact Wiki presentation', () => {
  it('crosswalks all home sections while counting view duplicates once', () => {
    const home = Array.from({ length: 501 }, (_, index) => item(index, 'identity'))
    const page = {
      sections: [
        { key: 'identity', items: home },
        { key: 'recent_changes', items: [home[0]], more: { count: 500, unit_ids: [] } },
        { key: 'environment', items: [item(501, 'environment')] },
        { key: 'sources', items: [home[0]], more: { count: 500, unit_ids: [] } },
      ],
      coverage: {
        omitted: [
          {
            reason: 'unit_budget_exceeded',
            count: 501,
            unit_ids: ['one'],
            unit_ids_truncated: true,
          },
        ],
      },
    } as unknown as ObjectWikiPage
    const result = presentContactWiki(page)
    expect(result.chapters.map((chapter) => chapter.key)).toEqual([
      'identity',
      'current',
      'decisions',
      'issues',
      'surroundings',
    ])
    expect(result.chapters[0].item_count).toBe(501)
    expect(result.chapters[4].items[0]).toMatchObject({ section: 'environment', ordinal: 502 })
    expect(result.source_register.count).toBe(502)
    expect(result.source_register.entries[500].ordinal).toBe(501)
    expect(result.raw_units.count).toBe(502)
    expect(result.omissions).toEqual({ count: 501, listed_id_count: 1, ids_truncated: true })
  })

  it('keeps rejected statement units and their citations reachable in the registers', () => {
    const rejected = item(7, 'sources')
    const page = {
      sections: [
        { key: 'current', items: [] },
        { key: 'sources', items: [rejected] },
      ],
      coverage: { omitted: [] },
      generation: {
        semantic_review: {
          schema: 'object_wiki.semantic_review.v1',
          reviewed_at: '2026-10-20T20:00:00.000Z',
          events: [{
            candidate_id: 'item:wi_rejected',
            outcome: 'rejected',
            verdict: 'stale',
            original_statement: 'Claim 7',
            replacement_statement: null,
            unit_ids: ['unit-7'],
            source_refs: [rejected.sources[0]!.source_ref],
          }],
        },
      },
    } as unknown as ObjectWikiPage

    const result = presentContactWiki(page)

    expect(result.raw_units).toEqual({ count: 1, unit_ids: ['unit-7'] })
    expect(result.source_register).toMatchObject({
      count: 1,
      entries: [{ source_ref: rejected.sources[0]!.source_ref }],
    })
  })
})
