/**
 * Work items that arrive from more than one source, and the rules for keeping them one thing.
 *
 * Three decisions here are worth stating, because each one is a failure that is easy to ship and
 * hard to notice afterwards:
 *
 * **Identity is a source reference, never a resemblance.** Two items are the same item when they
 * carry the same `(source, externalId)`, not when their titles match. Deduplicating by title is how
 * two different issues quietly become one, and the merge is unrecoverable — nobody can later tell
 * which fields came from which issue.
 *
 * **A person's edit is an instruction; a sync is an observation.** A field last set manually is not
 * overwritten by an automated source, even when the automated update is newer. Pure
 * last-write-wins means a background sync silently reverts the correction someone just made, and
 * the only visible symptom is a user who stops trusting the field.
 *
 * **An unmapped status stays unmapped.** A source status this vocabulary does not know is reported
 * as `unknown` with the original string kept, never coerced to the nearest plausible value. Coercion
 * produces a board that looks complete and is wrong, and the wrongness is invisible precisely where
 * it matters — in the count of what is done.
 *
 * Nothing here reads a clock or performs I/O.
 */

export type WorkItemSource = 'manual' | 'sara' | 'github' | 'custom'

export interface SourceRef {
  readonly source: WorkItemSource
  readonly externalId: string
}

export type WorkItemStatus = 'open' | 'in_progress' | 'blocked' | 'done' | 'unknown'
export type WorkItemType = 'task' | 'bug' | 'feature' | 'incident' | 'unknown'
export type WorkItemSeverity = 'none' | 'low' | 'medium' | 'high' | 'critical' | 'unknown'
export type WorkItemPriority = 'none' | 'low' | 'medium' | 'high' | 'urgent' | 'unknown'

export interface FieldValue<T> {
  readonly value: T
  readonly source: WorkItemSource
  readonly observedAtMs: number
}

export interface WorkItemLink {
  readonly url: string
  readonly label: string
  readonly source: WorkItemSource
}

export interface WorkItem {
  readonly id: string
  /** Every source reference that resolves to this item. Grows when two items are merged. */
  readonly refs: readonly SourceRef[]
  readonly title: FieldValue<string>
  readonly status: FieldValue<WorkItemStatus>
  /** The status string the source used, kept whether or not it mapped. */
  readonly rawStatus: string
  /** Optional until a source adapter observes this classification. */
  readonly type?: FieldValue<WorkItemType>
  readonly rawType?: string
  /** Optional until a source adapter observes this classification. */
  readonly severity?: FieldValue<WorkItemSeverity>
  readonly rawSeverity?: string
  /** Optional until a source adapter observes this classification. */
  readonly priority?: FieldValue<WorkItemPriority>
  readonly rawPriority?: string
  /** Source-attributed links, deduplicated by their stable URL. */
  readonly links?: readonly WorkItemLink[]
}

export interface WorkItemObservation {
  readonly ref: SourceRef
  readonly title: string
  readonly rawStatus: string
  readonly rawType?: string
  readonly rawSeverity?: string
  readonly rawPriority?: string
  readonly links?: readonly WorkItemLink[]
  readonly observedAtMs: number
}

const sameRef = (left: SourceRef, right: SourceRef): boolean =>
  left.source === right.source && left.externalId === right.externalId

export const findByRef = (items: readonly WorkItem[], ref: SourceRef): WorkItem | undefined =>
  items.find((item) => item.refs.some((candidate) => sameRef(candidate, ref)))

/**
 * Chooses between the value an item holds and one an observation brings.
 *
 * Recency decides, with one exception: a value a person set is not replaced by an automated source.
 * The exception is deliberately one-directional — a later *manual* edit always wins, because the
 * person is looking at the same screen the stale value is on.
 */
export const resolveField = <T>(current: FieldValue<T>, incoming: FieldValue<T>): FieldValue<T> => {
  if (current.source === 'manual' && incoming.source !== 'manual') return current
  return incoming.observedAtMs >= current.observedAtMs ? incoming : current
}

export interface StatusVocabulary {
  readonly bySource: Readonly<Record<WorkItemSource, Readonly<Record<string, WorkItemStatus>>>>
  readonly typeBySource?: Readonly<Record<WorkItemSource, Readonly<Record<string, WorkItemType>>>>
  readonly severityBySource?: Readonly<
    Record<WorkItemSource, Readonly<Record<string, WorkItemSeverity>>>
  >
  readonly priorityBySource?: Readonly<
    Record<WorkItemSource, Readonly<Record<string, WorkItemPriority>>>
  >
}

