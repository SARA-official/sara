import { contextTransitions } from '../../db/repositories/knowledgePageBundle'
import type { ExactMailSource } from './ExactMailContextSource'
import {
  stableHash,
  type AtomicContextSourceState,
  type AtomicObjectRef,
  type AtomicReadSnapshot,
  type AtomicUnitAssessmentRecord,
  type AtomicUnitEvidenceAddress,
  type AtomicUnitHeadRecord,
  type AtomicUnitHydratedAssertion,
  type AtomicUnitRecord,
  type AtomicUnitSourceAddress,
  type AtomicUnitSourceSummary,
  type AtomicUnitStore,
  type CurrentContextOmissionReason,
  type CurrentContextPage,
  type CurrentContextPageEntry,
  type CurrentContextQuery,
  type CurrentContextRow,
  type HistoricalContextQuery,
} from './AtomicUnitStoreDomain'

const MAX_SUBJECTS = 20
const MAX_SINGLE_SUBJECT_UNITS = 100
const MAX_MULTI_SUBJECT_UNITS = 500
const MAX_RETURNED_CONTRADICTION_ASSERTIONS = 20
const MIN_SCAN_BATCH = 25
const MAX_SCAN_BATCH = 250
const MIN_SCAN_BOUND = 100
const MAX_SCAN_BOUND = 5_000
const SCAN_MULTIPLIER = 10
const HASH_CURSOR_PATTERN = /^[a-f0-9]{64}$/i

export interface AtomicUnitContextEntry extends Partial<AtomicUnitSourceSummary> {
  authorizationSnapshotHash?: string
  head: AtomicUnitHeadRecord
  unit?: AtomicUnitRecord
  assessment?: AtomicUnitAssessmentRecord
  sources: readonly AtomicUnitSourceAddress[]
  evidence: readonly AtomicUnitEvidenceAddress[]
  contestedAssertions: readonly AtomicUnitHydratedAssertion[]
  contestedUnits: readonly AtomicUnitRecord[]
  contestedOmittedCount: number
  inactiveAssertionCount?: number
  activeAssertionCount?: number
}

export interface AtomicUnitContextCoverage {
  state: 'complete' | 'partial' | 'unknown'
  scannedHeadCount: number
  returnedHeadCount: number
  omittedHeadCount: number
  contestedAssertionOmittedCount: number
  sourcePolicyFilteredCount: number
  missingSourceCount: number
  lineageBoundExceededCount: number
  incompleteHeadCount: number
  invalidContradictionCount: number
  otherSourceStateCount?: number
  scanBoundReached: boolean
}

export interface AtomicUnitContextFreshness {
  state: 'current' | 'unknown'
  basis: 'current_source_policy_and_version'
  latestHeadUpdatedAt?: Date
  oldestSourceObservedAt?: Date
}

export interface AtomicUnitCurrentContextResult {
  schema: 'sara.atomic-unit-view-result.v1'
  units: readonly AtomicUnitContextEntry[]
  omittedCount: number
  continuationRef?: string
  unitSetHash: string
  sourceScopeApplied?: boolean
  coverage: AtomicUnitContextCoverage
  freshness: AtomicUnitContextFreshness
  missingSourceState: 'none' | 'detected' | 'unknown'
  limitations: readonly string[]
}

export interface AtomicUnitHistoricalEvent {
  eventId: string
  observedAt: Date
  assertion: AtomicUnitHydratedAssertion
}

export interface AtomicUnitHistoricalContextResult {
  schema: 'sara.atomic-unit-historical-context-result.v1'
  events: readonly AtomicUnitHistoricalEvent[]
  omittedCount: number
  continuationRef?: string
  sourceScopeApplied?: boolean
  coverage: {
    state: 'complete' | 'partial' | 'unknown'
    scannedEventCount: number
    returnedEventCount: number
    omittedEventCount: number
    otherSourceStateCount?: number
    scanBoundReached: boolean
  }
  freshness: {
    state: 'current' | 'unknown'
    latestEventObservedAt?: Date
    oldestEventObservedAt?: Date
  }
  limitations: readonly string[]
}

