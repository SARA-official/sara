import type {
  WikiLanguage,
  WikiOmission,
  WikiOmissionReason,
  WikiParticipationCensus,
  WikiSourceCitation,
  WikiVirtualSource,
} from '@sara/contracts'

import type {
  AtomicContextResponse,
  AtomicContextResponseV2,
} from '../../atomic-units/AtomicContextService'
import {
  isWikiThirdPartyUnit,
  normalizeWikiAddress,
  readWikiAboutSubject,
  withoutWikiAboutSubject,
} from './ObjectWikiAboutSubject'
import { admitObjectWikiUnits } from './ObjectWikiAdmission'
import {
  NO_PARTICIPANT_THREADS,
  participationCensus,
  planObjectWikiParticipation,
  type ObjectWikiParticipantThreads,
} from './ObjectWikiParticipation'
import {
  OBJECT_WIKI_MAX_DISCLOSED_IDS,
  OBJECT_WIKI_MAX_HEADS,
  OBJECT_WIKI_READ_PAGE_LIMIT,
  computeObjectWikiUnitSetHash,
  isObjectWikiExcludedLabel,
  normalizeConfirmationState,
  normalizeSupportState,
  qualifiersToText,
  sectionForUnit,
  typedValueToText,
  type ObjectWikiFamilyVocabulary,
  type ObjectWikiInput,
  type ObjectWikiInputSource,
  type ObjectWikiInputUnit,
  type ObjectWikiSubject,
} from './ObjectWikiProjectionContracts'
import type {
  ObjectWikiResolvedSourceCitation,
  ObjectWikiSourceCitationResolver,
} from './ObjectWikiSourceCitationResolver'

/**
 * Input assembly for the object wiki (design section C, "Input"): pages BOTH AU4 reads over the
 * subject's ref and its participating threads, admits at most `OBJECT_WIKI_MAX_UNITS` equivalent
 * assertion groups while retaining every member, resolves citations, and turns every original unit
 * into the alias-addressed row the generator,
 * validator, and renderer share.
 *
 * Two reads, not one. The `current` profile returns the current assertion of
 * every head; the `timeline` profile returns the units that HAVE no head, which for a
 * `historical_event` label is every one of them by construction — `deriveHeadKey` returns
 * `undefined` and `enforceDecisionBoundary` throws for any head action but `historical_only`
 * (AtomicUnitReconciler.ts:704,725). A page assembled from the current read alone therefore could
 * not show a single confirmed decision, commitment, biography event or correction, however large
 * its budget: measured 2026-09-05 in the owner tenant, 129 of the 462 units reachable from Nora
 * Freitag's page are head-less. `AtomicUnitSemanticResolutionFacade.resolveRef` already issues the
 * same pair for the same reason; this is that pattern, not a new query.
 */
export interface ObjectWikiReadInput {
  readonly tenantId: string
  readonly userId: string
  readonly objectType: ObjectWikiSubject['object_type']
  readonly objectId: string
  readonly language: WikiLanguage
}

/**
 * Structural port over `AtomicContextReadCapabilityHandler.execute` (the AU4 read with its rollout
 * cell fence). Typed here rather than imported so the wiki stays outside the frozen Atomic Context
 * compatibility import allowlist; the composition root passes the production handler.
 */
export interface ObjectWikiContextReadPort {
  execute(
    input: {
      readonly tenant_id: string
      readonly user_id: string
      readonly object_ref_id: string
      /**
       * `current` returns head-backed units, `timeline` the head-less historical ones. They are
       * separate rollout cells (`atomic-context.read.profile.<profile>@1.0.0`) and separate reads;
       * the handler resolves and re-checks the fence per call. Both are applied for the owner tenant
       * (measured 2026-09-05: nine applied `atomic-context.read%` decisions, one per profile plus the
       * compatibility alias), and a tenant that holds only one still gets the other half of its page.
       */
      readonly profile: 'current' | 'timeline'
      readonly limit: number
      /** Head cursor of the `current` read. */
      readonly after?: string
      /** Occurrence cursor of the `timeline` read; the two page independently. */
      readonly events_after?: string
    },
    options?: {
      readonly coverageScope?: { readonly tenantId: string; readonly userId: string;
        readonly completenessBatch?: {readonly tenantId: string; readonly objectRefIds: readonly string[]} }
    }
  ): Promise<{ readonly context: AtomicContextResponse | AtomicContextResponseV2 | undefined }>
}