/** Maps a source's own status string, or `unknown` when this vocabulary does not cover it. */
export const mapStatus = (
  vocabulary: StatusVocabulary,
  source: WorkItemSource,
  rawStatus: string
): WorkItemStatus => vocabulary.bySource[source]?.[rawStatus] ?? 'unknown'

const mapClassification = <T>(
  vocabulary: Readonly<Record<WorkItemSource, Readonly<Record<string, T>>>> | undefined,
  source: WorkItemSource,
  rawValue: string
): T | 'unknown' => vocabulary?.[source]?.[rawValue] ?? 'unknown'

export const mapType = (
  vocabulary: StatusVocabulary,
  source: WorkItemSource,
  rawType: string
): WorkItemType => mapClassification(vocabulary.typeBySource, source, rawType)

export const mapSeverity = (
  vocabulary: StatusVocabulary,
  source: WorkItemSource,
  rawSeverity: string
): WorkItemSeverity => mapClassification(vocabulary.severityBySource, source, rawSeverity)

export const mapPriority = (
  vocabulary: StatusVocabulary,
  source: WorkItemSource,
  rawPriority: string
): WorkItemPriority => mapClassification(vocabulary.priorityBySource, source, rawPriority)

const observedField = <T>(
  rawValue: string | undefined,
  source: WorkItemSource,
  observedAtMs: number,
  map: (rawValue: string) => T
): FieldValue<T> | undefined =>
  rawValue === undefined ? undefined : { value: map(rawValue), source, observedAtMs }

const resolveOptionalField = <T>(
  current: FieldValue<T> | undefined,
  incoming: FieldValue<T> | undefined
): FieldValue<T> | undefined => {
  if (incoming === undefined) return current
  if (current === undefined) return incoming
  return resolveField(current, incoming)
}

const rawForResolvedField = <T>(
  resolved: FieldValue<T> | undefined,
  current: FieldValue<T> | undefined,
  currentRaw: string | undefined,
  incomingRaw: string | undefined
): string | undefined => (resolved === current ? currentRaw : incomingRaw)

const mergeLinks = (
  current: readonly WorkItemLink[] | undefined,
  incoming: readonly WorkItemLink[] | undefined
): readonly WorkItemLink[] | undefined => {
  if (current === undefined && incoming === undefined) return undefined
  const links = [...(current ?? [])]
  for (const link of incoming ?? []) {
    if (!links.some((candidate) => candidate.url === link.url)) links.push(link)
  }
  return links
}

/**
 * Applies one observation, updating the item it belongs to or adding a new one.
 *
 * Matching is by source reference only. An observation whose reference is unknown becomes a new
 * item even when its title matches one that exists — joining them is `mergeWorkItems`, which is a
 * decision someone makes, not a guess this function is entitled to.
 */
export const upsertObservation = (
  items: readonly WorkItem[],
  observation: WorkItemObservation,
  vocabulary: StatusVocabulary,
  newId: () => string
): readonly WorkItem[] => {
  const status = mapStatus(vocabulary, observation.ref.source, observation.rawStatus)
  const observedType = observedField(
    observation.rawType,
    observation.ref.source,
    observation.observedAtMs,
    (rawValue) => mapType(vocabulary, observation.ref.source, rawValue)
  )
  const observedSeverity = observedField(
    observation.rawSeverity,
    observation.ref.source,
    observation.observedAtMs,
    (rawValue) => mapSeverity(vocabulary, observation.ref.source, rawValue)
  )
  const observedPriority = observedField(
    observation.rawPriority,
    observation.ref.source,
    observation.observedAtMs,
    (rawValue) => mapPriority(vocabulary, observation.ref.source, rawValue)
  )
  const existing = findByRef(items, observation.ref)
  if (existing === undefined) {
    return [
      ...items,
      {
        id: newId(),
        refs: [observation.ref],
        title: {
          value: observation.title,
          source: observation.ref.source,
          observedAtMs: observation.observedAtMs,
        },
        status: {
          value: status,
          source: observation.ref.source,
          observedAtMs: observation.observedAtMs,
        },
        rawStatus: observation.rawStatus,
        ...(observedType === undefined ? {} : { type: observedType, rawType: observation.rawType }),
        ...(observedSeverity === undefined
          ? {}
          : { severity: observedSeverity, rawSeverity: observation.rawSeverity }),
        ...(observedPriority === undefined
          ? {}
          : { priority: observedPriority, rawPriority: observation.rawPriority }),
        ...(observation.links === undefined
          ? {}
          : { links: mergeLinks(undefined, observation.links) }),
      },
    ]
  }
  const nextTitle = resolveField(existing.title, {
    value: observation.title,
    source: observation.ref.source,
    observedAtMs: observation.observedAtMs,
  })
  const nextStatus = resolveField(existing.status, {
    value: status,
    source: observation.ref.source,
    observedAtMs: observation.observedAtMs,
  })
  const nextType = resolveOptionalField(existing.type, observedType)
  const nextSeverity = resolveOptionalField(existing.severity, observedSeverity)
  const nextPriority = resolveOptionalField(existing.priority, observedPriority)
  return items.map((item) =>
    item.id === existing.id
      ? {
          ...item,
          title: nextTitle,
          status: nextStatus,
          rawStatus: nextStatus === existing.status ? item.rawStatus : observation.rawStatus,
          type: nextType,
          rawType: rawForResolvedField(
            nextType,
            existing.type,
            existing.rawType,
            observation.rawType
          ),
          severity: nextSeverity,
          rawSeverity: rawForResolvedField(
            nextSeverity,
            existing.severity,
            existing.rawSeverity,
            observation.rawSeverity
          ),
          priority: nextPriority,
          rawPriority: rawForResolvedField(
            nextPriority,
            existing.priority,
            existing.rawPriority,
            observation.rawPriority
          ),
          links: mergeLinks(existing.links, observation.links),
        }
      : item
  )
}

