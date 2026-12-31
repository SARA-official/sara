import type { AtomicCompletenessBatch } from './AtomicRequirementCompletenessProjector'
import type { ExactMailSource } from './ExactMailContextSource'
import { createHmac, timingSafeEqual } from 'node:crypto'
import type { Kysely } from 'kysely'
import { z } from 'zod'

import type { Database } from '../../config/database'
import {
  createAtomicContextService,
  atomicContextReadInputSchema,
  atomicContextResponseV2Schema,
  type AtomicContextReadInput,
  type AtomicContextResponseV2,
  type AtomicContextV2Reader,
} from './AtomicContextService'
import {
  ATOMIC_SEMANTIC_RESOLUTION_RESULT_SCHEMA,
  AtomicSemanticContinuationMismatchError,
  atomicSemanticResolutionRequestSchema,
  atomicSemanticResolutionResultSchema,
  type AtomicSemanticClaim,
  type AtomicSemanticResolutionContradiction,
  type AtomicSemanticResolutionRequest,
  type SemanticSelector,
} from './AtomicUnitSemanticResolutionContracts'
import { canonicalJson, stableHash } from './AtomicUnitStore'
import type { AtomicContextReadProfile } from './AtomicContextProfileContract'

/** Resolves the canonical authorized readers, fences a full traversal, and pages retained claims.
 * Oversized individual records remain explicit gaps until all consumers support exact fragments.
 */

export type AtomicSemanticResolutionResult = z.infer<typeof atomicSemanticResolutionResultSchema>
type WorkingContextBundle = AtomicSemanticResolutionRequest['working_context']
type CurrentRef = AtomicSemanticResolutionRequest['current_refs'][number]

export interface AtomicUnitSemanticResolutionOutcome {
  readonly working_context: WorkingContextBundle
  readonly result: AtomicSemanticResolutionResult
  readonly atomic_context?: AtomicContextResponseV2
}

export interface ProfileReadOptions {
  readonly exact_mail_scope?: { readonly subject_ids: readonly string[]; readonly sources: readonly ExactMailSource[] }
  readonly profile?: AtomicContextReadProfile
  readonly label_keys?: readonly string[]
}

interface SelectorCoverage {
  readonly status: 'complete' | 'partial' | 'disabled' | 'unavailable'
  readonly examined_count: number
  readonly eligible_count: number
  readonly returned_count: number
  readonly limitations: readonly string[]
}

interface RefOutcome {
  readonly current: SelectorCoverage
  readonly historical: SelectorCoverage
  readonly relationships: SelectorCoverage
  readonly unitSetHash: string
  readonly preparedGenerationRef: string
  readonly authorizationComplete: boolean
  readonly currentPages: readonly AtomicContextResponseV2[]
  readonly historicalPages: readonly AtomicContextResponseV2[]
  readonly currentFailure: string | null
  readonly historicalFailure: string | null
  readonly currentClaims: readonly AtomicSemanticClaim[]
  readonly historicalClaims: readonly AtomicSemanticClaim[]
  readonly contradictions: readonly AtomicSemanticResolutionContradiction[]
}

type SafeRead =
  | { readonly ok: true; readonly response: AtomicContextResponseV2 | undefined }
  | { readonly ok: false }

type CurrentUnitEntry = AtomicContextResponseV2['current']['units'][number]
type UnitAssertion = CurrentUnitEntry['assertion']
type StableRefSource = UnitAssertion['lineage']['sources'][number]

const MAX_SEMANTIC_CLAIMS_IN_RESULT = 100
const MAX_CURRENT_REFS_PROCESSED = 50

export class AtomicUnitSemanticResolutionContractError extends Error {
  readonly code = 'ATOMIC_SEMANTIC_RESOLUTION_CONTRACT_FAILED'

  constructor(message: string) {
    super(message)
    this.name = 'AtomicUnitSemanticResolutionContractError'
  }
}

export type AtomicContextCursorSecretProvider = () => Promise<string>

export class AtomicUnitSemanticResolutionFacade {
  constructor(
    private readonly contextReader: AtomicContextV2Reader,
    _clock: () => Date = () => new Date(),
    private readonly cursorSecret: AtomicContextCursorSecretProvider = loadAtomicContextCursorSecret
  ) {}