export interface AtomicUnitCurrentContextInput {
  snapshot?: AtomicReadSnapshot
  exactUnitIds?: readonly string[]
  exactMailSources?: readonly ExactMailSource[]
  tenantId: string
  userId?: string
  workspaceKey: string
  subjects: readonly AtomicObjectRef[]
  scope?: AtomicObjectRef
  labelKeys?: readonly string[]
  profileSelection?: CurrentContextQuery['profileSelection']
  limit?: number
  after?: string
  sourceState?: AtomicContextSourceState
  scopePage?: ScopePage
}

type AssertionDenial = (assertion: AtomicUnitHydratedAssertion) => string | undefined
type ScopePage = (assertions: readonly AtomicUnitHydratedAssertion[]) => Promise<AssertionDenial>
export interface AtomicUnitCurrentContextSubjectsInput
  extends Omit<AtomicUnitCurrentContextInput, 'after' | 'scopePage'> {
  afterBySubject: ReadonlyMap<string, string>
  exactUnitIdsBySubject?: ReadonlyMap<string, readonly string[]>
  scopePages: (assertions: readonly AtomicUnitHydratedAssertion[]) => Promise<
    (assertion: AtomicUnitHydratedAssertion, subjectRefId: string) => string | undefined
  >
}

interface ScopedCurrentContextPage {
  page: CurrentContextPage
  assertionDenial?: AssertionDenial
}

type OmissionCounts = Record<Exclude<CurrentContextOmissionReason, 'OTHER_SOURCE_STATE'>, number>
type CurrentSelection = (
  | { entry: AtomicUnitContextEntry }
  | { entry?: undefined; omissionReason: CurrentContextOmissionReason; omittedAssertions?: number }
) & { scopeLimitations?: ReadonlySet<string> }

export class AtomicUnitViewService {
  constructor(private readonly store: AtomicUnitStore) {}

  async currentContext(
    input: AtomicUnitCurrentContextInput
  ): Promise<AtomicUnitCurrentContextResult> {
    const scan = this.scanCurrentContext(input, Boolean(input.scopePage))
    let step = await scan.next()
    while (!step.done) {
      const { query, limit } = step.value
      const page = await this.readPage(query, limit)
      const assertionDenial = page.entries.length
        ? await input.scopePage?.(currentPageAssertions(page))
        : undefined
      step = await scan.next({ page, assertionDenial })
    }
    return step.value
  }

  /** Advance the same per-subject scans together, sharing the head and lineage reads per wave. */
  async currentContextBySubject(
    input: AtomicUnitCurrentContextSubjectsInput
  ): Promise<ReadonlyMap<string, AtomicUnitCurrentContextResult>> {
    const { afterBySubject, exactUnitIdsBySubject, scopePages, ...shared } = input
    const adapter = this.store.adapter
    if (!adapter.readCurrentContextPages) {
      throw new Error('Atomic Unit context persistence does not support grouped current reads.')
    }
    const results = new Map<string, AtomicUnitCurrentContextResult>()
    let scans = input.subjects.map(subject => ({
      subjectId: subject.objectRefId,
      iterator: this.scanCurrentContext({
        ...shared,
        subjects: [subject],
        after: afterBySubject.get(subject.objectRefId),
        exactUnitIds: exactUnitIdsBySubject ? exactUnitIdsBySubject.get(subject.objectRefId) ?? [] : shared.exactUnitIds,
      }, true, exactUnitIdsBySubject ? 0 : MIN_SCAN_BATCH),
    }))
    let pages: readonly CurrentContextPage[] = []
    let deny: Awaited<ReturnType<typeof scopePages>> | undefined
    while (scans.length) {
      const pageDenial = deny
      const steps = await Promise.all(scans.map(({ iterator, subjectId }, index) => {
        const page = pages[index]
        return page
          ? iterator.next({ page, assertionDenial: assertion => pageDenial?.(assertion, subjectId) })
          : iterator.next()
      }))
      const queries: CurrentContextQuery[] = []
      scans = scans.filter(({ subjectId }, index) => {
        const step = steps[index]!
        if (step.done) {
          results.set(subjectId, step.value)
          return false
        }
        queries.push(step.value.query)
        return true
      })
      if (!queries.length) break
      pages = await adapter.readCurrentContextPages(queries)
      if (pages.length !== queries.length) {
        throw new Error('Atomic Unit context persistence returned an incomplete group of pages.')
      }
      deny = await scopePages(pages.flatMap(currentPageAssertions))
    }
    return results
  }