export type MergeRefusal = 'SAME_ITEM' | 'UNKNOWN_ITEM'

/**
 * Joins two items into one, deliberately.
 *
 * The result carries every reference from both, so either source's next observation lands on the
 * merged item rather than resurrecting the one that disappeared — which is what makes a merge
 * survive the next sync instead of being undone by it.
 */
export const mergeWorkItems = (
  items: readonly WorkItem[],
  keepId: string,
  mergeId: string
): readonly WorkItem[] | MergeRefusal => {
  if (keepId === mergeId) return 'SAME_ITEM'
  const keep = items.find((item) => item.id === keepId)
  const merged = items.find((item) => item.id === mergeId)
  if (keep === undefined || merged === undefined) return 'UNKNOWN_ITEM'
  const refs = [
    ...keep.refs,
    ...merged.refs.filter((ref) => !keep.refs.some((candidate) => sameRef(candidate, ref))),
  ]
  const title = resolveField(keep.title, merged.title)
  const status = resolveField(keep.status, merged.status)
  const type = resolveOptionalField(keep.type, merged.type)
  const severity = resolveOptionalField(keep.severity, merged.severity)
  const priority = resolveOptionalField(keep.priority, merged.priority)
  const links = mergeLinks(keep.links, merged.links)
  return items
    .filter((item) => item.id !== mergeId)
    .map((item) =>
      item.id === keepId
        ? {
            ...item,
            refs,
            title,
            status,
            rawStatus: status === keep.status ? keep.rawStatus : merged.rawStatus,
            type,
            rawType: rawForResolvedField(type, keep.type, keep.rawType, merged.rawType),
            severity,
            rawSeverity: rawForResolvedField(
              severity,
              keep.severity,
              keep.rawSeverity,
              merged.rawSeverity
            ),
            priority,
            rawPriority: rawForResolvedField(
              priority,
              keep.priority,
              keep.rawPriority,
              merged.rawPriority
            ),
            links,
          }
        : item
    )
}

/** A deterministic one-line projection for command-line consumers. */
export const formatWorkItemForCli = (item: WorkItem): string => {
  const type = item.type?.value ?? 'unknown'
  const severity = item.severity?.value ?? 'unknown'
  const priority = item.priority?.value ?? 'unknown'
  const links = item.links?.map((link) => link.url).join(',') ?? ''
  return `[${item.status.value}] ${item.title.value} (${item.id}) type=${type} severity=${severity} priority=${priority} links=${links}`
}

export interface StatusCoverage {
  readonly total: number
  readonly mapped: number
  readonly unknown: number
  /** The raw strings that did not map, so the gap can be closed rather than guessed at. */
  readonly unmappedRawStatuses: readonly string[]
}

/**
 * How much of a set this vocabulary actually covers.
 *
 * The unmapped strings are returned, not just counted: a number tells someone that coverage is
 * incomplete, the strings tell them what to add.
 */
export const statusCoverage = (items: readonly WorkItem[]): StatusCoverage => {
  const unknownItems = items.filter((item) => item.status.value === 'unknown')
  return {
    total: items.length,
    mapped: items.length - unknownItems.length,
    unknown: unknownItems.length,
    unmappedRawStatuses: [...new Set(unknownItems.map((item) => item.rawStatus))].sort(),
  }
}