  async resolve(
    requestInput: unknown,
    profileRead?: ProfileReadOptions
  ): Promise<AtomicUnitSemanticResolutionOutcome> {
    const request = atomicSemanticResolutionRequestSchema.parse(requestInput)
    if (
      Object.keys(request.continuations ?? {}).some(
        (selector) => selector !== 'current' && selector !== 'historical'
      )
    ) {
      throw new AtomicSemanticContinuationMismatchError(
        'This selector has no supported Atomic Context continuation. Restart the read.'
      )
    }
    const refs = request.current_refs.slice(0, MAX_CURRENT_REFS_PROCESSED)
    if (profileRead?.profile && refs.length !== 1)
      throw new AtomicUnitSemanticResolutionContractError(
        'A raw profile projection requires exactly one selected object.'
      )
    // Invalid refs retain their existing per-ref failure; they cannot poison another ref
    // by entering a UUID-array batch before its own reader validation.
    const batchRefIds = refs.filter(ref => atomicContextReadInputSchema.shape.object_ref_id.safeParse(ref.object_ref_id).success)
      .map(ref => ref.object_ref_id)
    const deadline = Date.now() + request.bounds.deadline_ms
    const readSnapshot = () => {
      // Confirmation owns a fresh count batch: never mask changes between the two snapshots.
      const batch = {tenantId: request.actor.tenant_id, objectRefIds: batchRefIds}
      return Promise.all(refs.map((ref) => this.resolveRef(request, ref, deadline, profileRead, batch)))
    }
    const first = await readSnapshot()
    const confirmed = await readSnapshot()
    const snapshotHash = (entries: readonly RefOutcome[]) =>
      stableHash(
        'atomic-semantic-logical-snapshot-v1',
        entries.map((entry) => entry.unitSetHash).sort()
      )
    if (snapshotHash(first) !== snapshotHash(confirmed)) {
      throw new AtomicSemanticContinuationMismatchError(
        'Atomic Context changed during the authorized read. Restart the read; no mixed snapshot was returned.',
        {
          current_pages_equal: canonicalJson(first.map(entry => entry.currentPages)) === canonicalJson(confirmed.map(entry => entry.currentPages)),
          timeline_pages_equal: canonicalJson(first.map(entry => entry.historicalPages)) === canonicalJson(confirmed.map(entry => entry.historicalPages)),
          current_failures_equal: canonicalJson(first.map(entry => entry.currentFailure)) === canonicalJson(confirmed.map(entry => entry.currentFailure)),
          timeline_failures_equal: canonicalJson(first.map(entry => entry.historicalFailure)) === canonicalJson(confirmed.map(entry => entry.historicalFailure)),
          first_current_page_count: first.reduce((count, entry) => count + entry.currentPages.length, 0),
          confirmed_current_page_count: confirmed.reduce((count, entry) => count + entry.currentPages.length, 0),
          first_timeline_page_count: first.reduce((count, entry) => count + entry.historicalPages.length, 0),
          confirmed_timeline_page_count: confirmed.reduce((count, entry) => count + entry.historicalPages.length, 0),
        }
      )
    }
    const perRef = confirmed

    const current = combineSelector(
      perRef.map((entry) => entry.current),
      refs.length
    )
    const historical = combineSelector(
      perRef.map((entry) => entry.historical),
      refs.length
    )
    const relationships = request.effective_selectors.relationships
      ? combineSelector(
          perRef.map((entry) => entry.relationships),
          refs.length
        )
      : disabledCoverage()
    const vector = gatedUnimplementedCoverage(
      request.effective_selectors.vector,
      'VECTOR_READER_NOT_IMPLEMENTED'
    )
    const evidence = gatedUnimplementedCoverage(
      request.effective_selectors.evidence !== 'none',
      'EVIDENCE_READER_NOT_IMPLEMENTED'
    )

    const baseCoverage: Record<SemanticSelector, SelectorCoverage> = {
      current,
      historical,
      relationships,
      vector,
      evidence,
    }
    const unitSetHash = stableHash('atomic-semantic-resolution-unit-set-v1', {
      refs: perRef.map((entry) => entry.unitSetHash).sort(),
    })
    const preparedGenerationRef = stableHash('atomic-semantic-resolution-prepared-generation-v1', {
      refs: perRef.map((entry) => entry.preparedGenerationRef).sort(),
    })
    const traceRef = stableHash('atomic-semantic-resolution-trace-v1', {
      tenant: request.actor.tenant_id,
      user: request.actor.user_id,
      workspace: request.actor.workspace_key,
      route: request.route.route_revision,
      capability: `${request.route.capability_id}@${request.route.capability_version}`,
      query: request.query.normalized_hash,
      refCount: refs.length,
      unitSetHash,
      preparedGenerationRef,
    })

    const allClaims = sortClaimsDeterministically(
      dedupeClaims(perRef.flatMap((entry) => [...entry.currentClaims, ...entry.historicalClaims]))
    )
    const allContradictions = [
      ...new Map(
        perRef
          .flatMap((entry) => entry.contradictions)
          .map((entry) => [entry.contradiction_group_id, entry])
      ).values(),
    ].sort((left, right) => left.contradiction_group_id.localeCompare(right.contradiction_group_id))
    const scopeHash = stableHash('atomic-semantic-continuation-scope-v2', {
      actor: request.actor,
      route: request.route,
      query: request.query.normalized_hash,
      refs: [...refs].sort((left, right) => left.object_ref_id.localeCompare(right.object_ref_id)),
      profileRead,
      selectors: request.effective_selectors,
      bounds: request.bounds,
      unitSetHash,
      preparedGenerationRef,
    })
    const resumePositions = await decodeContinuation(
      request.continuations,
      scopeHash,
      this.cursorSecret
    )
    if (profileRead?.profile && profileRead.profile !== 'timeline' && resumePositions.historical !== 0) {
      throw new AtomicSemanticContinuationMismatchError(
        'Historical continuation requires the same timeline profile. Restart the read.'
      )
    }
    const contentBudget = request.bounds.max_chars
    let selectionLimit = Math.min(request.bounds.max_claims, MAX_SEMANTIC_CLAIMS_IN_RESULT)
    for (;;) {
      const coverage = { ...baseCoverage }
      const semanticClaims: AtomicSemanticClaim[] = []
      const contradictions: AtomicSemanticResolutionContradiction[] = []
      const omissions: AtomicSemanticResolutionResult['omissions'] = []
      const continuations: AtomicSemanticResolutionResult['continuations'] = {}
      const positions = { ...resumePositions }
      const remainingSelectors: Array<'current' | 'historical'> = []
      let remainingCount = selectionLimit
      let remainingChars = contentBudget
      let returnedWholeRecordBeyondBudget = false
      for (const selector of ['current', 'historical'] as const) {
        if (coverage[selector].status === 'disabled') continue
        const records = [
          ...allClaims.filter((claim) => claim.current_state === selector),
          ...(selector === 'current' ? allContradictions : []),
        ]
        let position = resumePositions[selector]
        if (position > records.length)
          throw new AtomicSemanticContinuationMismatchError(
            'Continuation position is outside the current snapshot. Restart the read.'
          )
        let returned = 0
        while (position < records.length) {
          const record = records[position]!
          const size = JSON.stringify(record).length
          if (remainingCount === 0) break
          if (size > remainingChars && semanticClaims.length + contradictions.length > 0) break
          if (size > remainingChars) returnedWholeRecordBeyondBudget = true
          if ('claim_id' in record) semanticClaims.push(record)
          else contradictions.push(record)
          remainingChars = Math.max(0, remainingChars - size)
          remainingCount -= 1
          returned += 1
          position += 1
        }
        positions[selector] = position
        const original = coverage[selector]
        const hasMore = position < records.length
        const authorizationComplete = perRef.every((entry) => entry.authorizationComplete)
        const upstreamGap = Math.max(0, original.eligible_count - original.returned_count)
        const gap =
          upstreamGap > 0 ||
          original.status !== 'complete' ||
          !authorizationComplete
        coverage[selector] = {
          ...original,
          status:
            original.status === 'unavailable'
              ? 'unavailable'
              : hasMore || gap
                ? 'partial'
                : 'complete',
          examined_count:
            records.length +
            upstreamGap +
            Math.max(0, original.examined_count - original.eligible_count),
          eligible_count: records.length + upstreamGap,
          returned_count: returned,
          limitations: [
            ...original.limitations,
            ...(!authorizationComplete
              ? [
                  'Current authorization snapshot metadata is unavailable; continuation cannot be verified. Tell the user this view is incomplete.',
                ]
              : []),
            ...(hasMore && authorizationComplete
              ? [
                  'More Atomic Context remains. Continue with the supplied token and tell the user this answer is partial.',
                ]
              : []),
          ],
        }
        if (hasMore) {
          if (authorizationComplete) remainingSelectors.push(selector)
          omissions.push({
            selector,
            reason_code: 'ATOMIC_CONTEXT_PAGE_CONTINUES',
            count: records.length - position,
            resumable: authorizationComplete,
            continuation_ref: null,
          })
        }
        if (upstreamGap)
          omissions.push({
            selector,
            reason_code: 'ATOMIC_CONTEXT_UPSTREAM_INCOMPLETE',
            count: upstreamGap,
            resumable: false,
            continuation_ref: null,
          })

      }
      // Every opaque slot resumes this complete page selection, including an exhausted stream.
      // Compute only after both streams have consumed the shared count and content budget.
      if (remainingSelectors.length > 0) {
        const payload = `acu2.${scopeHash}.${positions.current}.${positions.historical}`
        const token = `${payload}.${await signContinuation(payload, this.cursorSecret)}`
        for (const selector of remainingSelectors) continuations[selector] = token
        for (const omission of omissions) {
          if (omission.resumable) omission.continuation_ref = token
        }
      }
      for (const selector of ['relationships', 'vector', 'evidence'] as const) {
        const bucket = coverage[selector]
        const count = bucket.eligible_count - bucket.returned_count
        if (count > 0)
          omissions.push({
            selector,
            reason_code: bucket.limitations[0] ?? 'ATOMIC_CONTEXT_INCOMPLETE',
            count,
            resumable: false,
            continuation_ref: null,
          })
      }

      const result = {
        schema: ATOMIC_SEMANTIC_RESOLUTION_RESULT_SCHEMA,
        status: overallStatus(coverage),
        coverage,
        omissions,
        continuations,
        fences: {
          route_revision: request.route.route_revision,
          visibility_policy_revision: request.actor.visibility_policy_revision,
          unit_set_hash: unitSetHash,
          prepared_generation_ref: preparedGenerationRef,
          representation_revision: null,
        },
        trace_ref: traceRef,
        working_context: request.working_context,
        semantic_claims: semanticClaims,
        contradictions,
      }

      const rawContext = profileRead?.profile ? projectRawContext(perRef[0]!, result) : undefined
      const metadataOutcomeChars = JSON.stringify({
        working_context: request.working_context,
        result: { ...result, semantic_claims: [], contradictions: [] },
      }).length
      const wholeOutcomeChars = JSON.stringify({
        working_context: request.working_context,
        result,
        ...(rawContext ? { atomic_context: rawContext } : {}),
      }).length
      if (wholeOutcomeChars > request.bounds.max_chars) {
        const selectedCount = semanticClaims.length + contradictions.length
        const singleWholeRecordExceedsPage =
          selectedCount === 1 &&
          returnedWholeRecordBeyondBudget &&
          metadataOutcomeChars <= request.bounds.max_chars
        if (!singleWholeRecordExceedsPage) {
          if (selectedCount <= 1)
            throw new AtomicUnitSemanticResolutionContractError(
              'Atomic Context metadata and required disclosures exceed the caller character budget. No incomplete content was presented as complete.'
            )
          // Aggregate metadata can shrink the page window, but records stay whole and unreturned
          // records remain reachable through the continuation.
          selectionLimit = selectedCount - 1
          continue
        }
      }
      let validated: AtomicSemanticResolutionResult
      try {
        validated = atomicSemanticResolutionResultSchema.parse(result)
      } catch (error) {
        throw new AtomicUnitSemanticResolutionContractError(
          `Assembled semantic resolution result violated its own frozen contract: ${
            error instanceof Error ? error.message : String(error)
          }`
        )
      }
      return {
        working_context: request.working_context,
        result: validated,
        ...(rawContext ? { atomic_context: rawContext } : {}),
      }
    }
  }

