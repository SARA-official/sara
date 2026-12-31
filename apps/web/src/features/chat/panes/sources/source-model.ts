/**
 * Pure helpers for the sources rail.
 *
 * Nothing here reads a source's title, excerpt or any other free text: a source is classified only
 * from the backend's own `kind` / `entity_type` fields and from `purpose`. That keeps the rail on
 * the same rule as the message renderer — never infer meaning from content (6C.1).
 */

import type { IconName } from '@/design-system'

import type { ChatSourceView } from '../../model/read-model'

/** The three kinds the rail segments by. `all` is the unfiltered segment, not a kind. */
export type SourceKindKey = 'email' | 'file' | 'note'
export type SourceKindFilter = 'all' | SourceKindKey

/** Segment order, fixed by the design canon: All · Emails · Files · Notes. */
export const SOURCE_KIND_FILTERS: readonly SourceKindFilter[] = ['all', 'email', 'file', 'note']

/** Rows revealed per step. The canon reveals ten at a time and never moves loaded rows. */
export const SOURCE_PAGE_SIZE = 10

/** How close to the end of the loaded rows the reader gets before the next step is fetched. */
export const SOURCE_PREFETCH_DISTANCE_PX = 300

/**
 * Backend classification tokens mapped onto the rail's three kinds. A token the backend adds later
 * simply stays unclassified: it keeps its row and its place in `All`, and never guesses a segment.
 */
const KIND_BY_TOKEN: ReadonlyMap<string, SourceKindKey> = new Map([
  ['email', 'email'],
  ['emails', 'email'],
  ['mail', 'email'],
  ['message', 'email'],
  ['entity.email', 'email'],
  ['file', 'file'],
  ['files', 'file'],
  ['document', 'file'],
  ['documents', 'file'],
  ['attachment', 'file'],
  ['entity.file', 'file'],
  ['note', 'note'],
  ['notes', 'note'],
  ['memo', 'note'],
  ['entity.note', 'note'],
])

const ICON_BY_KIND: Readonly<Record<SourceKindKey, IconName>> = {
  email: 'entity.email',
  file: 'entity.file',
  note: 'entity.note',
}

/** Neutral glyph for a source the backend has not classified. It must not imply a kind. */
const UNCLASSIFIED_SOURCE_ICON: IconName = 'status.info'

function tokenKind(value: string | null): SourceKindKey | null {
  if (!value) return null
  return KIND_BY_TOKEN.get(value.trim().toLowerCase()) ?? null
}

/** The rail segment a source belongs to, or null when the backend did not classify it. */
export function sourceKind(source: ChatSourceView): SourceKindKey | null {
  return tokenKind(source.kind) ?? tokenKind(source.entityType)
}

export function sourceKindIcon(source: ChatSourceView): IconName {
  const kind = sourceKind(source)
  return kind ? ICON_BY_KIND[kind] : UNCLASSIFIED_SOURCE_ICON
}

export interface SourceKindCounts {
  all: number
  email: number
  file: number
  note: number
}

/**
 * Counts per segment. `all` is the true total, so an unclassified source is still counted once —
 * the balance line never adds up to less than what the turn actually cited.
 */
export function countSourceKinds(sources: readonly ChatSourceView[]): SourceKindCounts {
  const counts: SourceKindCounts = { all: sources.length, email: 0, file: 0, note: 0 }

  for (const source of sources) {
    const kind = sourceKind(source)
    if (kind) counts[kind] += 1
  }

  return counts
}

export function filterSourcesByKind(
  sources: readonly ChatSourceView[],
  filter: SourceKindFilter
): ChatSourceView[] {
  if (filter === 'all') return [...sources]
  return sources.filter((source) => sourceKind(source) === filter)
}

/**
 * The sources the backend recorded as a gap rather than as evidence (CHAT-016): a permanently
 * unavailable source and a deliberately excluded one are both disclosed, never dropped.
 */
export function coverageGapSources(sources: readonly ChatSourceView[]): ChatSourceView[] {
  return sources.filter(
    (source) => source.purpose === 'limitation' || source.purpose === 'exclusion'
  )
}

/** How many rows the next reveal step adds, given what is loaded and what is already shown. */
export function nextRevealCount(total: number, visible: number): number {
  return Math.max(0, Math.min(SOURCE_PAGE_SIZE, total - visible))
}