  private async *scanCurrentContext(
    input: AtomicUnitCurrentContextInput,
    sourceScopeApplied: boolean,
    scanHeadroom = 0
  ): AsyncGenerator<{ query: CurrentContextQuery; limit: number }, AtomicUnitCurrentContextResult, ScopedCurrentContextPage> {
    if (input.subjects.length === 0) return emptyResult()
    if (input.subjects.length > MAX_SUBJECTS) {
      throw new RangeError(`Current context accepts at most ${MAX_SUBJECTS} subjects.`)
    }
    if (input.after && !HASH_CURSOR_PATTERN.test(input.after)) {
      throw new RangeError('Current context continuation must be a 32-byte hexadecimal hash.')
    }

    const hardLimit =
      input.subjects.length === 1 ? MAX_SINGLE_SUBJECT_UNITS : MAX_MULTI_SUBJECT_UNITS
    const requestedLimit = input.limit ?? hardLimit
    if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) {
      throw new RangeError('Current context limit must be a positive integer.')
    }
    const limit = Math.min(requestedLimit, hardLimit)
    const targetVisibleCount = limit + 1
    // Grouped reads leave room for filtered heads in the same SQL batch. The result
    // size and continuation still depend on the inspected heads and readable entries.
    const scanBatch = Math.min(MAX_SCAN_BATCH, Math.max(MIN_SCAN_BATCH, targetVisibleCount + scanHeadroom))
    const scanBound = Math.min(
      MAX_SCAN_BOUND,
      Math.max(MIN_SCAN_BOUND, targetVisibleCount * SCAN_MULTIPLIER)
    )
    // The repository shares this physical page only inside a registered snapshot.
    // The caller's mailbox and receiver checks still run for each logical scan.
    const baseQuery = {
      tenantId: input.tenantId,
      userId: input.userId,
      workspaceKey: input.workspaceKey,
      subjects: input.subjects,
      exactMailSources: input.exactMailSources,
      exactUnitIds: input.exactUnitIds,
      snapshot: input.snapshot,
      scope: input.scope,
      labelKeys: input.labelKeys,
      profileSelection: input.profileSelection,
      sourceState: 'all' as const,
    }
    const sourceState = input.sourceState ?? 'active'
    const exactUnitIds = input.exactUnitIds ? new Set(input.exactUnitIds) : undefined
    const visible: AtomicUnitContextEntry[] = []
    const omissions: OmissionCounts = {
      SOURCE_POLICY_FILTERED: 0,
      MISSING_LINEAGE: 0,
      LINEAGE_BOUND_EXCEEDED: 0,
      INCOMPLETE_HEAD: 0,
      INVALID_CONTRADICTION: 0,
    }
    const policyCache = new Map<string, boolean>()
    const scopeLimitations = new Set<string>()
    let otherSourceStateCount = 0
    let omittedAssertionsInOtherState = 0
    let linkedScope: CurrentContextQuery['linkedScope']
    let scanCursor = input.after
    let scannedHeadCount = 0
    let exhausted = false
    let scanBoundReached = false
    let continuationBoundary: string | undefined