  private async resolveRef(
    request: AtomicSemanticResolutionRequest,
    ref: CurrentRef,
    deadline: number,
    profileRead?: ProfileReadOptions,
    completenessBatch?: AtomicCompletenessBatch
  ): Promise<RefOutcome> {
    const limit = clamp(request.bounds.max_claims, 1, 100)
    const baseInput = {
      tenant_id: request.actor.tenant_id,
      user_id: request.actor.user_id,
      object_ref_id: ref.object_ref_id,
      limit,
      ...(profileRead?.label_keys ? { label_keys: [...profileRead.label_keys] } : {}),
    }

    const traverse = async (
      profile: AtomicContextReadProfile,
      stream: 'current' | 'historical'
    ) => {
      const pages: AtomicContextResponseV2[] = []
      const seen = new Set<string>()
      let cursor: string | undefined
      for (;;) {
        if (Date.now() >= deadline) return { pages: [], failure: 'CONTEXT_TRAVERSAL_DEADLINE' }
        const outcome = await this.safeRead({
          ...baseInput,
          profile,
          ...(stream === 'current' ? { after: cursor } : { events_after: cursor }),
        }, profileRead?.exact_mail_scope?.subject_ids.includes(ref.object_ref_id) ? profileRead.exact_mail_scope.sources : undefined, completenessBatch)
        if (Date.now() >= deadline) return { pages: [], failure: 'CONTEXT_TRAVERSAL_DEADLINE' }
        if (!outcome.ok) return { pages: [], failure: 'CONTEXT_READER_ERROR' }
        if (!outcome.response) return { pages: [], failure: 'SUBJECT_NOT_READABLE' }
        pages.push(outcome.response)
        const next =
          stream === 'current'
            ? outcome.response.continuation_ref
            : outcome.response.events_continuation_ref
        if (!next) return { pages, failure: null }
        if (seen.has(next)) return { pages: [], failure: 'CONTEXT_CONTINUATION_DID_NOT_ADVANCE' }
        seen.add(next)
        cursor = next
      }
    }
    const [currentRead, timelineRead] = await Promise.all([
      traverse(profileRead?.profile ?? 'current', 'current'),
      profileRead?.profile && profileRead.profile !== 'timeline'
        ? Promise.resolve({ pages: [] as AtomicContextResponseV2[], failure: null })
        : traverse('timeline', 'historical'),
    ])
    const currentOutcome: SafeRead = currentRead.failure
      ? { ok: false }
      : { ok: true, response: currentRead.pages[0] }

    let current = currentRead.failure
      ? unavailableCoverage(currentRead.failure)
      : combineSelector(currentRead.pages.map(currentSelectorCoverage), currentRead.pages.length)
    let historical =
      profileRead?.profile && profileRead.profile !== 'timeline'
        ? disabledCoverage()
        : timelineRead.failure
          ? unavailableCoverage(timelineRead.failure)
          : combineSelector(
              timelineRead.pages.map(historicalSelectorCoverage),
              timelineRead.pages.length
            )
    const relationships =
      currentOutcome.ok && currentOutcome.response?.relations
        ? relationshipsSelectorCoverage(currentOutcome.response.relations)
        : unavailableCoverage('RELATIONS_READER_UNAVAILABLE')

    const currentMapped = currentRead.pages.map((page) =>
      buildRefClaims(ref.object_ref_id, page, undefined)
    )
    const historicalMapped = timelineRead.pages.map((page) =>
      buildRefClaims(ref.object_ref_id, undefined, page)
    )
    const currentClaims = currentMapped.flatMap((page) => page.currentClaims)
    const historicalClaims = historicalMapped.flatMap((page) => page.historicalClaims)
    const contradictions = currentMapped.flatMap((page) => page.contradictions)
    if (currentMapped.some((page) => page.mappingFailed))
      current = {
        ...current,
        status: 'partial',
        returned_count: currentClaims.length + contradictions.length,
        limitations: [...current.limitations, 'ATOMIC_CONTEXT_CLAIM_MAPPING_FAILED'],
      }
    if (historicalMapped.some((page) => page.mappingFailed))
      historical = {
        ...historical,
        status: 'partial',
        returned_count: historicalClaims.length,
        limitations: [...historical.limitations, 'ATOMIC_CONTEXT_CLAIM_MAPPING_FAILED'],
      }

    return {
      current,
      historical,
      relationships,
      currentPages: currentRead.pages,
      historicalPages: timelineRead.pages,
      currentFailure: currentRead.failure,
      historicalFailure: timelineRead.failure,
      currentClaims,
      historicalClaims,
      contradictions,
      unitSetHash: stableHash('atomic-context-authorized-traversal-v1', {
        ref: ref.object_ref_id,
        current: {
          failure: currentRead.failure,
          units: currentRead.pages.flatMap(page => page.current.units),
          contradictions: currentRead.pages.flatMap(page => page.current.contradictions.map(group => ({
            id: group.contradiction_group_id,
            head: group.head,
            assertions: group.assertions,
            inactiveAssertionCount: group.inactive_assertion_count,
            activeAssertionCount: group.active_assertion_count,
          }))),
          otherSourceStateCount: otherCurrentSourceStates(currentRead.pages),
        },
        historical: {
          failure: timelineRead.failure,
          events: timelineRead.pages.flatMap(page => page.events),
          otherSourceStateCount: otherHistoricalSourceStates(timelineRead.pages),
        },
      }),
      preparedGenerationRef:
        currentOutcome.ok && currentOutcome.response
          ? currentOutcome.response.prepared_generation.generation_ref
          : stableHash('atomic-semantic-resolution-ref-unavailable-generation-v1', {
              ref: ref.object_ref_id,
            }),
      authorizationComplete: [...currentRead.pages, ...timelineRead.pages].every((page) =>
        [
          ...page.current.units.map((entry) => entry.assertion),
          ...page.current.contradictions.flatMap((entry) => entry.assertions),
          ...page.events.map((entry) => entry.assertion),
        ].every((assertion) => Boolean(assertion.authorization_snapshot_hash))
      ),
    }
  }