/** Shape of `AtomicContextReadDisabledError`, matched by its `code` rather than by import. */
interface ContextReadDisabledLike {
  readonly code: 'ATOMIC_CONTEXT_DISABLED'
  readonly state: string
  readonly stage: string
  readonly reason: string
}

export interface ObjectWikiReadContext {
  readonly units: ReadonlyArray<{
    readonly assertion: AtomicContextResponse['units'][number]['assertion']
    /** `null` for a head-less historical unit; see `ObjectWikiInputUnit.head`. */
    readonly head: AtomicContextResponse['units'][number]['head'] | null
    readonly contested: boolean
    readonly contradiction_group_id: string | null
    readonly linked_object_ref_ids?: readonly string[]
  }>
  readonly omitted: readonly WikiOmission[]
  readonly limitations: readonly string[]
  /**
   * The denominator for `coverage.complete`: every thread the subject takes
   * part in, how many of them this read actually covered, and the difference. `null` for a subject
   * with no participation model — a page that cannot count its material must not invent a count.
   */
  readonly participation: WikiParticipationCensus | null
  /** Set by `ObjectWikiVirtualUnits` when a provider was consulted; the AU4 read never sets it. */
  readonly virtual_sources?: readonly WikiVirtualSource[]
}

/**
 * One disclosure entry: what was left out, how much of it, and — — WHICH
 * ids, so a reader can fetch it. `bounded` marks the list as a sample when it hits
 * `OBJECT_WIKI_MAX_DISCLOSED_IDS`, because a disclosure that silently cut its own id list would
 * repeat the defect it exists to fix.
 */
export function wikiOmission(
  reason: WikiOmissionReason,
  ids: { readonly unit_ids?: readonly string[]; readonly thread_ids?: readonly string[] },
  count = ids.unit_ids?.length ?? ids.thread_ids?.length ?? 0
): WikiOmission {
  const bounded = (values: readonly string[] | undefined) =>
    values === undefined
      ? undefined
      : {
          list: values.slice(0, OBJECT_WIKI_MAX_DISCLOSED_IDS),
          truncated: values.length > OBJECT_WIKI_MAX_DISCLOSED_IDS,
        }
  const units = bounded(ids.unit_ids)
  const threads = bounded(ids.thread_ids)
  return {
    reason,
    count,
    ...(units ? { unit_ids: units.list } : {}),
    ...(units?.truncated ? { unit_ids_truncated: true as const } : {}),
    ...(threads ? { thread_ids: threads.list } : {}),
    ...(threads?.truncated ? { thread_ids_truncated: true as const } : {}),
  }
}

export class ObjectWikiSubjectNotFoundError extends Error {
  readonly code = 'WIKI_SUBJECT_NOT_FOUND'

  constructor(readonly reason: 'SUBJECT_UNKNOWN' | 'SUBJECT_NOT_READABLE') {
    super(`Object wiki subject not found (${reason}).`)
    this.name = 'ObjectWikiSubjectNotFoundError'
  }
}

export class ObjectWikiRolloutDeniedError extends Error {
  readonly code = 'WIKI_ROLLOUT_DENIED'

  constructor(
    readonly state: string,
    readonly stage: string,
    readonly reason: string
  ) {
    super('Atomic context reads are not enabled for this tenant.')
    this.name = 'ObjectWikiRolloutDeniedError'
  }
}

const PARTICIPANT_THREAD_READ_CONCURRENCY = 5

