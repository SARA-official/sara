// The text and the cards keep the numbers of the original headings, including gaps.
// Never renumber prose, ranges, quotes, code, or the user's own bracketed text.
import type { CitationSelections } from './knowledgeCitations'
import { otherContactRef } from './recordHandles'

export function numberPerAnswer<T extends { content: string; details?: string; sources: unknown[] }>(answer: T, selections: CitationSelections = []): T {
  const numbers = new Map<string, number | null>()
  selections.forEach((source, i) => {
    const id = source?.entity_id
    if (id) numbers.set(id, numbers.has(id) ? null : i + 1)
  })
  const numbered: unknown[] = [], unnumbered: unknown[] = [], taken = new Set<number>()
  for (const card of answer.sources) {
    const id = card && typeof card === 'object' && 'entity_id' in card ? card.entity_id : undefined
    const number = typeof id === 'string' ? numbers.get(id) ?? numbers.get(otherContactRef(id)) : undefined
    if (number) {
      taken.add(number)
      numbered.push({ ...(card as object), citation_number: number })
    } else unnumbered.push(card)
  }
  if (!numbered.length) return answer
  // The UI uses a card's position when it has no heading. Leave such cards in free
  // positions so they cannot collide with a cited number and renumber the list.
  let cited = numbered.length, other = unnumbered.length
  const sources = [...answer.sources]
  for (let n = sources.length; n; n--)
    sources[n - 1] = other && !taken.has(n) ? unnumbered[--other] : numbered[--cited]
  return { ...answer, sources }
}