  private async safeRead(input: AtomicContextReadInput, exactMailSources?: readonly ExactMailSource[], completenessBatch?: AtomicCompletenessBatch): Promise<SafeRead> {
    try {
      return { ok: true, response: await this.contextReader.readV2(input, exactMailSources || completenessBatch ? { tenantId: input.tenant_id, userId: input.user_id,
        ...(exactMailSources ? {exactMailSources} : {}), ...(completenessBatch ? {completenessBatch} : {}) } : undefined) }
    } catch {
      return { ok: false }
    }
  }
}

export function createAtomicUnitSemanticResolutionFacade(
  db: Kysely<Database>
): AtomicUnitSemanticResolutionFacade {
  return new AtomicUnitSemanticResolutionFacade(createAtomicContextService(db))
}

function otherCurrentSourceStates(pages: readonly AtomicContextResponseV2[]): number {
  return pages.reduce((total, { coverage }) => total + (coverage.other_source_state_count ?? 0) -
    (coverage.other_historical_source_state_count ?? 0), 0)
}

function otherHistoricalSourceStates(pages: readonly AtomicContextResponseV2[]): number {
  return pages.reduce((total, { coverage }) => total + (coverage.other_historical_source_state_count ?? 0), 0)
}

function projectRawContext(
  ref: RefOutcome,
  result: Pick<
    AtomicSemanticResolutionResult,
    'status' | 'semantic_claims' | 'contradictions' | 'omissions' | 'fences' | 'continuations'
  > & {
    readonly coverage: Readonly<Record<SemanticSelector, SelectorCoverage>>
  }
): AtomicContextResponseV2 | undefined {
  const base = ref.currentPages[0] ?? ref.historicalPages[0]
  if (!base) return undefined
  const otherCurrentCount = otherCurrentSourceStates(ref.currentPages)
  const otherHistoryCount = otherHistoricalSourceStates(ref.historicalPages)
  const currentIds = new Set(
    result.semantic_claims
      .filter((claim) => claim.current_state === 'current')
      .map((claim) => claim.claim_id)
  )
  const historicalIds = new Set(
    result.semantic_claims
      .filter((claim) => claim.current_state === 'historical')
      .map((claim) => claim.claim_id)
  )
  const units = ref.currentPages
    .flatMap((page) => page.current.units)
    .filter((entry) => currentIds.has(entry.assertion.unit_id))
  const events = ref.historicalPages
    .flatMap((page) => page.events)
    .filter((entry) => historicalIds.has(entry.assertion.unit_id))
  const contradictionIds = new Set(
    result.contradictions.map((entry) => entry.contradiction_group_id)
  )
  const rawContradictions = ref.currentPages
    .flatMap((page) => page.current.contradictions)
    .filter((entry) => contradictionIds.has(entry.contradiction_group_id))
  const limitations = [
    ...new Set(Object.values(result.coverage).flatMap((coverage) => coverage.limitations)),
  ]
  const omitted = result.omissions.reduce((total, entry) => total + entry.count, 0)
  const remaining = (selector: 'current' | 'historical') =>
    result.omissions
      .filter((entry) => entry.selector === selector)
      .reduce((total, entry) => total + entry.count, 0)
  const status =
    result.status === 'complete'
      ? 'success'
      : result.status === 'unavailable'
        ? 'unknown'
        : 'partial'
  return atomicContextResponseV2Schema.parse({
    ...base,
    status,
    current: { units, contradictions: rawContradictions },
    events,
    unit_set_hash: result.fences.unit_set_hash,
    continuation_ref: result.continuations.current ?? null,
    events_continuation_ref: result.continuations.historical ?? null,
    limitations,
    omitted_count: omitted,
    omissions: {
      ...base.omissions,
      total_count: omitted,
      historical_event_count: remaining('historical'),
    },
    coverage: {
      ...base.coverage,
      status:
        result.status === 'unavailable'
          ? 'unavailable'
          : result.status === 'complete'
            ? 'complete'
            : 'partial',
      scanned_head_count: result.coverage.current.examined_count + otherCurrentCount,
      other_source_state_count: otherCurrentCount + otherHistoryCount,
      other_historical_source_state_count: otherHistoryCount,
      returned_head_count: units.length + result.contradictions.length,
      current_unit_count: units.length,
      contradiction_count: result.contradictions.length,
      historical_event_count: events.length,
      scanned_event_count: result.coverage.historical.examined_count + otherHistoryCount,
      omitted_head_count: remaining('current'),
      omitted_event_count: remaining('historical'),
      evidence_ref_count: [
        ...units.map((entry) => entry.assertion),
        ...rawContradictions.flatMap((entry) => entry.assertions),
        ...events.map((entry) => entry.assertion),
      ].reduce((total, assertion) => total + assertion.lineage.evidence_refs.length, 0),
      continuation_available: Boolean(
        result.continuations.current || result.continuations.historical
      ),
      scan_bound_reached: false,
      limitations,
    },
  })
}