export async function readObjectWikiContext(
  contextRead: ObjectWikiContextReadPort,
  input: ObjectWikiReadInput,
  subject: ObjectWikiSubject,
  participantThreads: ObjectWikiParticipantThreads = NO_PARTICIPANT_THREADS
): Promise<ObjectWikiReadContext> {
  // One assembly describes one tenant coverage snapshot. Every continuation/tool read starts
  // a new assembly; source admission and actor mailbox checks are never shared through this scope.
  const plan = planObjectWikiParticipation(participantThreads, subject.object_ref_id)
  const coverageScope = { tenantId: input.tenantId, userId: input.userId,
    completenessBatch: {tenantId: input.tenantId, objectRefIds: [subject.object_ref_id, ...plan.included]} }
  const units: ObjectWikiReadContext['units'][number][] = []
  const omissions = new Map<WikiOmissionReason, number>()
  // Thread-level omissions name the threads: "one thread omitted" told the
  // reader nothing it could act on, and it was not even true — the resolver asked the database
  // for at most `MAX + 1` rows, so the count was capped at 1 no matter how many threads existed.
  const omittedThreadIds = new Map<WikiOmissionReason, string[]>()
  const limitations = new Set<string>()
  const addOmission = (reason: WikiOmissionReason, count: number): void => {
    if (count > 0) omissions.set(reason, (omissions.get(reason) ?? 0) + count)
  }
  const addThreadOmission = (reason: WikiOmissionReason, threadRefIds: readonly string[]): void => {
    if (threadRefIds.length === 0) return
    addOmission(reason, threadRefIds.length)
    omittedThreadIds.set(reason, [...(omittedThreadIds.get(reason) ?? []), ...threadRefIds])
  }

  const readCurrentRef = async (
    objectRefId: string,
    maxPages: number
  ): Promise<'read' | 'unreadable' | 'continuation_left'> => {
    let after: string | undefined
    for (let page = 0; page < maxPages; page += 1) {
      let response: AtomicContextResponse | AtomicContextResponseV2 | undefined
      try {
        response = (
          await contextRead.execute(
            {
              tenant_id: input.tenantId,
              user_id: input.userId,
              object_ref_id: objectRefId,
              profile: 'current',
              limit: OBJECT_WIKI_READ_PAGE_LIMIT,
              after,
            },
            { coverageScope }
          )
        ).context
      } catch (error) {
        if (isReadDisabled(error)) {
          throw new ObjectWikiRolloutDeniedError(error.state, error.stage, error.reason)
        }
        throw error
      }
      if (!response) return page === 0 ? 'unreadable' : 'read'
      const linkedObjectRefs = (unitId: string) => response.schema === 'sara.atomic-context-result.v2'
        ? response.relations?.entries.filter(link => link.relation_class === 'object_link' &&
          link.unit_id === unitId && /^(about|author):/.test(link.reason_code))
          .flatMap(link => link.related_object_ref_id ? [link.related_object_ref_id] : []) ?? [] : []
      const current =
        response.schema === 'sara.atomic-context-result.v2'
          ? response.current
          : { units: response.units, contradictions: response.contradictions }
      for (const entry of current.units) {
        units.push({ ...entry, contested: false, contradiction_group_id: null,
          linked_object_ref_ids: linkedObjectRefs(entry.assertion.unit_id) })
      }
      for (const group of current.contradictions) {
        for (const assertion of group.assertions) {
          units.push({
            assertion,
            head: group.head,
            contested: true,
            contradiction_group_id: group.contradiction_group_id,
            linked_object_ref_ids: linkedObjectRefs(assertion.unit_id),
          })
        }
      }
      for (const limitation of [...response.limitations, ...response.coverage.limitations]) {
        limitations.add(limitation)
      }
      const counts: Array<[WikiOmissionReason, number]> = [
        ['policy_filtered', response.omissions.policy_filtered_count],
        ['missing_source', response.omissions.missing_source_count + (response.coverage.other_source_state_count ?? 0)],
        ['lineage_bound_exceeded', response.omissions.lineage_bound_exceeded_count],
        ['incomplete_head', response.omissions.incomplete_head_count],
        ['invalid_contradiction', response.omissions.invalid_contradiction_count],
        ['contract_rejected', response.omissions.contract_rejected_count],
      ]
      for (const [reason, count] of counts) addOmission(reason, count)
      if (!response.continuation_ref || !response.coverage.continuation_available) return 'read'
      after = response.continuation_ref
    }
    return 'continuation_left'
  }

  /**
   * The occurrence half of the same ref. Every unit it returns has `head: null`
   * — the AU4 `timeline` contract selects exactly the labels registered with
   * `cardinality: {kind: 'historical_event'}`, and the store returns the rows no head points at.
   * That label filter is also what keeps this read honest: a SUPERSEDED assertion of an ordinary
   * label is head-less too, and it stays out, because it is old state rather than an occurrence.
   *
   * A denied `timeline` rollout cell is disclosed, not fatal. The two profiles are separate cells,
   * so a tenant can hold one and not the other; failing the whole page over the half it cannot read
   * would withhold the half it can.
   */
  const readHistoricalRef = async (
    objectRefId: string,
    maxPages: number
  ): Promise<'read' | 'unreadable' | 'continuation_left'> => {
    let eventsAfter: string | undefined
    for (let page = 0; page < maxPages; page += 1) {
      let response: AtomicContextResponse | AtomicContextResponseV2 | undefined
      try {
        response = (
          await contextRead.execute(
            {
              tenant_id: input.tenantId,
              user_id: input.userId,
              object_ref_id: objectRefId,
              profile: 'timeline',
              limit: OBJECT_WIKI_READ_PAGE_LIMIT,
              events_after: eventsAfter,
            },
            { coverageScope }
          )
        ).context
      } catch (error) {
        if (isReadDisabled(error)) {
          limitations.add(`HISTORICAL_READ_DISABLED:${error.state}`)
          return 'unreadable'
        }
        throw error
      }
      if (!response) return page === 0 ? 'unreadable' : 'read'
      // Only the v2 response carries `events`; a v1 reader has no occurrence half to give.
      if (response.schema !== 'sara.atomic-context-result.v2') return 'read'
      for (const event of response.events) {
        units.push({
          assertion: event.assertion,
          head: null,
          contested: false,
          contradiction_group_id: null,
          linked_object_ref_ids: response.relations?.entries.filter(link => link.relation_class === 'object_link' &&
            link.unit_id === event.assertion.unit_id && /^(about|author):/.test(link.reason_code))
            .flatMap(link => link.related_object_ref_id ? [link.related_object_ref_id] : []) ?? [],
        })
      }
      for (const limitation of [...response.limitations, ...response.coverage.limitations]) {
        limitations.add(limitation)
      }
      addOmission('historical_event_omitted', response.omissions.historical_event_count)
      if (!response.events_continuation_ref) return 'read'
      eventsAfter = response.events_continuation_ref
    }
    return 'continuation_left'
  }

  /**
   * One ref, both halves, in parallel: they are independent reads over independent cursors, so the
   * occurrence half costs database work rather than wall-clock time on top of the head half.
   */
  const readRef = async (
    objectRefId: string,
    maxCurrentPages: number,
    maxHistoricalPages: number
  ): Promise<{
    readonly current: 'read' | 'unreadable' | 'continuation_left'
    readonly historical: 'read' | 'unreadable' | 'continuation_left'
  }> => {
    const [current, historical] = await Promise.all([
      readCurrentRef(objectRefId, maxCurrentPages),
      readHistoricalRef(objectRefId, maxHistoricalPages),
    ])
    return { current, historical }
  }

  const recordRefOutcome = (
    ref: string,
    result: { readonly current: string; readonly historical: string }
  ): void => {
    if (result.current === 'continuation_left') addThreadOmission('head_budget_exceeded', [ref])
    if (result.historical === 'continuation_left') addThreadOmission('event_budget_exceeded', [ref])
    // Only worth saying when the head half DID answer: a ref nothing could be read from is already
    // reported as unreadable, and repeating it as a historical gap would double-count one failure.
    if (result.historical === 'unreadable' && result.current !== 'unreadable') {
      addThreadOmission('historical_units_unreadable', [ref])
    }
  }

  // The occurrence read gets the same page budget as the head read: the two answer the same
  // question over the same corpus, one for current state and one for occurrences, and a subject
  // whose history is deeper is disclosed exactly like an over-deep head set.
  const subjectPages = OBJECT_WIKI_MAX_HEADS / OBJECT_WIKI_READ_PAGE_LIMIT
  const subjectResult = await readRef(subject.object_ref_id, subjectPages, subjectPages)
  if (subjectResult.current === 'unreadable')
    throw new ObjectWikiSubjectNotFoundError('SUBJECT_NOT_READABLE')
  recordRefOutcome(subject.object_ref_id, subjectResult)

  // Participating threads (owner decision): the same AU4 read
  // per thread, one page each, so every policy and rollout fence the subject read passes applies to
  // thread units too. A thread the read cannot serve is an omission, never an error: the subject's
  // own page must not fail because one thread became unreadable.
  // The budget cut and the threads that never became candidates, disclosed in
  // the same channel and with the same id lists as every other omission — the alternative is what
  // that fix exists to undo: an exclusion that happens upstream of the accounting is invisible to
  // it, and the page then reports completeness over material nothing looked at.
  for (const omission of plan.omissions) addThreadOmission(omission.reason, omission.thread_ref_ids)
  let unreadableThreads = 0
  for (let start = 0; start < plan.included.length; start += PARTICIPANT_THREAD_READ_CONCURRENCY) {
    const batch = plan.included.slice(start, start + PARTICIPANT_THREAD_READ_CONCURRENCY)
    const results = await Promise.all(batch.map((ref) => readRef(ref, 1, 1)))
    results.forEach((result, index) => {
      const ref = batch[index]!
      if (result.current === 'unreadable') {
        unreadableThreads += 1
        addThreadOmission('participant_thread_unreadable', [ref])
      }
      recordRefOutcome(ref, result)
    })
  }

  return {
    units,
    omitted: [...omissions.entries()].map(([reason, count]) =>
      wikiOmission(reason, { thread_ids: omittedThreadIds.get(reason) }, count)
    ),
    limitations: [...limitations],
    participation: participationCensus(plan, unreadableThreads),
  }
}