    while (visible.length < targetVisibleCount && !exhausted) {
      const remainingScan = scanBound - scannedHeadCount
      if (remainingScan <= 0) {
        scanBoundReached = true
        break
      }
      const pageLimit = Math.min(scanBatch, remainingScan)
      const { page, assertionDenial } = yield {
        query: { ...baseQuery, limit: pageLimit, after: scanCursor, linkedScope },
        limit,
      }
      linkedScope = page.linkedScope
      if (page.entries.length === 0) {
        exhausted = true
        break
      }

      let pageAdvanced = false
      for (const pageEntry of page.entries) {
        if (
          !HASH_CURSOR_PATTERN.test(pageEntry.cursor) ||
          (scanCursor && pageEntry.cursor <= scanCursor)
        ) {
          throw new Error('Atomic Unit context persistence returned a non-advancing cursor.')
        }
        scanCursor = pageEntry.cursor.toLowerCase()
        pageAdvanced = true
        scannedHeadCount += 1

        // An actor-scoped count needs the assertion itself. A bare source-state
        // omission cannot establish that its lineage was readable by this actor.
        const omissionReason = pageEntry.omissionReason === 'OTHER_SOURCE_STATE' && assertionDenial
          ? 'SOURCE_POLICY_FILTERED'
          : pageEntry.omissionReason
        const normalized: CurrentSelection = omissionReason || !pageEntry.row
          ? { omissionReason: omissionReason ?? 'INCOMPLETE_HEAD' }
          : await this.normalizeRow(input, pageEntry.row, policyCache)
        const selected = normalized.entry
          ? selectCurrentEntry(normalized.entry, sourceState, assertionDenial, exactUnitIds)
          : normalized
        if (!selected.entry || visible.length < limit) {
          for (const reason of selected.scopeLimitations ?? []) scopeLimitations.add(reason)
        }
        if (!selected.entry) {
          if (selected.omissionReason === 'OTHER_SOURCE_STATE') {
            otherSourceStateCount += 1
            omittedAssertionsInOtherState += selected.omittedAssertions ?? 0
          } else {
            omissions[selected.omissionReason] += 1
          }
          if (visible.length === limit) continuationBoundary = scanCursor
          continue
        }
        visible.push(selected.entry)
        if (visible.length === limit) continuationBoundary = scanCursor
        if (visible.length >= targetVisibleCount) break
        if (scannedHeadCount >= scanBound) {
          scanBoundReached = true
          break
        }
      }

      if (!pageAdvanced) {
        scanBoundReached = true
        break
      }
      if (visible.length >= targetVisibleCount || scanBoundReached) break
      exhausted = page.exhausted
    }

    const hasMoreVisible = visible.length > limit
    const units = visible.slice(0, limit)
    const contestedAssertionOmittedCount = units.reduce(
      (count, entry) => count + entry.contestedOmittedCount,
      omittedAssertionsInOtherState
    )
    const hasContinuation = hasMoreVisible || (scanBoundReached && !exhausted)
    const omittedHeadCount = Object.values(omissions).reduce((sum, count) => sum + count, 0)
    const omittedCount = omittedHeadCount + contestedAssertionOmittedCount
    const limitations = [...new Set([
      ...limitationsFor(omissions, contestedAssertionOmittedCount, scanBoundReached),
      ...scopeLimitations,
    ])]
    const lineageDates = units.flatMap((entry) => [
      ...entry.sources.map((source) => source.observedAt),
      ...entry.evidence.map((evidence) => evidence.observedAt),
      ...entry.contestedAssertions.flatMap((assertion) => [
        ...assertion.sources.map((source) => source.observedAt),
        ...assertion.evidence.map((evidence) => evidence.observedAt),
      ]),
    ])
    const headDates = units.map((entry) => entry.head.updatedAt)