function currentSelectorCoverage(response: AtomicContextResponseV2): SelectorCoverage {
  const returned = response.current.units.length + response.current.contradictions.length
  const eligible = returned + response.coverage.omitted_head_count
  const limitations = response.limitations.filter(
    (value) => value !== 'SCAN_BOUND_REACHED' && value !== 'HISTORICAL_EVENT_LIMIT_REACHED'
  )
  const partial =
    eligible !== returned ||
    response.coverage.omitted_assertion_count > 0 ||
    response.prepared_generation.state !== 'current' ||
    limitations.length > 0
  return {
    status: partial ? 'partial' : 'complete',
    examined_count: eligible,
    eligible_count: eligible,
    returned_count: returned,
    limitations,
  }
}

function historicalSelectorCoverage(response: AtomicContextResponseV2): SelectorCoverage {
  const returned = response.events.length
  const eligible = returned + response.coverage.omitted_event_count
  const limitations = response.limitations.filter(
    (value) => value !== 'HISTORICAL_EVENT_LIMIT_REACHED' && value !== 'SCAN_BOUND_REACHED'
  )
  return {
    status:
      eligible !== returned ||
      response.prepared_generation.state !== 'current' ||
      limitations.length > 0
        ? 'partial'
        : 'complete',
    examined_count: eligible,
    eligible_count: eligible,
    returned_count: returned,
    limitations,
  }
}

