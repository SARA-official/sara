/**
 * Pure reading of one `ObjectWikiPage` for the SingleContact v3 dossier tab.
 *
 * Core owns the presentation: `contact_presentation` carries the five chapters, their item counts,
 * one ordinal per claim and one per source (`ContactWikiPresentation`,
 * `apps/core/src/services/semantic-memory/wiki/contact-presentation/ContactWikiPresentation.ts`).
 * This module only looks those up. The fallback below exists for a page that arrives without the
 * block (a fixture, an older Core); it repeats Core's own ordering — home sections in chapter
 * order, sources sorted by `source_ref` — and counts only items the page actually carries.
 */

import type {
  ContactWikiPresentation,
  ObjectWikiPage,
  WikiItem,
  WikiSectionKey,
  WikiSourceCitation,
} from '@sara/contracts'

export type ChapterKey = ContactWikiPresentation['chapters'][number]['key']

/** Spec 09: identity → current → decisions/commitments → open points → surroundings. */
export const CHAPTERS: ReadonlyArray<{ key: ChapterKey; sections: readonly WikiSectionKey[] }> = [
  { key: 'identity', sections: ['identity'] },
  { key: 'current', sections: ['current', 'recent_changes'] },
  { key: 'decisions', sections: ['decisions', 'commitments'] },
  { key: 'issues', sections: ['open_loops', 'risks', 'questions'] },
  { key: 'surroundings', sections: ['relationships', 'environment'] },
]

/** Sections that re-list statements owned elsewhere; they never count as claims of their own. */
export const VIEW_SECTIONS: ReadonlySet<WikiSectionKey> = new Set(['recent_changes', 'sources'])

export interface RegisterEntry {
  ordinal: number
  source_ref: string
  label: string
  observed_at: string | null
  href: string | null
}

export interface DossierModel {
  chapters: Array<{
    key: ChapterKey
    /** Core's `item_count`: claims on this page under the chapter, views not counted twice. */
    count: number
    /** Home items in Core's order. */
    items: WikiItem[]
  }>
  /** Items of the `recent_changes` view, each paired with the home item that owns its units. */
  recent: Array<{ item: WikiItem; home: WikiItem | null }>
  recentMore: ObjectWikiPage['sections'][number]['more'] | null
  sourcesMore: ObjectWikiPage['sections'][number]['more'] | null
  register: RegisterEntry[]
  registerCount: number
  ordinalBySource: Map<string, number>
  /** Every unit behind the page, each with the home items it backs. */
  rawUnits: Array<{ unitId: string; items: WikiItem[] }>
  rawUnitCount: number
  claimCount: number
  /** Whether Core supplied the presentation, or this module had to repeat its ordering. */
  fromCore: boolean
  /** All eleven section keys were returned; if not, the page says so. */
  allSectionsPresent: boolean
}

function homeItems(page: ObjectWikiPage): Map<WikiSectionKey, WikiItem[]> {
  return new Map(
    page.sections
      .filter((section) => !VIEW_SECTIONS.has(section.key))
      .map((section) => [section.key, section.items])
  )
}

function fallbackRegister(page: ObjectWikiPage): RegisterEntry[] {
  const citations = new Map<string, WikiSourceCitation>()
  for (const section of page.sections) {
    if (VIEW_SECTIONS.has(section.key)) continue
    for (const item of section.items)
      for (const source of item.sources) citations.set(source.source_ref, source)
  }
  return [...citations.values()]
    .sort((a, b) => a.source_ref.localeCompare(b.source_ref))
    .map((source, index) => ({
      ordinal: index + 1,
      source_ref: source.source_ref,
      label: source.label,
      observed_at: source.observed_at,
      href: source.href,
    }))
}