    return {
      schema: 'sara.atomic-unit-view-result.v1',
      units,
      omittedCount,
      continuationRef: hasContinuation ? (continuationBoundary ?? scanCursor) : undefined,
      unitSetHash: contextUnitSetHash(units),
      ...(sourceScopeApplied ? { sourceScopeApplied: true } : {}),
      coverage: {
        state:
          scanBoundReached || hasMoreVisible || omittedCount > 0
            ? 'partial'
            : exhausted
              ? 'complete'
              : 'unknown',
        scannedHeadCount,
        returnedHeadCount: units.length,
        omittedHeadCount,
        contestedAssertionOmittedCount,
        sourcePolicyFilteredCount: omissions.SOURCE_POLICY_FILTERED,
        missingSourceCount: omissions.MISSING_LINEAGE,
        lineageBoundExceededCount: omissions.LINEAGE_BOUND_EXCEEDED,
        incompleteHeadCount: omissions.INCOMPLETE_HEAD,
        invalidContradictionCount: omissions.INVALID_CONTRADICTION,
        otherSourceStateCount,
        scanBoundReached,
      },
      freshness: {
        state: units.length > 0 ? 'current' : 'unknown',
        basis: 'current_source_policy_and_version',
        latestHeadUpdatedAt: latestDate(headDates),
        oldestSourceObservedAt: earliestDate(lineageDates),
      },
      missingSourceState:
        omissions.MISSING_LINEAGE > 0 ? 'detected' : exhausted ? 'none' : 'unknown',
      limitations,
    }
  }

  async historicalEvents(
    input: Readonly<{
      tenantId: string
      userId?: string
      workspaceKey: string
      subjects: readonly AtomicObjectRef[]
      exactUnitIds?: readonly string[]
      exactMailSources?: readonly ExactMailSource[]
      labelKeys?: readonly string[]
      limit?: number
      after?: string
      sourceState?: AtomicContextSourceState
      scopePage?: ScopePage
    }>
  ): Promise<AtomicUnitHistoricalContextResult> {
    if (input.subjects.length === 0) return emptyHistoricalResult()
    const requestedLimit = input.limit ?? 50
    if (!Number.isSafeInteger(requestedLimit) || requestedLimit < 1) {
      throw new RangeError('Historical context limit must be a positive integer.')
    }
    const limit = Math.min(requestedLimit, MAX_SINGLE_SUBJECT_UNITS)
    const query: HistoricalContextQuery = {
      tenantId: input.tenantId,
      userId: input.userId,
      workspaceKey: input.workspaceKey,
      subjects: input.subjects,
      exactMailSources: input.exactMailSources,
      exactUnitIds: input.exactUnitIds,
      labelKeys: input.labelKeys,
      limit: limit + 1,
      after: input.after,
      sourceState: 'all',
    }
    const page = this.store.adapter.readHistoricalContextPage
      ? await this.store.adapter.readHistoricalContextPage(query)
      : { entries: [], exhausted: true }

    const events: AtomicUnitHistoricalEvent[] = []
    const sourceState = input.sourceState ?? 'active'
    const assertionDenial = await input.scopePage?.(
      page.entries.flatMap(({ row, omissionReason }) => row && !omissionReason ? [row.assertion] : [])
    )
    const limitations = new Set<string>()
    let omittedCount = 0
    let otherSourceStateCount = 0
    let consumedEntryCount = 0
    let hasMore = false
    for (const entry of page.entries) {
      const assertion = entry.row?.assertion
      const denial = assertion && assertionDenial?.(assertion)
      if (entry.omissionReason === 'OTHER_SOURCE_STATE' && !assertionDenial) {
        otherSourceStateCount += 1
      } else if (entry.omissionReason || !assertion || denial) {
        omittedCount += 1
        if (denial) limitations.add(denial)
      } else if (!matchesSourceState(assertion.sourceState, sourceState)) {
        otherSourceStateCount += 1
      } else {
        if (events.length >= limit) {
          hasMore = true
          break
        }
        events.push({
          eventId: assertion.unit.id,
          observedAt: assertion.unit.observedAt,
          assertion,
        })
      }
      consumedEntryCount += 1
    }
    if (!hasMore && !page.exhausted) hasMore = true
    const boundedEvents = events
    // Visible lookahead is recoverable through continuation, not an unavailable event.
    // scannedEventCount still records every inspected entry, including that lookahead.
    const continuationRef = hasMore
      ? page.entries[Math.max(0, consumedEntryCount - 1)]?.cursor
      : undefined
    const observed = boundedEvents.map((event) => event.observedAt)
    if (hasMore) limitations.add('HISTORICAL_EVENT_LIMIT_REACHED')
    return {
      schema: 'sara.atomic-unit-historical-context-result.v1',
      events: boundedEvents,
      omittedCount,
      continuationRef,
      ...(input.scopePage ? { sourceScopeApplied: true } : {}),
      coverage: {
        state: hasMore || omittedCount > 0 ? 'partial' : page.exhausted ? 'complete' : 'unknown',
        scannedEventCount: page.entries.length,
        returnedEventCount: boundedEvents.length,
        omittedEventCount: omittedCount,
        otherSourceStateCount,
        scanBoundReached: !page.exhausted,
      },
      freshness: {
        state: boundedEvents.length > 0 ? 'current' : 'unknown',
        latestEventObservedAt: latestDate(observed),
        oldestEventObservedAt: earliestDate(observed),
      },
      limitations: [...limitations],
    }
  }

  private async readPage(query: CurrentContextQuery, limit: number): Promise<CurrentContextPage> {
    if (this.store.adapter.readCurrentContextPage) {
      return this.store.adapter.readCurrentContextPage(query)
    }

    // Compatibility boundary for non-Kysely adapters. Production uses the ordered page contract.
    const rows = await this.store.adapter.readCurrentContext({
      ...query,
      limit: limit + 1,
    })
    const entries: CurrentContextPageEntry[] = rows.map((row) => ({
      cursor: row.head.key.headKeyHash,
      row,
    }))
    return { entries, exhausted: rows.length < limit + 1 }
  }

  private async normalizeRow(
    input: Pick<AtomicUnitCurrentContextInput, 'tenantId' | 'workspaceKey'>,
    row: CurrentContextRow,
    policyCache: Map<string, boolean>
  ): Promise<CurrentSelection> {
    if (row.head.exposureState === 'active') {
      if (!row.unit || !row.assessment || row.sources.length === 0) {
        return {
          omissionReason: row.sources.length === 0 ? 'MISSING_LINEAGE' : 'INCOMPLETE_HEAD',
        }
      }
      if (
        row.lineagePolicyState !== 'current' &&
        !(await this.lineageRemainsReadable(input, [...row.sources, ...row.evidence], policyCache))
      ) {
        return { omissionReason: 'SOURCE_POLICY_FILTERED' }
      }
      return {
        entry: {
          head: row.head,
          unit: row.unit,
          assessment: row.assessment,
          authorizationSnapshotHash: row.authorizationSnapshotHash,
          sources: row.sources,
          evidence: row.evidence,
          sourceState: row.sourceState,
          sourcesAvailable: row.sourcesAvailable,
          sourcesTotal: row.sourcesTotal,
          contestedAssertions: [],
          contestedUnits: [],
          contestedOmittedCount: 0,
        },
      }
    }

    if (row.head.exposureState !== 'contested' || !row.head.contradictionGroupId) {
      return { omissionReason: 'INVALID_CONTRADICTION' }
    }
    const assertions = row.contestedAssertions ?? []
    if (assertions.length < 2) return { omissionReason: 'INVALID_CONTRADICTION' }
    if (row.lineagePolicyState !== 'current') {
      for (const assertion of assertions) {
        if (
          assertion.sources.length === 0 ||
          !(await this.lineageRemainsReadable(
            input,
            [...assertion.sources, ...assertion.evidence],
            policyCache
          ))
        ) {
          return {
            omissionReason:
              assertion.sources.length === 0 ? 'MISSING_LINEAGE' : 'SOURCE_POLICY_FILTERED',
          }
        }
      }
    }
    return {
      entry: {
        head: row.head,
        sources: [],
        evidence: [],
        contestedAssertions: assertions,
        contestedUnits: assertions.map((assertion) => assertion.unit),
        contestedOmittedCount: row.contestedOmittedCount ?? 0,
      },
    }
  }

  private async lineageRemainsReadable(
    input: Pick<AtomicUnitCurrentContextInput, 'tenantId' | 'workspaceKey'>,
    lineage: readonly AtomicUnitSourceAddress[],
    policyCache: Map<string, boolean>
  ): Promise<boolean> {
    if (lineage.length === 0) return false
    for (const source of lineage) {
      if (source.noAiUsage) return false
      const cacheKey = [
        source.object.objectRefId,
        source.sourceVersion,
        source.sourceHash,
        source.policyVersion,
      ].join(':')
      let readable = policyCache.get(cacheKey)
      if (readable === undefined) {
        const policy = await this.store.adapter.readSourcePolicy(
          input.tenantId,
          input.workspaceKey,
          source
        )
        readable = Boolean(
          policy?.exists &&
          policy.visible &&
          !policy.deleted &&
          !policy.noAiUsage &&
          policy.policyVersion === source.policyVersion &&
          source.sourceVersion === policy.sourceVersion &&
          source.sourceHash === policy.sourceHash
        )
        policyCache.set(cacheKey, readable)
      }
      if (!readable) return false
    }
    return true
  }
}