function relationshipsSelectorCoverage(
  relations: NonNullable<AtomicContextResponseV2['relations']>
): SelectorCoverage {
  const examined = relations.coverage.scanned_count
  const returned = relations.coverage.returned_count
  const eligible = clamp(returned + relations.coverage.omitted_count, returned, examined)
  return {
    status:
      relations.coverage.state === 'unknown'
        ? 'unavailable'
        : statusFromCounts(examined, eligible, returned),
    examined_count: examined,
    eligible_count: eligible,
    returned_count: returned,
    limitations: [...relations.limitations],
  }
}
function buildRefClaims(
  objectRefId: string,
  currentResponse: AtomicContextResponseV2 | undefined,
  timelineResponse: AtomicContextResponseV2 | undefined
): {
  readonly currentClaims: readonly AtomicSemanticClaim[]
  readonly historicalClaims: readonly AtomicSemanticClaim[]
  readonly contradictions: readonly AtomicSemanticResolutionContradiction[]
  readonly mappingFailed: boolean
} {
  try {
    const currentClaims = currentResponse
      ? currentResponse.current.units.map((entry) =>
          mapAssertionToClaim(entry.assertion, {
            subjectRef: objectRefId,
            cardinalityKey: entry.head.cardinality_key,
            currentState: 'current',
          })
        )
      : []
    const historicalClaims = timelineResponse
      ? timelineResponse.events.map((event) =>
          mapAssertionToClaim(event.assertion, {
            subjectRef: objectRefId,
            cardinalityKey: null,
            currentState: 'historical',
          })
        )
      : []
    const contradictions = currentResponse ? currentResponse.current.contradictions : []
    return { currentClaims, historicalClaims, contradictions, mappingFailed: false }
  } catch {
    return { currentClaims: [], historicalClaims: [], contradictions: [], mappingFailed: true }
  }
}

