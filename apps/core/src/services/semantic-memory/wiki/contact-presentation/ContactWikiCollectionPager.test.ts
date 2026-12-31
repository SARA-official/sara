import { describe, expect, it } from 'vitest'
import type { ObjectWikiPage } from '@sara/contracts'
import { ContactWikiCursorError, pageContactWikiCollection } from './ContactWikiCollectionPager'

const page = {
  projection: { projection_id: '00000000-0000-4000-8000-000000000001' },
  generation: { fingerprint: 'a'.repeat(64) },
  sections: [
    {
      key: 'identity',
      items: Array.from({ length: 501 }, (_, index) => ({
        item_key: `wi_${index}`,
        section: 'identity',
        unit_ids: [`unit-${index}`],
        sources: [
          {
            source_ref: `email_message:${String(index).padStart(36, '0')}`,
            label: `Source ${index}`,
            observed_at: null,
            href: null,
          },
        ],
      })),
    },
  ],
  coverage: {
    omitted: [
      {
        reason: 'unit_budget_exceeded',
        count: 501,
        unit_ids: Array.from({ length: 50 }, (_, index) => `missing-${index}`),
        unit_ids_truncated: true,
      },
    ],
  },
} as unknown as ObjectWikiPage

describe('contact Wiki collection continuation', () => {
  it('reaches every source and raw unit beyond 500 without changing ordinals', () => {
    for (const collection of ['sources', 'raw_units'] as const) {
      const seen: unknown[] = []
      let cursor: string | undefined
      do {
        const result = pageContactWikiCollection({ page, collection, cursor, limit: 100 })
        seen.push(...result.entries)
        cursor = result.page_info.next_cursor ?? undefined
        expect(result.count).toBe(501)
        expect(result.complete).toBe(true)
      } while (cursor)
      expect(seen).toHaveLength(501)
    }
    const first = pageContactWikiCollection({ page, collection: 'sources', limit: 100 })
    const last = pageContactWikiCollection({
      page,
      collection: 'sources',
      cursor: first.page_info.next_cursor!,
      limit: 100,
    })
    expect(first.entries[0]).toMatchObject({ ordinal: 1 })
    expect(last.entries[0]).toMatchObject({ ordinal: 101 })
  })

  it('rejects cursor reuse for another collection or projection and discloses truncated omission ids', () => {
    const first = pageContactWikiCollection({ page, collection: 'sources', limit: 25 })
    expect(() =>
      pageContactWikiCollection({
        page,
        collection: 'raw_units',
        limit: 25,
        cursor: first.page_info.next_cursor!,
      })
    ).toThrow(ContactWikiCursorError)
    expect(() =>
      pageContactWikiCollection({
        page: {
          ...page,
          projection: {
            projection_id: '00000000-0000-4000-8000-000000000002',
            head_version: 2,
            unit_set_hash: 'other',
          },
        },
        collection: 'sources',
        limit: 25,
        cursor: first.page_info.next_cursor!,
      })
    ).toThrow(ContactWikiCursorError)
    const omissions = pageContactWikiCollection({ page, collection: 'omissions', limit: 25 })
    expect(omissions).toMatchObject({
      count: 501,
      complete: false,
      limitation: 'omission_ids_truncated',
      page_info: { has_more: false },
    })
  })
})