function emptyHistoricalResult(): AtomicUnitHistoricalContextResult {
  return {
    schema: 'sara.atomic-unit-historical-context-result.v1',
    events: [],
    omittedCount: 0,
    coverage: {
      state: 'complete',
      scannedEventCount: 0,
      returnedEventCount: 0,
      omittedEventCount: 0,
      otherSourceStateCount: 0,
      scanBoundReached: false,
    },
    freshness: { state: 'unknown' },
    limitations: [],
  }
}

function currentAssertion(row: CurrentContextRow | AtomicUnitContextEntry): AtomicUnitHydratedAssertion | undefined {
  if (!row.unit || !row.assessment) return undefined
  return {
    authorizationSnapshotHash: row.authorizationSnapshotHash,
    unit: row.unit,
    assessment: row.assessment,
    sources: row.sources,
    evidence: row.evidence,
    sourceState: row.sourceState,
    sourcesAvailable: row.sourcesAvailable,
    sourcesTotal: row.sourcesTotal,
  }
}

function currentPageAssertions(page: CurrentContextPage): readonly AtomicUnitHydratedAssertion[] {
  return page.entries.flatMap(({ row, omissionReason }) => row && !omissionReason ? rowAssertions(row) : [])
}

function rowAssertions(row: CurrentContextRow): readonly AtomicUnitHydratedAssertion[] {
  const assertion = currentAssertion(row)
  return assertion ? [assertion] : row.contestedAssertions ?? []
}