function mapAssertionToClaim(
  assertion: UnitAssertion,
  input: {
    readonly subjectRef: string
    readonly cardinalityKey: string | null
    readonly currentState: 'current' | 'historical'
  }
): AtomicSemanticClaim {
  return {
    claim_id: assertion.unit_id,
    rendered_content: renderClaimContent(assertion),
    unit_ref: assertion.unit_id,
    subject_ref: input.subjectRef,
    label: { key: assertion.label_key, schema_version: assertion.label_schema_version },
    semantic_identity: {
      semantic_fingerprint: assertion.lineage.semantic_fingerprint,
      canonical_meaning_hash: assertion.lineage.canonical_meaning_hash,
      cardinality_key: input.cardinalityKey,
    },
    source_refs: assertion.lineage.sources.map((source) => mapStableRef(source, 'source')),
    evidence_refs: assertion.lineage.evidence_refs.map((evidence) =>
      mapStableRef(evidence, 'evidence')
    ),
    source_set_hash: assertion.lineage.source_set_hash,
    evidence_set_hash: assertion.lineage.evidence_set_hash,
    authority_class: assertion.assessment.authority_class,
    derivation_type: 'stored_assertion',
    observer_ref: null,
    current_state: input.currentState,
    selection_origins: ['exact'],
    ranking_score: null,
    limitations: [...assertion.assessment.limitations],
    instruction_authority: false,
  }
}

function renderClaimContent(assertion: UnitAssertion): string {
  const rendered = JSON.stringify({
    label_key: assertion.label_key,
    value: assertion.value,
    qualifiers: assertion.qualifiers,
  })
  return rendered
}

function mapStableRef(
  entry: Pick<StableRefSource, 'object_ref_id' | 'source_version' | 'source_hash' | 'address_hash'>,
  kind: 'source' | 'evidence'
): AtomicSemanticClaim['source_refs'][number] {
  const version = entry.source_version.trim()
  return {
    ref: entry.address_hash,
    kind,
    object_ref: entry.object_ref_id,
    source_hash: entry.source_hash,
    version: version.length > 0 ? version : null,
  }
}
function dedupeClaims(claims: readonly AtomicSemanticClaim[]): AtomicSemanticClaim[] {
  const byId = new Map<string, AtomicSemanticClaim>()
  for (const claim of claims) {
    const existing = byId.get(claim.claim_id)
    if (!existing) {
      byId.set(claim.claim_id, claim)
      continue
    }
    const mergedOrigins = [
      ...new Set([...existing.selection_origins, ...claim.selection_origins]),
    ].sort()
    const base = claim.subject_ref < existing.subject_ref ? claim : existing
    byId.set(claim.claim_id, { ...base, selection_origins: mergedOrigins })
  }
  return [...byId.values()]
}

const CURRENT_STATE_ORDER: Record<AtomicSemanticClaim['current_state'], number> = {
  current: 0,
  historical: 1,
  contested: 2,
}
function sortClaimsDeterministically(
  claims: readonly AtomicSemanticClaim[]
): AtomicSemanticClaim[] {
  return [...claims].sort((left, right) => {
    const stateOrder =
      CURRENT_STATE_ORDER[left.current_state] - CURRENT_STATE_ORDER[right.current_state]
    if (stateOrder !== 0) return stateOrder
    const leftScore = left.ranking_score?.value ?? null
    const rightScore = right.ranking_score?.value ?? null
    if (leftScore !== rightScore) {
      if (leftScore === null) return 1
      if (rightScore === null) return -1
      return rightScore - leftScore
    }
    return left.claim_id < right.claim_id ? -1 : left.claim_id > right.claim_id ? 1 : 0
  })
}
function unavailableCoverage(reasonCode: string): SelectorCoverage {
  return {
    status: 'unavailable',
    examined_count: 1,
    eligible_count: 1,
    returned_count: 0,
    limitations: [reasonCode],
  }
}

