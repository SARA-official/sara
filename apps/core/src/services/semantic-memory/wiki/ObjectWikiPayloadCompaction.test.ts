import { describe, expect, it } from 'vitest'

import type { ObjectWikiPage, WikiItem, WikiSectionKey, WikiSourceCitation } from '@sara/contracts'
import { WIKI_SECTION_KEYS } from '@sara/contracts'

import { computeWikiItemKey } from './ObjectWikiIdentity'
import {
  OBJECT_WIKI_PAYLOAD_COMPACTION_VERSION,
  OBJECT_WIKI_STORED_CONTENT_MAX_BYTES,
  compactObjectWikiContent,
  expandObjectWikiContent,
  objectWikiStoredContentBytes,
} from './ObjectWikiPayloadCompaction'
import type { ObjectWikiPersistedContent } from './ObjectWikiProjectionContracts'

const UNIT = (n: number) => `${'0'.repeat(8 - String(n).length)}${n}-0000-4000-8000-000000000000`
const HEAD = (n: number) => `${n}`.padStart(2, '0').repeat(32)
/** A distinct 64-hex head hash per unit index, so every unit's head differs from every other. */
const HEAD_HEX = (n: number) => n.toString(16).padStart(4, '0').repeat(16)

function citation(n: number): WikiSourceCitation {
  return {
    source_ref: `email_message:${UNIT(n)}`,
    object_type: 'email_message',
    label: `E-Mail · a subject long enough to be worth storing once · ${n} Sept 2026 04:21`,
    observed_at: `2026-09-0${(n % 9) + 1}T02:21:32.206Z`,
    href: null,
  }
}

/** Shaped exactly like `ObjectWikiRenderer.buildItem`, field for field and in its order. */
function item(section: WikiSectionKey, units: number[], citations: number[]): WikiItem {
  const unitIds = units.map(UNIT).sort()
  return {
    item_key: computeWikiItemKey(section, unitIds),
    section,
    statement: `attribute: something recorded about unit ${units.join('+')}. (fields: {})`,
    rendering: 'deterministic',
    unit_ids: unitIds,
    unit_heads: unitIds.map((unitId, index) => ({
      unit_id: unitId,
      head_key_hash: HEAD(units[index]!),
      head_version: 1,
    })),
    support_state: 'supported',
    confirmation_state: 'system_confirmed',
    contested: false,
    observed_at: '2026-02-03T12:06:55.000Z',
    valid_from: null,
    valid_until: null,
    limitations: [],
    sources: citations.map(citation),
    last_revision_id: null,
  }
}

/** The renderer's own recipe for a `recent_changes` entry: the home item, re-keyed. */
function asRecentChange(home: WikiItem): WikiItem {
  return {
    ...home,
    item_key: computeWikiItemKey('recent_changes', home.unit_ids),
    section: 'recent_changes',
  }
}

function page(
  sectionItems: Partial<Record<WikiSectionKey, WikiItem[]>>
): ObjectWikiPersistedContent {
  const sections: ObjectWikiPage['sections'] = WIKI_SECTION_KEYS.map((key) => ({
    key,
    items: sectionItems[key] ?? [],
  }))
  return {
    schema: 'object_wiki.contact.v1',
    record_type: 'object_wiki',
    subject: {
      object_type: 'contact',
      object_id: UNIT(90),
      object_ref_id: UNIT(91),
      display_name: 'Nora Sonntag',
    },
    language: 'en',
    summary: { statement: 'Who this person is.', unit_ids: [UNIT(1)] },
    sections,
    coverage: {
      unit_count: 3,
      source_count: 2,
      contested_count: 0,
      omitted: [],
      complete: true,
    },
    limitations: [],
    generation: {
      state: 'current',
      reason: null,
      generated_at: '2026-09-06T04:00:00.000Z',
      fingerprint: 'f'.repeat(64),
      prompt_version: 'object-wiki-generation.v5',
      renderer_version: 'object-wiki-renderer.v7',
      model: { provider: 'deepseek', name: 'deepseek-v4-flash' },
      llm_items_accepted: 0,
      llm_items_dropped: {},
      deterministic_items: 3,
    },
  } as ObjectWikiPersistedContent
}