function matchesSourceState(
  assertionState: AtomicUnitHydratedAssertion['sourceState'],
  sourceState: AtomicContextSourceState
) {
  return sourceState === 'all' || (assertionState ?? 'active') === sourceState
}

function selectCurrentEntry(
  entry: AtomicUnitContextEntry,
  sourceState: AtomicContextSourceState,
  assertionDenial: AssertionDenial | undefined,
  exactUnitIds: ReadonlySet<string> | undefined
): CurrentSelection {
  const assertion = currentAssertion(entry)
  if (assertion) {
    const denial = assertionDenial?.(assertion)
    if (denial) {
      return { omissionReason: 'SOURCE_POLICY_FILTERED', scopeLimitations: new Set([denial]) }
    }
    return matchesSourceState(assertion.sourceState, sourceState)
      ? { entry }
      : { omissionReason: 'OTHER_SOURCE_STATE' }
  }

  const scopeLimitations = new Set<string>()
  const readable = entry.contestedAssertions.filter((side) => {
    const denial = assertionDenial?.(side)
    if (denial) scopeLimitations.add(denial)
    return !denial
  })
  if (readable.length < 2) {
    return { omissionReason: 'SOURCE_POLICY_FILTERED', scopeLimitations }
  }
  const selected = readable.filter((side) => matchesSourceState(side.sourceState, sourceState))
  const omittedAssertions = entry.contestedOmittedCount + entry.contestedAssertions.length - readable.length
  if (!selected.length) {
    return { omissionReason: 'OTHER_SOURCE_STATE', omittedAssertions, scopeLimitations }
  }
  // Exact reads can recover an assertion beyond the normal group response bound.
  const ordered = exactUnitIds && selected.length > MAX_RETURNED_CONTRADICTION_ASSERTIONS
    ? [
        ...selected.filter((side) => exactUnitIds.has(side.unit.id)),
        ...selected.filter((side) => !exactUnitIds.has(side.unit.id)),
      ]
    : selected
  const assertions = ordered.slice(0, MAX_RETURNED_CONTRADICTION_ASSERTIONS)
  const otherStateCount = readable.length - selected.length
  return {
    entry: {
      ...entry,
      contestedAssertions: assertions,
      contestedUnits: assertions.map((side) => side.unit),
      contestedOmittedCount: omittedAssertions + selected.length - assertions.length,
      inactiveAssertionCount: sourceState === 'active' ? otherStateCount : 0,
      activeAssertionCount: sourceState === 'inactive' ? otherStateCount : 0,
    },
    scopeLimitations,
  }
}