export async function buildObjectWikiInput(
  citationResolver: ObjectWikiSourceCitationResolver,
  input: ObjectWikiReadInput,
  subject: ObjectWikiSubject,
  vocabulary: ObjectWikiFamilyVocabulary,
  context: ObjectWikiReadContext,
  subjectAddresses: readonly string[] = []
): Promise<ObjectWikiInput> {
  const byUnit = new Map<string, ObjectWikiReadContext['units'][number]>()
  for (const entry of context.units) {
    const existing = byUnit.get(entry.assertion.unit_id)
    if (!existing || (entry.contested && !existing.contested)) {
      byUnit.set(entry.assertion.unit_id, entry)
    }
  }
  // Ephemeral thread state is dropped before anything is ordered or budgeted, so the page never
  // spends its unit budget on units it may not render. Both render paths — the LLM generator and the
  // deterministic fallback — read this one assembled input, so filtering here is the whole rule.
  const renderable: ObjectWikiReadContext['units'][number][] = []
  const excludedByLabel: string[] = []
  for (const entry of byUnit.values()) {
    if (isObjectWikiExcludedLabel(entry.assertion.label_key, subject.object_type)) {
      excludedByLabel.push(entry.assertion.unit_id)
      continue
    }
    renderable.push(entry)
  }
  // Which units the page admits, and in what order, lives in `ObjectWikiAdmission`: the two AU4
  // reads rank on different clocks, so the budget is split between them rather than one pool being
  // ordered against the other (the measurement is in that module).
  const subjectIdentity = {
    object_ref_id: subject.object_ref_id,
    addresses: new Set(subjectAddresses),
  }
  const admission = admitObjectWikiUnits(
    renderable,
    undefined,
    (entry) =>
      sectionForUnit(entry.assertion.unit_type, entry.assertion.label_key) === 'identity' &&
      !isWikiThirdPartyUnit(
        {
          label_key: entry.assertion.label_key,
          about_subject: readWikiAboutSubject(entry.assertion.qualifiers, entry.linked_object_ref_ids),
        },
        subjectIdentity
      )
  )
  const selected = admission.selected
  const omitted: WikiOmission[] = [...context.omitted]
  // Both exclusions name their units. The ephemeral-state exclusion itself
  // stays: it is a deliberate product rule (`OBJECT_WIKI_EXCLUDED_LABELS`, coordinator review of
  // the canonical wiki definition §27, ledger note, landed) —
  // `chat.current_goal` and `chat.pending_action` describe the state of a conversation, not the
  // object. The units stay stored and readable through the raw Atomic Context panel, and now the
  // page says exactly which ones they are instead of only how many. Contact pages also keep
  // chat.open_question in that disclosed conversation history, never as a claim about the person.
  if (excludedByLabel.length > 0) {
    omitted.push(wikiOmission('ephemeral_work_state_excluded', { unit_ids: excludedByLabel }))
  }
  // Each pool discloses its own tail under its own reason, so a reader can tell WHICH half of the
  // page the budget cut and fetch exactly that. `unit_budget_exceeded` keeps its meaning for the
  // head half, so every pre-0858 reader of that reason keeps working.
  if (admission.currentTail.length > 0) {
    omitted.push(
      wikiOmission('unit_budget_exceeded', {
        unit_ids: admission.currentTail.map((entry) => entry.assertion.unit_id),
      })
    )
  }
  if (admission.historicalTail.length > 0) {
    omitted.push(
      wikiOmission('historical_unit_budget_exceeded', {
        unit_ids: admission.historicalTail.map((entry) => entry.assertion.unit_id),
      })
    )
  }

  const sources = new Map<string, ObjectWikiInputSource>()
  const sourcesByUnit = new Map<string, ObjectWikiInputSource[]>()
  for (const entry of selected) {
    const unitSources = entry.assertion.lineage.sources.map(
      (source): ObjectWikiInputSource => ({
        source_ref: `${source.object_type}:${source.object_id}`,
        object_type: source.object_type,
        object_id: source.object_id,
        object_ref_id: source.object_ref_id,
        observed_at: source.observed_at,
        role: source.role,
      })
    )
    for (const source of unitSources) sources.set(source.source_ref, source)
    sourcesByUnit.set(entry.assertion.unit_id, unitSources)
  }
  const citations = await citationResolver.resolve({
    tenantId: input.tenantId,
    language: input.language,
    sources: [...sources.values()],
  })

  const units = selected.map((entry, index): ObjectWikiInputUnit => {
    const assertion = entry.assertion
    const unitSources = sourcesByUnit.get(assertion.unit_id) ?? []
    const resolvedCitations = unitSources
      .map((source) => citations.get(source.source_ref))
      .filter((citation): citation is ObjectWikiResolvedSourceCitation => citation !== undefined)
    const sourceAuthorAddresses = [...new Set(resolvedCitations
      .filter((citation) => citation.object_type === 'email_message')
      .map((citation) => normalizeWikiAddress(citation.source_author_address))
      .filter((address): address is string => address !== null))]
    const unitCitations: WikiSourceCitation[] = resolvedCitations.map((citation) => {
      const { source_author_address: _sourceAuthorAddress, ...publicCitation } = citation
      return publicCitation
    })
    const valueText = typedValueToText(assertion.value, input.language)
    // The about-subject marker is rendered structurally (its own section, and the name in front of
    // the statement), so it is stripped from the `key: value` qualifier text a deterministic
    // statement appends. A marked unit therefore produces the same qualifier text as the unmarked
    // one it replaces after the re-harvest.
    const qualifiersText = qualifiersToText(withoutWikiAboutSubject(assertion.qualifiers, entry.linked_object_ref_ids))
    const aboutSubject = readWikiAboutSubject(assertion.qualifiers, entry.linked_object_ref_ids)
    return {
      unit_id: assertion.unit_id,
      alias: `u${index + 1}`,
      unit_type: assertion.unit_type,
      label_key: assertion.label_key,
      value_text: valueText,
      qualifiers_text: qualifiersText,
      about_subject: aboutSubject,
      ...(sourceAuthorAddresses.length > 0 ? { source_author_addresses: sourceAuthorAddresses } : {}),
      observed_at: assertion.observed_at,
      valid_from: assertion.valid_from ?? null,
      valid_until: assertion.valid_until ?? null,
      support_state: normalizeSupportState(assertion.assessment.support_state),
      confirmation_state: normalizeConfirmationState(assertion.assessment.confirmation_state),
      assessment_id: assertion.assessment.assessment_id,
      assessment_limitations: assertion.assessment.limitations,
      contested: entry.contested,
      contradiction_group_id: entry.contradiction_group_id,
      ...(assertion.lineage.origin_kind === 'virtual' ? { virtual: true as const } : {}),
      head: entry.head
        ? {
            head_key_hash: entry.head.head_key_hash,
            head_version: entry.head.head_version,
            updated_at: entry.head.updated_at,
          }
        : null,
      semantic_fingerprint: assertion.lineage.semantic_fingerprint,
      source_set_hash: assertion.lineage.source_set_hash,
      evidence_set_hash: assertion.lineage.evidence_set_hash,
      sources: unitSources,
      citations: unitCitations,
      grounding_text: [
        valueText,
        qualifiersText,
        assertion.label_key,
        subject.display_name,
        // The about-subject name the producer recorded: the prompt shows it to the writer, so it
        // has to be groundable, or every statement that names the third party would be dropped as
        // an ungrounded token.
        aboutSubject?.subject_name ?? '',
        ...unitCitations.map((citation) => citation.label),
        // Source-time dates in both wire and display form, so a statement may cite the unit's
        // source date — "am Donnerstag (Quelle: 01.09.2026)" — without tripping V3 grounding.
        // Only dates the cited units actually carry become groundable; arbitrary numbers stay
        // blocked.
        ...groundingDateForms(assertion.observed_at),
        ...groundingDateForms(assertion.valid_from),
        ...groundingDateForms(assertion.valid_until),
      ]
        .filter(Boolean)
        .join('\n'),
    }
  })

  return {
    schema: 'sara.object-wiki-input.v1',
    subject,
    language: input.language,
    family_schema: vocabulary.content_schema,
    units,
    unit_groups: admission.selectedGroups.map((group) =>
      group.map((entry) => entry.assertion.unit_id)
    ),
    omitted,
    context_limitations: context.limitations,
    participation: context.participation,
    ...(context.virtual_sources ? { virtual_sources: context.virtual_sources } : {}),
    unit_set_hash: computeObjectWikiUnitSetHash({
      unit_ids: units.map((unit) => unit.unit_id),
      contradiction_groups: units
        .map((unit) => unit.contradiction_group_id)
        .filter((group): group is string => group !== null),
    }),
    assessment_ids: units.map((unit) => unit.assessment_id).sort(),
    // Only head-backed units contribute a head pair. A historical unit has no head version that
    // could move, so it enters the staleness fingerprint through `unit_set_hash` (its id) and
    // `assessment_ids` (a Confirm on it), which is exactly what can change about it.
    heads: units.flatMap((unit) =>
      unit.head ? [[unit.head.head_key_hash, unit.head.head_version] as const] : []
    ),
    contradiction_groups: [
      ...new Set(
        units
          .map((unit) => unit.contradiction_group_id)
          .filter((group): group is string => group !== null)
      ),
    ],
  }
}