function disabledCoverage(): SelectorCoverage {
  return {
    status: 'disabled',
    examined_count: 0,
    eligible_count: 0,
    returned_count: 0,
    limitations: [],
  }
}

function gatedUnimplementedCoverage(
  effectivelyEnabled: boolean,
  reasonCode: string
): SelectorCoverage {
  return effectivelyEnabled
    ? {
        status: 'unavailable',
        examined_count: 1,
        eligible_count: 1,
        returned_count: 0,
        limitations: [reasonCode],
      }
    : disabledCoverage()
}

function statusFromCounts(
  examined: number,
  eligible: number,
  returned: number
): 'complete' | 'partial' {
  return examined === eligible && eligible === returned ? 'complete' : 'partial'
}

function combineSelector(entries: readonly SelectorCoverage[], refCount: number): SelectorCoverage {
  if (refCount === 0) {
    return {
      status: 'complete',
      examined_count: 0,
      eligible_count: 0,
      returned_count: 0,
      limitations: [],
    }
  }
  if (
    entries.some(
      (entry) =>
        entry.returned_count > entry.eligible_count || entry.eligible_count > entry.examined_count
    )
  ) {
    throw new AtomicUnitSemanticResolutionContractError(
      'Canonical coverage counts violate returned <= eligible <= examined.'
    )
  }
  const returned_count = sum(entries.map((entry) => entry.returned_count))
  const omitted = Math.max(
    0,
    ...entries.map((entry) => entry.eligible_count - entry.returned_count)
  )
  const eligible_count = returned_count + omitted
  const examined_count =
    eligible_count +
    Math.max(0, ...entries.map((entry) => entry.examined_count - entry.eligible_count))
  const limitations = [...new Set(entries.flatMap((entry) => entry.limitations))]
  if (entries.length > 1 && omitted > 0)
    limitations.push(
      'Upstream omission counts are a lower bound because source pages or references may overlap.'
    )
  if (entries.every((entry) => entry.status === 'disabled')) return disabledCoverage()
  const allUnavailable = entries.every((entry) => entry.status === 'unavailable')
  const allComplete = entries.every((entry) => entry.status === 'complete')
  const status = allUnavailable ? 'unavailable' : allComplete ? 'complete' : 'partial'
  return { status, examined_count, eligible_count, returned_count, limitations }
}

async function decodeContinuation(
  continuations: AtomicSemanticResolutionResult['continuations'] | undefined,
  scopeHash: string,
  secretProvider: AtomicContextCursorSecretProvider
): Promise<{ current: number; historical: number }> {
  const tokens = Object.values(continuations ?? {})
  if (tokens.length === 0) return { current: 0, historical: 0 }
  const token = tokens[0]!
  const match = /^acu2\.([a-f0-9]{64})\.([0-9]+)\.([0-9]+)\.([a-f0-9]{64})$/.exec(token)
  const current = match ? Number(match[2]) : Number.NaN
  const historical = match ? Number(match[3]) : Number.NaN
  if (
    tokens.some((entry) => entry !== token) ||
    !match ||
    match[1] !== scopeHash ||
    !Number.isSafeInteger(current) ||
    !Number.isSafeInteger(historical)
  ) {
    throw new AtomicSemanticContinuationMismatchError(
      'Atomic Context continuation is stale, mixed or belongs to another scope. Restart the read.'
    )
  }
  const payload = token.slice(0, token.lastIndexOf('.'))
  const expected = await signContinuation(payload, secretProvider)
  if (!timingSafeEqual(Buffer.from(match[4]!, 'hex'), Buffer.from(expected, 'hex'))) {
    throw new AtomicSemanticContinuationMismatchError(
      'Atomic Context continuation authentication failed or its signing key changed. Restart the read.'
    )
  }
  return { current, historical }
}

async function signContinuation(
  payload: string,
  secretProvider: AtomicContextCursorSecretProvider
): Promise<string> {
  const secret = await secretProvider()
  if (secret.length < 32) {
    throw new AtomicUnitSemanticResolutionContractError(
      'Atomic Context cursor signing secret is not configured.'
    )
  }
  return createHmac('sha256', secret)
    .update('sara.atomic-context.continuation.v2\0')
    .update(payload)
    .digest('hex')
}

async function loadAtomicContextCursorSecret(): Promise<string> {
  // Reuse the existing authenticated Email/asset cursor secret chain; imports stay inert in tests.
  const { env } = await import('../../config/env')
  return env.JWT_SECRET || env.SUPABASE_JWT_SECRET || env.SUPABASE_SERVICE_ROLE_KEY || ''
}

function overallStatus(
  coverage: Record<SemanticSelector, SelectorCoverage>
): AtomicSemanticResolutionResult['status'] {
  const active = Object.values(coverage).filter((entry) => entry.status !== 'disabled')
  if (active.length === 0) return 'complete'
  if (active.every((entry) => entry.status === 'unavailable')) return 'unavailable'
  if (active.every((entry) => entry.status === 'complete')) return 'complete'
  return 'partial'
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(Math.max(value, min), max)
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0)
}
