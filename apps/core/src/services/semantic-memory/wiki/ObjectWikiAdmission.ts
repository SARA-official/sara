import { canonicalJson } from './ObjectWikiIdentity'
import { OBJECT_WIKI_MAX_UNITS } from './ObjectWikiProjectionContracts'

/** The original units remain authoritative members; a group is only an admission/rendering view. */
export interface ObjectWikiAdmissionCandidate {
  readonly assertion: {
    readonly unit_id: string
    readonly observed_at: string
    readonly unit_type?: string
    readonly label_key?: string
    readonly label_schema_version?: number
    readonly value_type?: string
    readonly value?: unknown
    readonly qualifier_schema_version?: number
    readonly qualifiers?: unknown
    readonly valid_from?: string | null
    readonly valid_until?: string | null
    readonly condition?: unknown
    readonly assessment?: {
      readonly support_state?: string
      readonly confirmation_state?: string
      readonly authority_class?: string
      readonly confidence_kind?: string
      readonly calibrated_score?: number
      readonly limitations?: readonly string[]
    }
    readonly lineage?: {
      readonly sources?: readonly {
        readonly source_ref?: string
        readonly object_ref_id?: string
        readonly object_type?: string
        readonly object_id?: string
      }[]
    }
  }
  readonly head: { readonly updated_at: string } | null
  readonly contested: boolean
  readonly contradiction_group_id?: string | null
}

export interface ObjectWikiAdmission<T> {
  /** Complete original member arrays, in stable representative order. */
  readonly selectedGroups: readonly (readonly T[])[]
  /** All original members of admitted groups, in the existing page order. */
  readonly selected: readonly T[]
  readonly currentTail: readonly T[]
  readonly historicalTail: readonly T[]
}

/** Literal normalization only: no case folding, translation, token extraction or phone parsing. */
function normalizeGroupValue(value: unknown): unknown {
  if (typeof value === 'string') return value.normalize('NFC').replace(/\s+/gu, ' ').trim()
  if (Array.isArray(value)) return value.map(normalizeGroupValue)
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, normalizeGroupValue(child)])
    )
  }
  return value
}

function groupKey(entry: ObjectWikiAdmissionCandidate): string {
  const unit = entry.assertion
  // Older structural callers do not supply meaning. Their independent IDs must not collapse
  // into one unknown-value group merely because the optional fields are absent.
  if (!unit.unit_type || unit.value === undefined) return `unit:${unit.unit_id}`
  return canonicalJson({
    unit_type: unit.unit_type,
    value: normalizeGroupValue(unit.value),
    value_type: unit.value_type,
    label_key: unit.label_key,
    label_schema_version: unit.label_schema_version,
    qualifiers: unit.qualifiers,
    qualifier_schema_version: unit.qualifier_schema_version,
    valid_from: unit.valid_from ?? null,
    valid_until: unit.valid_until ?? null,
    condition: unit.condition ?? null,
    support_state: unit.assessment?.support_state,
    confirmation_state: unit.assessment?.confirmation_state,
    authority_class: unit.assessment?.authority_class,
    confidence_kind: unit.assessment?.confidence_kind,
    calibrated_score: unit.assessment?.calibrated_score,
    limitations: unit.assessment?.limitations,
    contested: entry.contested,
    contradiction_group_id: entry.contradiction_group_id ?? null,
  })
}

/** Existing page order: contested first, occurrence first, then head-write and stable ID. */
function compareEntries(
  left: ObjectWikiAdmissionCandidate,
  right: ObjectWikiAdmissionCandidate
): number {
  if (left.contested !== right.contested) return left.contested ? -1 : 1
  const observed = right.assertion.observed_at.localeCompare(left.assertion.observed_at)
  if (observed !== 0) return observed
  if (left.head !== null && right.head !== null) {
    const updated = right.head.updated_at.localeCompare(left.head.updated_at)
    if (updated !== 0) return updated
  }
  return left.assertion.unit_id.localeCompare(right.assertion.unit_id)
}

/** Shared by real admission and read-only replay; does not mutate or replace an original unit. */
export function groupObjectWikiUnits<T extends ObjectWikiAdmissionCandidate>(
  candidates: readonly T[]
): readonly (readonly T[])[] {
  const groups = new Map<string, T[]>()
  for (const entry of candidates) {
    const key = groupKey(entry)
    const members = groups.get(key) ?? []
    members.push(entry)
    groups.set(key, members)
  }
  return [...groups.values()]
    .map((members) => members.sort(compareEntries))
    .sort((left, right) => compareEntries(left[0]!, right[0]!))
}

