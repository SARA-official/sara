/**
 * Why the sources rail has nothing — or not everything — to show.
 *
 * "Empty" alone is never enough on this screen: a state names what is missing. The three reasons
 * are distinct situations and the order they are decided in is the point.
 *
 * 1. **no_turn_selected** — the reader has not opened a turn's sources. Nothing is wrong.
 * 2. **partial_coverage** — the backend said its coverage of this turn is partial. This outranks an
 *    empty list, because "we found nothing and stopped looking" and "we found nothing" are not the
 *    same disclosure, and the gap panel is what says which one it is.
 * 3. **no_sources** — a turn is open, the backend reported complete coverage, and it cited nothing.
 *
 * Coverage is read from the backend's projection only. A turn with no projection makes no coverage
 * claim at all, and the absence is never read as "complete".
 */

import type { SourcesRailEmptyReason } from '../panes/sources/SourcesRail'
import type { ChatMessageCoverage } from './read-model'

export interface ChatSourcesStateInput {
  /** The turn whose sources the rail is showing, or null when none is selected. */
  messageId: string | null
  /** How many sources that turn cited, after the non-displayable run pointers are dropped. */
  sourceCount: number
  /** The backend's coverage projection for that turn, or null when it published none. */
  coverage: ChatMessageCoverage | null
}

export function sourcesEmptyReason(input: ChatSourcesStateInput): SourcesRailEmptyReason | null {
  if (!input.messageId) return 'no_turn_selected'
  if (input.coverage?.status === 'partial') return 'partial_coverage'
  if (input.sourceCount === 0) return 'no_sources'
  return null
}

/**
 * The backend's own sentence about what partial coverage is missing, or null.
 *
 * Only ever produced for a partial turn: the detail belongs to the partial state, and carrying it
 * anywhere else would attach a run's status sentence to a complete result.
 */
export function partialCoverageDetail(coverage: ChatMessageCoverage | null): string | null {
  if (coverage?.status !== 'partial') return null
  return coverage.detail
}