// Only versions surviving source, mailbox and response-contract checks participate.
export function pageTransitions(pages: readonly { relationUnits: readonly AtomicUnitContextEntry[] }[], ids: readonly string[],
  historical?: AtomicUnitHistoricalContextResult) {
  const selected = new Set(ids)
  const units = pages.flatMap(page => page.relationUnits.flatMap(entry =>
    entry.unit ? [entry.unit] : entry.contestedAssertions.map(side => side.unit)))
  for (const event of historical?.events ?? []) units.push(event.assertion.unit)
  const admitted = units.filter(unit => selected.has(unit.id))
  if (new Set(admitted.map(unit => unit.id)).size !== selected.size) return undefined
  return contextTransitions(admitted)
}

function contextUnitSetHash(units: readonly AtomicUnitContextEntry[]): string {
  return stableHash(
    'atomic-context-unit-set-v2',
    units.map((entry) => ({
      head_key_hash: entry.head.key.headKeyHash,
      head_version: entry.head.headVersion,
      exposure_state: entry.head.exposureState,
      current: entry.unit ? assertionHashInput(currentAssertion(entry)!) : null,
      contested: entry.contestedAssertions.map(assertionHashInput),
    }))
  )
}

function assertionHashInput(assertion: AtomicUnitHydratedAssertion) {
  const unavailableLineage = [...assertion.sources, ...assertion.evidence]
    .filter((source) => source.sourceState === 'no_longer_available')
    .map((source) => source.addressHash)
    .sort()
  return {
    unit_id: assertion.unit.id,
    semantic_fingerprint: assertion.unit.semanticFingerprint,
    canonical_meaning_hash: assertion.unit.canonicalMeaningHash,
    assessment_id: assertion.assessment.id,
    source_set_hash: assertion.assessment.sourceSetHash,
    evidence_set_hash: assertion.assessment.evidenceSetHash,
    sources: assertion.sources.map((source) => source.addressHash).sort(),
    evidence: assertion.evidence.map((evidence) => evidence.addressHash).sort(),
    ...(unavailableLineage.length ? { unavailable_lineage: unavailableLineage } : {}),
  }
}

function limitationsFor(
  omissions: OmissionCounts,
  contestedAssertionOmittedCount: number,
  scanBoundReached: boolean
): string[] {
  const limitations: string[] = []
  if (omissions.SOURCE_POLICY_FILTERED > 0) limitations.push('SOURCE_POLICY_FILTERED')
  if (omissions.MISSING_LINEAGE > 0) limitations.push('MISSING_SOURCE')
  if (omissions.LINEAGE_BOUND_EXCEEDED > 0) limitations.push('LINEAGE_BOUND_EXCEEDED')
  if (omissions.INCOMPLETE_HEAD > 0) limitations.push('INCOMPLETE_HEAD')
  if (omissions.INVALID_CONTRADICTION > 0) limitations.push('INVALID_CONTRADICTION')
  if (contestedAssertionOmittedCount > 0) limitations.push('CONTRADICTION_ASSERTIONS_OMITTED')
  if (scanBoundReached) limitations.push('SCAN_BOUND_REACHED')
  return limitations
}

function latestDate(values: readonly Date[]): Date | undefined {
  if (values.length === 0) return undefined
  return new Date(Math.max(...values.map((value) => value.getTime())))
}

function earliestDate(values: readonly Date[]): Date | undefined {
  if (values.length === 0) return undefined
  return new Date(Math.min(...values.map((value) => value.getTime())))
}

function emptyResult(): AtomicUnitCurrentContextResult {
  return {
    schema: 'sara.atomic-unit-view-result.v1',
    units: [],
    omittedCount: 0,
    unitSetHash: stableHash('atomic-context-unit-set-v2', []),
    coverage: {
      state: 'complete',
      scannedHeadCount: 0,
      returnedHeadCount: 0,
      omittedHeadCount: 0,
      contestedAssertionOmittedCount: 0,
      sourcePolicyFilteredCount: 0,
      missingSourceCount: 0,
      lineageBoundExceededCount: 0,
      incompleteHeadCount: 0,
      invalidContradictionCount: 0,
      otherSourceStateCount: 0,
      scanBoundReached: false,
    },
    freshness: {
      state: 'unknown',
      basis: 'current_source_policy_and_version',
    },
    missingSourceState: 'none',
    limitations: [],
  }
}