function distinctSourceCount(group: readonly ObjectWikiAdmissionCandidate[]): number {
  const refs = new Set<string>()
  for (const member of group) {
    for (const source of member.assertion.lineage?.sources ?? []) {
      const ref = source.object_ref_id
        ? `ref:${source.object_ref_id.toLowerCase()}`
        : (source.source_ref ??
          (source.object_type && source.object_id
            ? `${source.object_type}:${source.object_id}`
            : null))
      if (ref) refs.add(ref)
    }
  }
  return refs.size
}

function selectPool<T extends ObjectWikiAdmissionCandidate>(
  groups: readonly (readonly T[])[],
  capacity: number,
  compare: (left: readonly T[], right: readonly T[]) => number,
  isIdentity?: (entry: T) => boolean
): { selected: readonly (readonly T[])[]; tail: readonly T[] } {
  const ordered = [...groups].sort(compare)
  const identity = isIdentity
    ? ordered
        .filter((group) => group.every(isIdentity))
        .sort(
          (left, right) =>
            distinctSourceCount(right) - distinctSourceCount(left) || compare(left, right)
        )
    : []
  // This share is inside each existing pool. Missing identity groups give every unused slot back
  // to the original order; repeated observations from one source cannot inflate the priority.
  const reserved = identity.slice(0, Math.min(capacity, Math.ceil(capacity * 0.1)))
  const chosen = new Set(reserved)
  for (const group of ordered) {
    if (chosen.size >= capacity) break
    chosen.add(group)
  }
  return {
    selected: ordered.filter((group) => chosen.has(group)),
    tail: ordered.filter((group) => !chosen.has(group)).flat(),
  }
}

/**
 * One existing 250-entry budget over equivalent assertion groups, with the same proportional
 * current/history split. A group with any current head belongs to the current pool; all of its
 * original current and historical members remain present. No tail member or source is discarded.
 */
export function admitObjectWikiUnits<T extends ObjectWikiAdmissionCandidate>(
  candidates: readonly T[],
  budgetSize: number = OBJECT_WIKI_MAX_UNITS,
  isIdentity?: (entry: T) => boolean
): ObjectWikiAdmission<T> {
  const groups = groupObjectWikiUnits(candidates)
  const currentPool = groups.filter((group) => group.some((entry) => entry.head !== null))
  const historicalPool = groups.filter((group) => group.every((entry) => entry.head === null))
  const budget = splitObjectWikiUnitBudget(currentPool.length, historicalPool.length, budgetSize)
  const compareCurrent = (left: readonly T[], right: readonly T[]) =>
    compareEntries(left[0]!, right[0]!)
  const compareHistorical = (left: readonly T[], right: readonly T[]) =>
    right[0]!.assertion.observed_at.localeCompare(left[0]!.assertion.observed_at) ||
    left[0]!.assertion.unit_id.localeCompare(right[0]!.assertion.unit_id)
  const current = selectPool(currentPool, budget.current, compareCurrent, isIdentity)
  const historical = selectPool(historicalPool, budget.historical, compareHistorical, isIdentity)
  const selectedGroups = [...current.selected, ...historical.selected].sort(compareCurrent)
  return {
    selectedGroups,
    selected: selectedGroups.flat().sort(compareEntries),
    currentTail: current.tail,
    historicalTail: historical.tail,
  }
}

/**
 * How the admission budget is shared between the head-backed and the head-less pool: in proportion
 * to what each pool actually holds. A corpus that fits is admitted whole, and an empty pool takes
 * nothing — a subject with no history therefore gets exactly the budget it had before issue 0858.
 * The second `Math.min` is what keeps the whole budget spent when rounding would otherwise leave a
 * slot idle.
 */
export function splitObjectWikiUnitBudget(
  currentCount: number,
  historicalCount: number,
  budget: number
): { readonly current: number; readonly historical: number } {
  const total = currentCount + historicalCount
  if (total <= budget) return { current: currentCount, historical: historicalCount }
  const share = Math.round((budget * historicalCount) / total)
  const current = Math.min(currentCount, budget - Math.min(historicalCount, share))
  return { current, historical: Math.min(historicalCount, budget - current) }
}