/**
 * A page of the REAL measured shape, generated deterministically.
 *
 * The toy page above proves the mechanics; this one proves them at the size and mix the compaction
 * exists for. It reproduces every property of the owner tenant's `object_wiki.contact.v1` head
 * measured on 2026-09-06 (105 units, 145 items, 188,227 B) without carrying one byte of its
 * content: 120 units across eight home sections, a `sources` index, a 40-entry `recent_changes`
 * view in which every entry is a verbatim copy of a home item (the case the reference encoding is
 * for), citations shared by many items, head-less units, German umlauts and emoji so the byte
 * comparison is a UTF-8 comparison, and one item whose optional fields are absent rather than null.
 *
 * Seeded arithmetic, no randomness: the same page every run, so a byte comparison is a real
 * assertion rather than a coin flip.
 *
 * One property it deliberately CANNOT express: two items carrying different `head_key_hash` values
 * for the SAME `unit_id`. The renderer derives `unit_heads` from the unit, so within one page a
 * unit has exactly one head — which is what lets the stored table be keyed by `unit_id`. Heads
 * differ per unit here, and that is the only way they can differ.
 */
const REAL_SHAPE_UNITS = 120
const REAL_SHAPE_CITATIONS = 30
const REAL_SHAPE_RECENT_CHANGES = 40
const HOME_SECTIONS: readonly WikiSectionKey[] = [
  'identity',
  'current',
  'decisions',
  'commitments',
  'open_loops',
  'risks',
  'relationships',
  'questions',
]

/** Deterministic 32-bit mixer; stands in for a seeded RNG without being one. */
function mix(seed: number): number {
  let value = (seed * 2654435761) >>> 0
  value ^= value >>> 15
  value = (value * 2246822519) >>> 0
  return value >>> 0
}

function realShapeCitation(index: number): WikiSourceCitation {
  return {
    source_ref: `email_message:${UNIT(500 + index)}`,
    object_type: index % 5 === 0 ? 'chat_thread' : 'email_message',
    label: `E-Mail · Rückfrage zur Jahresprämie für Groß- und Außenhandel 📧 · ${index} Sept 2026 04:21`,
    observed_at: `2026-09-${String((index % 28) + 1).padStart(2, '0')}T02:21:32.206Z`,
    href: index % 7 === 0 ? `/mail/${UNIT(500 + index)}` : null,
  }
}

function realShapeItem(section: WikiSectionKey, seed: number, unitIndexes: number[]): WikiItem {
  const unitIds = unitIndexes.map(UNIT).sort()
  const citationCount = 1 + (mix(seed) % 3)
  const item: Record<string, unknown> = {
    item_key: computeWikiItemKey(section, unitIds),
    section,
    statement:
      `attribut: Größe der Förderzusage für Nora Sonntag — Bezirksstelle Mödling 🏛️ ` +
      `(Einheit ${unitIndexes.join('+')}, straße/übergabe/weiß)`,
    rendering: seed % 6 === 0 ? 'llm' : 'deterministic',
    unit_ids: unitIds,
    unit_heads: unitIds.flatMap((unitId, position) => {
      const unitIndex = unitIndexes[position]!
      // Every eleventh unit is head-less (a historical occurrence): it has no
      // head row at all, so it must be absent from the stored table and from the rebuilt array.
      return unitIndex % 11 === 0
        ? []
        : [
            {
              unit_id: unitId,
              head_key_hash: HEAD_HEX(unitIndex),
              head_version: 1 + (unitIndex % 4),
            },
          ]
    }),
    support_state: seed % 9 === 0 ? 'partially_supported' : 'supported',
    confirmation_state: seed % 5 === 0 ? 'user_confirmed' : 'system_confirmed',
    contested: seed % 13 === 0,
    observed_at: `2026-0${1 + (seed % 8)}-${String((seed % 27) + 1).padStart(2, '0')}T12:06:55.000Z`,
    valid_from:
      seed % 4 === 0 ? `2026-01-${String((seed % 27) + 1).padStart(2, '0')}T00:00:00.000Z` : null,
    valid_until: null,
    limitations: seed % 8 === 0 ? ['LEGACY_UNVERSIONED_LINEAGE'] : [],
    sources: Array.from({ length: citationCount }, (_, offset) =>
      realShapeCitation((seed + offset * 7) % REAL_SHAPE_CITATIONS)
    ),
    last_revision_id: null,
  }
  // One item carries the optional fields as ABSENT keys rather than nulls — a page written by an
  // older renderer, and the case where a decoder that re-emits every key would change the bytes.
  if (seed === 3) {
    delete item.valid_from
    delete item.valid_until
    delete item.limitations
    delete item.last_revision_id
  }
  return item as unknown as WikiItem
}