export function readDossier(page: ObjectWikiPage, allSectionKeys: readonly string[]): DossierModel {
  const presentation = page.contact_presentation ?? null
  const home = homeItems(page)
  const byKey = new Map<string, WikiItem>()
  for (const items of home.values()) for (const item of items) byKey.set(item.item_key, item)

  const chapters = CHAPTERS.map((chapter) => {
    const core = presentation?.chapters.find((entry) => entry.key === chapter.key)
    if (core) {
      const items = core.items
        .slice()
        .sort((a, b) => a.ordinal - b.ordinal)
        .map((entry) => byKey.get(entry.item_key))
        .filter((item): item is WikiItem => Boolean(item))
      return { key: chapter.key, count: core.item_count, items }
    }
    const items = chapter.sections
      .filter((section) => !VIEW_SECTIONS.has(section))
      .flatMap((section) => home.get(section) ?? [])
    return { key: chapter.key, count: items.length, items }
  })

  const recentSection = page.sections.find((section) => section.key === 'recent_changes')
  const sourcesSection = page.sections.find((section) => section.key === 'sources')
  const recent = (recentSection?.items ?? []).map((item) => {
    const units = new Set(item.unit_ids)
    const owner =
      [...byKey.values()].find(
        (candidate) =>
          candidate.unit_ids.length === units.size &&
          candidate.unit_ids.every((unitId) => units.has(unitId))
      ) ?? null
    return { item, home: owner }
  })

  const register = presentation?.source_register.entries ?? fallbackRegister(page)
  const registerCount = presentation?.source_register.count ?? register.length
  const ordinalBySource = new Map(register.map((entry) => [entry.source_ref, entry.ordinal]))

  const unitOwners = new Map<string, WikiItem[]>()
  for (const item of byKey.values())
    for (const unitId of item.unit_ids)
      unitOwners.set(unitId, [...(unitOwners.get(unitId) ?? []), item])
  const unitIds = presentation?.raw_units.unit_ids ?? [...unitOwners.keys()].sort()
  const rawUnits = unitIds.map((unitId) => ({ unitId, items: unitOwners.get(unitId) ?? [] }))

  const returned = new Set(page.sections.map((section) => section.key))
  return {
    chapters,
    recent,
    recentMore: recentSection?.more ?? null,
    sourcesMore: sourcesSection?.more ?? null,
    register,
    registerCount,
    ordinalBySource,
    rawUnits,
    rawUnitCount: presentation?.raw_units.count ?? rawUnits.length,
    claimCount: chapters.reduce((sum, chapter) => sum + chapter.count, 0),
    fromCore: Boolean(presentation),
    allSectionsPresent: allSectionKeys.every((key) => returned.has(key as WikiSectionKey)),
  }
}

/**
 * The home item a source can be peeked through. The evidence route matches `item_key` only against
 * home sections, so a source cited solely by a view keeps `null` and the peek says so honestly.
 */
export function citingItems(model: DossierModel, sourceRef: string): WikiItem[] {
  return model.chapters.flatMap((chapter) =>
    chapter.items.filter((item) => item.sources.some((source) => source.source_ref === sourceRef))
  )
}

/** Summary lineage can cite only supported home items, never catalogue or change-log copies. */
export function summarySources(page: ObjectWikiPage): {
  citations: Array<{ source: WikiSourceCitation; item: WikiItem }>
  unresolved: boolean
} {
  const units = new Set(page.summary?.unit_ids ?? [])
  const resolved = new Set<string>()
  const citations = new Map<string, { source: WikiSourceCitation; item: WikiItem }>()
  for (const items of homeItems(page).values()) {
    for (const item of items) {
      if (
        item.support_state !== 'supported' ||
        item.contested ||
        item.confirmation_state === 'user_rejected' ||
        !item.unit_ids.length ||
        !item.unit_ids.every((unitId) => units.has(unitId)) ||
        !item.sources.length
      ) {
        continue
      }
      for (const unitId of item.unit_ids) if (units.has(unitId)) resolved.add(unitId)
      for (const source of item.sources) {
        if (!citations.has(source.source_ref)) citations.set(source.source_ref, { source, item })
      }
    }
  }
  return {
    citations: [...citations.values()],
    unresolved: units.size === 0 || [...units].some((unitId) => !resolved.has(unitId)),
  }
}

export type StatementTone = 'default' | 'attention' | 'open' | 'conflict'

/**
 * The dot colour, always paired with a written label (spec 09/14: never colour alone). It is
 * derived from the three states Core reports and adds no fourth vocabulary of its own.
 */
export function statementTone(item: WikiItem): StatementTone {
  if (
    item.contested ||
    item.support_state === 'contradicted' ||
    item.support_state === 'not_supported' ||
    item.confirmation_state === 'user_rejected'
  )
    return 'conflict'
  if (item.confirmation_state === 'review_required' || item.support_state === 'partially_supported')
    return 'attention'
  if (item.support_state === 'unknown') return 'open'
  return 'default'
}

/** Whether the page's coverage lets it say "nothing" about a heading. */
export function coverageIsComplete(page: ObjectWikiPage): boolean {
  const participation = page.coverage.participation ?? null
  return (
    page.coverage.complete &&
    participation !== null &&
    participation.omitted === 0 &&
    page.coverage.omitted.length === 0 &&
    page.limitations.length === 0 &&
    !page.limitations_truncated
  )
}

/** A timestamp from the page, or null when absent or unparseable. */
export function parsedTime(value: string | null | undefined): Date | null {
  if (!value) return null
  const parsed = new Date(value)
  return Number.isNaN(parsed.getTime()) ? null : parsed
}