/**
 * Wire (`YYYY-MM-DD`) and display (`DD.MM.YYYY`) forms of a unit timestamp's Vienna calendar
 * date, added to the V3 grounding corpus so the prompt's source-date rule ("am Donnerstag
 * (Quelle: 01.09.2026)") is groundable. Invalid or absent timestamps contribute nothing.
 */
export function groundingDateForms(iso: string | null | undefined): string[] {
  if (!iso) return []
  const time = Date.parse(iso)
  if (!Number.isFinite(time)) return []
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Vienna',
    day: '2-digit',
    month: '2-digit',
    year: 'numeric',
  }).formatToParts(new Date(time))
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((entry) => entry.type === type)?.value ?? ''
  const day = part('day')
  const month = part('month')
  const year = part('year')
  if (!day || !month || !year) return []
  return [`${year}-${month}-${day}`, `${day}.${month}.${year}`]
}

function isReadDisabled(error: unknown): error is Error & ContextReadDisabledLike {
  return (
    error instanceof Error &&
    (error as { code?: unknown }).code === 'ATOMIC_CONTEXT_DISABLED' &&
    typeof (error as { state?: unknown }).state === 'string' &&
    typeof (error as { stage?: unknown }).stage === 'string' &&
    typeof (error as { reason?: unknown }).reason === 'string'
  )
}