function realShapePage(): ObjectWikiPersistedContent {
  const homeItems: WikiItem[] = []
  let seed = 1
  for (let unitIndex = 0; unitIndex < REAL_SHAPE_UNITS; unitIndex += 1) {
    const section = HOME_SECTIONS[unitIndex % HOME_SECTIONS.length]!
    // Every ninth item merges three units, like an accepted LLM item citing several.
    const merged = unitIndex % 9 === 0 && unitIndex + 2 < REAL_SHAPE_UNITS
    homeItems.push(
      realShapeItem(section, seed, merged ? [unitIndex, unitIndex + 1, unitIndex + 2] : [unitIndex])
    )
    seed += 1
  }

  const bySection: Partial<Record<WikiSectionKey, WikiItem[]>> = {}
  for (const homeItem of homeItems) {
    bySection[homeItem.section] = [...(bySection[homeItem.section] ?? []), homeItem]
  }

  // The citation index: one item per citation, each owning the units that cite it.
  bySection.sources = Array.from({ length: REAL_SHAPE_CITATIONS }, (_, index) => {
    const owned = homeItems
      .filter((homeItem) =>
        homeItem.sources.some((c) => c.source_ref === realShapeCitation(index).source_ref)
      )
      .flatMap((homeItem) => homeItem.unit_ids)
    const unitIndexes = [...new Set(owned)].sort().map((unitId) => Number(unitId.slice(0, 8)))
    return realShapeItem('sources', 400 + index, unitIndexes.length ? unitIndexes : [index])
  })

  // The recency view: the newest home items, copied verbatim and re-keyed — all 40 are references.
  bySection.recent_changes = homeItems.slice(0, REAL_SHAPE_RECENT_CHANGES).map(asRecentChange)

  const base = page(bySection)
  return {
    ...base,
    coverage: {
      ...base.coverage,
      unit_count: REAL_SHAPE_UNITS,
      source_count: REAL_SHAPE_CITATIONS,
      contested_count: homeItems.filter((homeItem) => homeItem.contested).length,
      // The rule-#1 disclosure carries ids, and at this size it is a real share of the payload —
      // so the page under test carries it rather than an empty list.
      omitted: [
        {
          reason: 'participant_thread_budget_exceeded',
          count: 12,
          thread_ids: Array.from({ length: 12 }, (_, index) => UNIT(700 + index)),
        },
        {
          reason: 'unit_budget_exceeded',
          count: 24,
          unit_ids: Array.from({ length: 24 }, (_, index) => UNIT(800 + index)),
        },
      ],
      complete: false,
    },
  } as ObjectWikiPersistedContent
}

