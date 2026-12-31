import type { ContactWikiPresentation, ObjectWikiPage, WikiSectionKey } from '@sara/contracts'

const HOME_CHAPTERS = [
  { key: 'identity', sections: ['identity'] },
  { key: 'current', sections: ['current', 'recent_changes'] },
  { key: 'decisions', sections: ['decisions', 'commitments'] },
  { key: 'issues', sections: ['open_loops', 'risks', 'questions'] },
  { key: 'surroundings', sections: ['relationships', 'environment'] },
] as const satisfies ReadonlyArray<{
  key: ContactWikiPresentation['chapters'][number]['key']
  sections: readonly WikiSectionKey[]
}>

/** A view may repeat an item; only its home section contributes to claim and source counts. */
export function presentContactWiki(page: ObjectWikiPage): ContactWikiPresentation {
  const home = page.sections.filter(
    (section) => section.key !== 'recent_changes' && section.key !== 'sources'
  )
  const bySection = new Map(home.map((section) => [section.key, section.items]))
  let itemOrdinal = 0
  const chapters = HOME_CHAPTERS.map((chapter) => {
    const items = chapter.sections.flatMap((section) =>
      (bySection.get(section) ?? []).map((item) => ({
        item_key: item.item_key,
        section,
        ordinal: ++itemOrdinal,
      }))
    )
    return { key: chapter.key, sections: [...chapter.sections], item_count: items.length, items }
  })
  const citations = new Map(
    page.sections
      .flatMap((section) => section.items.flatMap((item) => item.sources))
      .map((citation) => [citation.source_ref, citation])
  )
  const entries = [...citations.values()]
    .sort((a, b) => a.source_ref.localeCompare(b.source_ref))
    .map((citation, index) => ({
      ordinal: index + 1,
      source_ref: citation.source_ref,
      label: citation.label,
      observed_at: citation.observed_at,
      href: citation.href,
    }))
  const unitIds = [
    ...new Set([
      ...home.flatMap((section) => section.items.flatMap((item) => item.unit_ids)),
      ...(page.generation.semantic_review?.events.flatMap((event) => event.unit_ids) ?? []),
    ]),
  ].sort()
  const omitted = page.coverage.omitted
  return {
    chapters,
    source_register: { count: entries.length, entries },
    omissions: {
      count: omitted.reduce((sum, entry) => sum + entry.count, 0),
      listed_id_count: omitted.reduce(
        (sum, entry) => sum + (entry.unit_ids?.length ?? 0) + (entry.thread_ids?.length ?? 0),
        0
      ),
      ids_truncated: omitted.some(
        (entry) => entry.unit_ids_truncated || entry.thread_ids_truncated
      ),
    },
    raw_units: { count: unitIds.length, unit_ids: unitIds },
  }
}