describe('object wiki payload compaction', () => {
  const identityItem = item('identity', [1], [1, 2])
  const currentItem = item('current', [2, 3], [2])
  const sourceItem = item('sources', [1, 2, 3], [1])
  const served = page({
    identity: [identityItem],
    current: [currentItem],
    recent_changes: [asRecentChange(identityItem), asRecentChange(currentItem)],
    sources: [sourceItem],
  })

  it('round-trips a page to the same bytes it was rendered as', () => {
    const stored = compactObjectWikiContent(served)

    // Byte equality, not deep equality: the page is what gets encrypted, and a reader that
    // re-serializes it must not see a different payload than the renderer produced.
    expect(JSON.stringify(expandObjectWikiContent(stored))).toBe(JSON.stringify(served))
  })

  it('5.62 retains each reviewed work state and legacy absence through storage and recent mirrors', () => {
    for (const work_state of ['completed', 'pending', 'mixed', 'unknown', 'not_applicable'] as const) {
      const home = { ...currentItem, work_state }
      const original = page({ current: [home], recent_changes: [asRecentChange(home)] })
      const expanded = expandObjectWikiContent(compactObjectWikiContent(original))
      expect(JSON.stringify(expanded)).toBe(JSON.stringify(original))
    }
    const legacy = expandObjectWikiContent(compactObjectWikiContent(served)) as ObjectWikiPersistedContent
    expect(legacy.sections.find(section => section.key === 'current')!.items[0]).not.toHaveProperty('work_state')
  })

  it('round-trips every canonical original statement without changing its item lineage', () => {
    const originalStatements = currentItem.unit_ids.map((unitId, index) => ({
      unit_id: unitId,
      statement: `Canonical original statement ${index + 1}`,
    }))
    const withOriginals: WikiItem = {
      item_key: currentItem.item_key,
      section: currentItem.section,
      statement: currentItem.statement,
      rendering: currentItem.rendering,
      unit_ids: currentItem.unit_ids,
      original_statements: originalStatements,
      unit_heads: currentItem.unit_heads,
      support_state: currentItem.support_state,
      confirmation_state: currentItem.confirmation_state,
      contested: currentItem.contested,
      observed_at: currentItem.observed_at,
      valid_from: currentItem.valid_from,
      valid_until: currentItem.valid_until,
      limitations: currentItem.limitations,
      sources: currentItem.sources,
      last_revision_id: currentItem.last_revision_id,
    }
    const source = page({ current: [withOriginals] })

    const expanded = expandObjectWikiContent(compactObjectWikiContent(source))

    expect(JSON.stringify(expanded)).toBe(JSON.stringify(source))
    expect((expanded as ObjectWikiPersistedContent).sections
      .find((section) => section.key === 'current')?.items[0]?.original_statements)
      .toEqual(originalStatements)
  })

  it('round-trips persisted semantic review history without changing its fields', () => {
    const reviewed: ObjectWikiPersistedContent = {
      ...served,
      generation: {
        ...served.generation,
        semantic_review: {
          schema: 'object_wiki.semantic_review.v1',
          reviewed_at: '2026-10-20T20:00:00.000Z',
          events: [{
            candidate_id: `item:${currentItem.item_key}`,
            outcome: 'reworded',
            verdict: 'stale',
            original_statement: 'This is currently planned.',
            replacement_statement: 'This was planned in September 2026.',
            unit_ids: [...currentItem.unit_ids],
            source_refs: currentItem.sources.map((source) => source.source_ref),
          }],
        },
      },
    }

    const expanded = expandObjectWikiContent(compactObjectWikiContent(reviewed)) as ObjectWikiPersistedContent

    expect(expanded.generation.semantic_review).toEqual(reviewed.generation.semantic_review)
  })

  it('stores each citation and each unit head once, and each recent change as a reference', () => {
    const stored = compactObjectWikiContent(served) as unknown as {
      payload_compaction: {
        version: number
        citations: WikiSourceCitation[]
        unit_heads: Array<[string, string, number]>
      }
      sections: Array<{ key: WikiSectionKey; items: unknown[] }>
    }

    expect(stored.payload_compaction.version).toBe(OBJECT_WIKI_PAYLOAD_COMPACTION_VERSION)
    // Two distinct citations across four items that carry five citation copies between them.
    expect(stored.payload_compaction.citations.map((entry) => entry.source_ref)).toEqual([
      citation(1).source_ref,
      citation(2).source_ref,
    ])
    // Three distinct units; the head hash of unit 1 appears in three items in the served page.
    expect(stored.payload_compaction.unit_heads).toHaveLength(3)
    expect(JSON.stringify(stored).split(HEAD(1)).length - 1).toBe(1)

    const recent = stored.sections.find((section) => section.key === 'recent_changes')!
    expect(recent.items).toEqual([{ r: identityItem.item_key }, { r: currentItem.item_key }])
    // The `sources` section is NOT a copy of one home item, so it keeps its own item.
    const sources = stored.sections.find((section) => section.key === 'sources')!
    expect(sources.items).toHaveLength(1)
    expect(sources.items[0]).toMatchObject({ item_key: sourceItem.item_key })
  })

  it('is smaller than what it replaces', () => {
    expect(objectWikiStoredContentBytes(compactObjectWikiContent(served))).toBeLessThan(
      objectWikiStoredContentBytes(served)
    )
    expect(OBJECT_WIKI_STORED_CONTENT_MAX_BYTES).toBe(262_144)
  })

  it('returns a page stored before the compaction unchanged', () => {
    // No `payload_compaction` key: every page written before. The decoder has to
    // accept both shapes, because nothing rewrites those rows.
    expect(JSON.stringify(expandObjectWikiContent(served))).toBe(JSON.stringify(served))
  })

  it('keeps a recent change that has no home twin as a whole item', () => {
    const orphan = { ...asRecentChange(item('identity', [7], [1])), statement: 'edited elsewhere' }
    const stored = compactObjectWikiContent(
      page({ identity: [identityItem], recent_changes: [orphan] })
    ) as unknown as { sections: Array<{ key: WikiSectionKey; items: unknown[] }> }
    const recent = stored.sections.find((section) => section.key === 'recent_changes')!

    expect(recent.items[0]).toMatchObject({ statement: 'edited elsewhere' })
    expect(
      (expandObjectWikiContent(stored) as ObjectWikiPersistedContent).sections.find(
        (section) => section.key === 'recent_changes'
      )!.items[0]
    ).toEqual(orphan)
  })

  it('round-trips a real-shaped page byte for byte and brings it under the CHECK bound', () => {
    const realPage = realShapePage()
    const items = realPage.sections.reduce((total, section) => total + section.items.length, 0)
    expect(realPage.coverage.unit_count).toBeGreaterThanOrEqual(105)
    expect(items).toBeGreaterThanOrEqual(145)

    const stored = compactObjectWikiContent(realPage)
    const servedBytes = objectWikiStoredContentBytes(realPage)
    const storedBytes = objectWikiStoredContentBytes(stored)
    const sizes = `stored ${storedBytes} B vs served ${servedBytes} B, bound ${OBJECT_WIKI_STORED_CONTENT_MAX_BYTES} B`

    // Byte equality on the SERIALIZED page, not deep equality: the page is what gets encrypted,
    // and an absent optional key must stay absent rather than come back as an explicit null.
    expect(
      JSON.stringify(expandObjectWikiContent(stored)),
      `real-shaped page did not round-trip (${sizes})`
    ).toBe(JSON.stringify(realPage))
    expect(storedBytes, `stored payload exceeds the CHECK bound (${sizes})`).toBeLessThan(
      OBJECT_WIKI_STORED_CONTENT_MAX_BYTES
    )
    expect(storedBytes, `compaction did not compact (${sizes})`).toBeLessThan(servedBytes)
    // The defect this PR fixes, as an assertion: a page of this shape does NOT fit the CHECK the
    // way the renderer emits it, and does fit once it is stored the way this module stores it.
    // Measured on the generated page: 290,790 B served, 130,942 B stored, bound 262,144 B.
    expect(
      servedBytes,
      `the fixture no longer reproduces the defect — it fits the bound uncompacted (${sizes})`
    ).toBeGreaterThan(OBJECT_WIKI_STORED_CONTENT_MAX_BYTES)

    // The view really is stored as references, which is where a real-shaped page pays for itself.
    const recent = (
      stored as unknown as { sections: Array<{ key: WikiSectionKey; items: unknown[] }> }
    ).sections.find((section) => section.key === 'recent_changes')!
    expect(recent.items).toHaveLength(REAL_SHAPE_RECENT_CHANGES)
    expect(recent.items.every((entry) => typeof (entry as { r?: string }).r === 'string')).toBe(
      true
    )
  })

  it('round-trips an item truncation flag rather than dropping it on the way back', () => {
    // `expandObjectWikiContent` rebuilds an item field by field, so a field it does not name is
    // silently deleted on the read path — which would turn a disclosed cut back into a silent one
    // for every page that has been persisted and read again.
    // Field for field in `buildItem`'s order, like `item()` above: each optional flag sits directly
    // after the field it qualifies, which is the order an expanded page must serialize back to.
    const base = item('identity', [7], [1])
    const cut: WikiItem = {
      item_key: base.item_key,
      section: base.section,
      statement: base.statement,
      statement_truncated: true,
      rendering: base.rendering,
      unit_ids: base.unit_ids,
      unit_heads: base.unit_heads,
      support_state: base.support_state,
      confirmation_state: base.confirmation_state,
      contested: base.contested,
      observed_at: base.observed_at,
      valid_from: base.valid_from,
      valid_until: base.valid_until,
      limitations: ['ONE'],
      limitations_truncated: true,
      sources: base.sources,
      last_revision_id: base.last_revision_id,
    }
    const cutPage = page({ identity: [cut] })

    const expanded = expandObjectWikiContent(compactObjectWikiContent(cutPage))

    expect(JSON.stringify(expanded)).toBe(JSON.stringify(cutPage))
    const roundTripped = (expanded as ObjectWikiPersistedContent).sections.find(
      (section) => section.key === 'identity'
    )!.items[0]!
    expect(roundTripped.statement_truncated).toBe(true)
    expect(roundTripped.limitations_truncated).toBe(true)
  })

  it('refuses a reference it cannot resolve rather than dropping a line from the page', () => {
    const stored = compactObjectWikiContent(served) as unknown as {
      sections: Array<{ key: WikiSectionKey; items: unknown[] }>
    }
    stored.sections.find((section) => section.key === 'recent_changes')!.items = [{ r: 'wi_gone' }]

    expect(() => expandObjectWikiContent(stored)).toThrow('OBJECT_WIKI_COMPACTION_REF_UNRESOLVED')
  })
})
