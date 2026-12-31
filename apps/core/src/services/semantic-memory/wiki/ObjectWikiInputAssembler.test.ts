import { describe, expect, it } from 'vitest'

import type { AtomicContextResponseV2 } from '../../atomic-units/AtomicContextService'
import { admitObjectWikiUnits, splitObjectWikiUnitBudget } from './ObjectWikiAdmission'
import {
  ObjectWikiSubjectNotFoundError,
  buildObjectWikiInput,
  groundingDateForms,
  readObjectWikiContext,
  type ObjectWikiContextReadPort,
  type ObjectWikiReadContext,
  type ObjectWikiReadInput,
} from './ObjectWikiInputAssembler'
import type { ObjectWikiParticipantThreads } from './ObjectWikiParticipation'
import {
  OBJECT_WIKI_MAX_DISCLOSED_IDS,
  OBJECT_WIKI_MAX_PARTICIPANT_THREADS,
  OBJECT_WIKI_MAX_UNITS,
  OBJECT_WIKI_READ_PAGE_LIMIT,
  sectionForUnit,
  type ObjectWikiSubject,
} from './ObjectWikiProjectionContracts'
import { contactWikiProjection } from './ContactWikiProjection'
import { wikiUnitAttribution } from './ObjectWikiAboutSubject'
import { buildObjectWikiPrompt } from './ObjectWikiProjectionGenerator'
import type { ObjectWikiSourceCitationResolver } from './ObjectWikiSourceCitationResolver'

const TENANT = '10000000-0000-4000-8000-000000000001'
const USER = '10000000-0000-4000-8000-000000000002'
const SUBJECT_REF = '50000000-0000-4000-8000-000000000001'
const THREAD_REF_A = '60000000-0000-4000-8000-00000000000a'
const THREAD_REF_B = '60000000-0000-4000-8000-00000000000b'
const THREAD_REF_C = '60000000-0000-4000-8000-00000000000c'
const THREAD_REF_D = '60000000-0000-4000-8000-00000000000d'

const input: ObjectWikiReadInput = {
  tenantId: TENANT,
  userId: USER,
  objectType: 'contact',
  objectId: '40000000-0000-4000-8000-000000000001',
  language: 'en',
}

const subject: ObjectWikiSubject = {
  object_type: 'contact',
  object_id: '40000000-0000-4000-8000-000000000001',
  object_ref_id: SUBJECT_REF,
  display_name: 'Nora Sonntag',
}

function response(
  unitIds: readonly string[],
  options: {
    readonly continuationRef?: string | null
    /** Head-less historical units, as the `timeline` profile returns them. */
    readonly eventIds?: readonly string[]
    readonly eventsContinuationRef?: string | null
    readonly eventLabelKey?: string
    readonly eventUnitType?: string
    readonly eventObservedAt?: (unitId: string, index: number) => string
    readonly omittedEventCount?: number
  } = {}
): AtomicContextResponseV2 {
  const continuationRef = options.continuationRef ?? null
  return {
    schema: 'sara.atomic-context-result.v2',
    status: 'success',
    subject_refs: [
      { object_ref_id: SUBJECT_REF, object_type: 'contact', object_id: input.objectId },
    ],
    current: {
      units: unitIds.map((unitId) => ({
        head: {
          head_key_hash: `${unitId.slice(-2)}`.repeat(32),
          head_version: 1,
          label_key: 'email.commitment',
          label_major_version: 1,
          cardinality_key: `email.commitment:${unitId}`,
          exposure_state: 'active',
          updated_at: '2026-08-20T09:00:00.000Z',
        },
        assertion: {
          unit_id: unitId,
          unit_type: 'commitment',
          label_key: 'email.commitment',
          label_schema_version: 1,
          value_type: 'string',
          value: { type: 'string', value: 'Nora sends the quote' },
          qualifier_schema_version: 1,
          qualifiers: { schema_id: 'empty.v1', schema_version: 1 },
          observed_at: '2026-07-29T14:00:00.000Z',
          assessment: {
            assessment_id: `30000000-0000-4000-8000-0000000000${unitId.slice(-2)}`,
            support_state: 'supported',
            confirmation_state: 'system_confirmed',
            authority_class: 'user_statement',
            confidence_kind: 'deterministic',
            limitations: [],
            assessed_at: '2026-07-29T14:00:00.000Z',
          },
          lineage: {
            semantic_fingerprint: 'a1'.repeat(32),
            canonical_meaning_hash: 'a2'.repeat(32),
            source_set_hash: 'a3'.repeat(32),
            evidence_set_hash: 'a4'.repeat(32),
            origin_kind: 'email_semantic',
            origin_ref: 'email',
            creation_operation_id: '80000000-0000-4000-8000-000000000001',
            sources: [
              {
                object_ref_id: '90000000-0000-4000-8000-000000000001',
                object_type: 'email_message',
                object_id: '20000000-0000-4000-8000-000000000001',
                role: 'terminal',
                source_version: '1',
                source_hash: 'b1'.repeat(32),
                address_hash: 'b2'.repeat(32),
                observed_at: '2026-07-29T14:00:00.000Z',
              },
            ],
            evidence_refs: [],
          },
        },
      })),
      contradictions: [],
    },
    events: (options.eventIds ?? []).map((unitId, index) => ({
      event_id: unitId,
      event_type: 'historical_assertion' as const,
      observed_at: options.eventObservedAt?.(unitId, index) ?? '2026-05-01T09:00:00.000Z',
      assertion: {
        ...historicalAssertion(unitId),
        unit_type: options.eventUnitType ?? 'decision',
        label_key: options.eventLabelKey ?? 'email.confirmed_decision',
        observed_at: options.eventObservedAt?.(unitId, index) ?? '2026-05-01T09:00:00.000Z',
      },
    })),
    coverage: {
      status: 'complete',
      scanned_head_count: unitIds.length,
      returned_head_count: unitIds.length,
      current_unit_count: unitIds.length,
      contradiction_count: 0,
      evidence_ref_count: 0,
      omitted_head_count: 0,
      omitted_assertion_count: 0,
      continuation_available: continuationRef !== null,
      scan_bound_reached: false,
      prepared_requirements: [],
      missing_sources: [],
      limitations: [],
      historical_event_count: (options.eventIds ?? []).length,
      scanned_event_count: (options.eventIds ?? []).length,
      omitted_event_count: options.omittedEventCount ?? 0,
    },
    freshness: {
      state: 'current',
      basis: 'source_version_and_prepared_generation',
      latest_head_updated_at: '2026-08-20T09:00:00.000Z',
      oldest_source_observed_at: '2026-07-29T14:00:00.000Z',
    },
    missing_source_state: 'none',
    omissions: {
      total_count: 0,
      policy_filtered_count: 0,
      missing_source_count: 0,
      lineage_bound_exceeded_count: 0,
      incomplete_head_count: 0,
      invalid_contradiction_count: 0,
      contract_rejected_count: 0,
      contract_rejected_head_count: 0,
      contract_rejected_assertion_count: 0,
      contested_assertion_count: 0,
      historical_event_count: options.omittedEventCount ?? 0,
    },
    omitted_count: 0,
    continuation_ref: continuationRef,
    unit_set_hash: 'c1'.repeat(32),
    prepared_generation: {
      state: 'current',
      generation_ref: 'c2'.repeat(32),
      latest_generation_number: 1,
      requirements: [],
      omitted_count: 0,
    },
    events_continuation_ref: options.eventsContinuationRef ?? null,
    limitations: [],
  }
}

/** The assertion shape of one head-less historical unit, reusing the head fixture's lineage. */
function historicalAssertion(
  unitId: string
): AtomicContextResponseV2['events'][number]['assertion'] {
  const [entry] = response([unitId]).current.units
  return entry!.assertion
}

interface ReadCall {
  readonly object_ref_id: string
  readonly profile: 'current' | 'timeline'
  readonly limit: number
  readonly after: string | undefined
  readonly events_after: string | undefined
}

/**
 * One fake AU4 read: a map from `object_ref_id` (plus `#<cursor>`) to a response or nothing.
 *
 * Both profiles are served from the same map, because a real AU4 response carries both halves —
 * `current` for the head read and `events` for the occurrence read — and each profile consumes only
 * its own. `calls` records the profile so a test can assert on one read
 * without counting the other.
 */
function port(responses: Readonly<Record<string, AtomicContextResponseV2 | undefined>>): {
  readonly contextRead: ObjectWikiContextReadPort
  readonly calls: ReadCall[]
} {
  const calls: ReadCall[] = []
  return {
    calls,
    contextRead: {
      async execute(request) {
        calls.push({
          object_ref_id: request.object_ref_id,
          profile: request.profile,
          limit: request.limit,
          after: request.after,
          events_after: request.events_after,
        })
        const cursor = request.profile === 'timeline' ? request.events_after : request.after
        const key = cursor ? `${request.object_ref_id}#${cursor}` : request.object_ref_id
        return { context: responses[key] }
      },
    },
  }
}

/** The head-read calls only, for the assertions that predate the occurrence read. */
const currentCalls = (calls: readonly ReadCall[]): readonly ReadCall[] =>
  calls.filter((call) => call.profile === 'current')

/**
 * The resolver result for a set of readable thread refs, with nothing excluded — what every case
 * below that predates the participation census used to pass as a bare array.
 */
function threads(...refs: string[]): ObjectWikiParticipantThreads {
  return { refs, excluded: [] }
}

describe('readObjectWikiContext participation', () => {
  it('1.74 link carries exact object attribution through the existing context read and deduplicates the unit', async () => {
    const unitId = '10000000-0000-4000-8000-0000000000a1'
    const contextResponse = response([unitId])
    contextResponse.relations = {
      schema:'sara.semantic-unit-relation-view-result.v1', coverage:{state:'complete',scanned_count:1,returned_count:1,omitted_count:0},limitations:[],
      entries:[{relation_class:'object_link',owner:'object_link',unit_id:unitId,related_unit_id:null,
        related_object_ref_id:SUBJECT_REF,reason_code:'about:relink',observed_at:'2026-11-02T10:01:00Z'}],
    }
    const {contextRead} = port({[SUBJECT_REF]:contextResponse,[THREAD_REF_A]:contextResponse})
    const context = await readObjectWikiContext(contextRead,input,subject,threads(THREAD_REF_A))
    expect(context.units.filter(entry=>entry.assertion.unit_id===unitId)
      .every(entry=>entry.linked_object_ref_ids?.includes(SUBJECT_REF))).toBe(true)
    const assembled = await buildObjectWikiInput({resolve:async()=>new Map()},input,subject,contactWikiProjection,context)
    expect(assembled.units.filter(unit=>unit.unit_id===unitId)).toHaveLength(1)
    expect(assembled.units[0]?.about_subject?.object_ref_ids).toEqual([SUBJECT_REF])
  })
  it('merges the units of participating threads into the subject read', async () => {
    const { contextRead, calls } = port({
      [SUBJECT_REF]: response([]),
      [THREAD_REF_A]: response(['10000000-0000-4000-8000-0000000000a1']),
      [THREAD_REF_B]: response(['10000000-0000-4000-8000-0000000000b1']),
    })
    const context = await readObjectWikiContext(
      contextRead,
      input,
      subject,
      threads(THREAD_REF_A, THREAD_REF_B)
    )
    expect(context.units.map((unit) => unit.assertion.unit_id).sort()).toEqual([
      '10000000-0000-4000-8000-0000000000a1',
      '10000000-0000-4000-8000-0000000000b1',
    ])
    expect(currentCalls(calls).map((call) => call.object_ref_id)).toEqual([
      SUBJECT_REF,
      THREAD_REF_A,
      THREAD_REF_B,
    ])
    expect(calls.every((call) => call.limit === OBJECT_WIKI_READ_PAGE_LIMIT)).toBe(true)
    expect(context.omitted).toEqual([])
  })

  it('reads a duplicated ref once and never re-reads the subject as a thread', async () => {
    const { contextRead, calls } = port({
      [SUBJECT_REF]: response(['10000000-0000-4000-8000-0000000000a1']),
      [THREAD_REF_A]: response(['10000000-0000-4000-8000-0000000000b1']),
    })
    await readObjectWikiContext(
      contextRead,
      input,
      subject,
      threads(THREAD_REF_A, THREAD_REF_A, SUBJECT_REF)
    )
    expect(currentCalls(calls).map((call) => call.object_ref_id)).toEqual([
      SUBJECT_REF,
      THREAD_REF_A,
    ])
  })

  it('caps participating threads at the budget and NAMES the threads it did not read', async () => {
    const refs = Array.from(
      { length: OBJECT_WIKI_MAX_PARTICIPANT_THREADS + 2 },
      (_, index) => `60000000-0000-4000-8000-0000000${String(10000 + index)}`
    )
    const responses: Record<string, AtomicContextResponseV2> = { [SUBJECT_REF]: response([]) }
    for (const ref of refs) responses[ref] = response([])
    const { contextRead, calls } = port(responses)
    const context = await readObjectWikiContext(contextRead, input, subject, threads(...refs))
    expect(currentCalls(calls)).toHaveLength(1 + OBJECT_WIKI_MAX_PARTICIPANT_THREADS)
    // A count alone left the reader with no way to reach the missing threads,
    // and the page said "1" however many there really were.
    expect(context.omitted).toContainEqual({
      reason: 'participant_thread_budget_exceeded',
      count: 2,
      thread_ids: refs.slice(OBJECT_WIKI_MAX_PARTICIPANT_THREADS),
    })
  })

  it('marks the disclosed thread list as a sample once it passes the id bound', async () => {
    const overflow = OBJECT_WIKI_MAX_DISCLOSED_IDS + 3
    const refs = Array.from(
      { length: OBJECT_WIKI_MAX_PARTICIPANT_THREADS + overflow },
      (_, index) => `60000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`
    )
    const responses: Record<string, AtomicContextResponseV2> = { [SUBJECT_REF]: response([]) }
    for (const ref of refs) responses[ref] = response([])
    const { contextRead } = port(responses)
    const context = await readObjectWikiContext(contextRead, input, subject, threads(...refs))
    const entry = context.omitted.find(
      (omission) => omission.reason === 'participant_thread_budget_exceeded'
    )!
    expect(entry.count).toBe(overflow)
    expect(entry.thread_ids).toHaveLength(OBJECT_WIKI_MAX_DISCLOSED_IDS)
    expect(entry.thread_ids_truncated).toBe(true)
  })

  /**
   * The defect. A thread carrying no atomic unit was filtered out of the
   * candidate set by the resolver's `EXISTS` preselect, one query BEFORE this accounting ran, so
   * it could not be counted as omitted and the page reported itself complete over it. Measured
   * 2026-09-08 in the owner tenant: one contact's page carried 7 units read from 1 of her 194
   * threads and said `coverage.complete: true`.
   *
   * The shape of the fix is that the exclusion arrives HERE, as data, instead of never arriving.
   */
  it('counts threads that never became candidates, by reason and by id', async () => {
    const { contextRead, calls } = port({
      [SUBJECT_REF]: response([]),
      [THREAD_REF_A]: response(['10000000-0000-4000-8000-0000000000a1']),
    })
    const context = await readObjectWikiContext(contextRead, input, subject, {
      refs: [THREAD_REF_A],
      excluded: [
        { reason: 'participant_thread_without_units', ids: [THREAD_REF_B, THREAD_REF_C] },
        { reason: 'participant_thread_unresolved', ids: [THREAD_REF_D] },
      ],
    })

    // Not read: an excluded thread costs no query. It is disclosed, not fetched.
    expect(currentCalls(calls).map((call) => call.object_ref_id)).toEqual([
      SUBJECT_REF,
      THREAD_REF_A,
    ])
    expect(context.omitted).toContainEqual({
      reason: 'participant_thread_without_units',
      count: 2,
      thread_ids: [THREAD_REF_B, THREAD_REF_C],
    })
    expect(context.omitted).toContainEqual({
      reason: 'participant_thread_unresolved',
      count: 1,
      thread_ids: [THREAD_REF_D],
    })
    // And the census: four threads considered, one covered, three left out.
    expect(context.participation).toEqual({ considered: 4, covered: 1, omitted: 3 })
  })

  it('reports every thread covered when nothing was excluded — the control case', async () => {
    const { contextRead } = port({
      [SUBJECT_REF]: response([]),
      [THREAD_REF_A]: response(['10000000-0000-4000-8000-0000000000a1']),
      [THREAD_REF_B]: response(['10000000-0000-4000-8000-0000000000b1']),
    })
    const context = await readObjectWikiContext(
      contextRead,
      input,
      subject,
      threads(THREAD_REF_A, THREAD_REF_B)
    )
    expect(context.participation).toEqual({ considered: 2, covered: 2, omitted: 0 })
    expect(context.omitted).toEqual([])
  })

  it('reports no census at all for a subject with no threads, rather than 0 of 0', async () => {
    const { contextRead } = port({ [SUBJECT_REF]: response([]) })
    const context = await readObjectWikiContext(contextRead, input, subject, threads())
    expect(context.participation).toBeNull()
  })

  it('does not count a thread it could not read as covered', async () => {
    const { contextRead } = port({ [SUBJECT_REF]: response([]) })
    const context = await readObjectWikiContext(contextRead, input, subject, threads(THREAD_REF_A))
    expect(context.participation).toEqual({ considered: 1, covered: 0, omitted: 1 })
  })

  it('reads one page per thread and counts a remaining continuation into the head budget', async () => {
    const { contextRead, calls } = port({
      [SUBJECT_REF]: response([]),
      [THREAD_REF_A]: response(['10000000-0000-4000-8000-0000000000a1'], {
        continuationRef: 'cursor-1',
      }),
    })
    const context = await readObjectWikiContext(contextRead, input, subject, threads(THREAD_REF_A))
    expect(currentCalls(calls).filter((call) => call.object_ref_id === THREAD_REF_A)).toHaveLength(
      1
    )
    expect(context.units).toHaveLength(1)
    expect(context.omitted).toContainEqual({
      reason: 'head_budget_exceeded',
      count: 1,
      thread_ids: [THREAD_REF_A],
    })
  })

  it('treats an unreadable thread as an omission while an unreadable subject still throws', async () => {
    const readable = port({
      [SUBJECT_REF]: response(['10000000-0000-4000-8000-0000000000a1']),
    })
    const context = await readObjectWikiContext(
      readable.contextRead,
      input,
      subject,
      threads(THREAD_REF_A)
    )
    expect(context.units).toHaveLength(1)
    expect(context.omitted).toContainEqual({
      reason: 'participant_thread_unreadable',
      count: 1,
      thread_ids: [THREAD_REF_A],
    })

    const unreadable = port({ [THREAD_REF_A]: response([]) })
    await expect(
      readObjectWikiContext(unreadable.contextRead, input, subject, threads(THREAD_REF_A))
    ).rejects.toBeInstanceOf(ObjectWikiSubjectNotFoundError)
  })
})

describe('groundingDateForms', () => {
  it('emits the Vienna calendar date in wire and display form, or nothing', () => {
    // 22:30 UTC on 31 Aug is already 1 Sep in Vienna: the source DATE follows the page timezone.
    expect(groundingDateForms('2026-08-31T22:30:00.000Z')).toEqual(['2026-09-01', '01.09.2026'])
    expect(groundingDateForms('2026-09-01T08:00:00.000Z')).toEqual(['2026-09-01', '01.09.2026'])
    expect(groundingDateForms(null)).toEqual([])
    expect(groundingDateForms(undefined)).toEqual([])
    expect(groundingDateForms('not-a-date')).toEqual([])
  })
})

describe('buildObjectWikiInput about-subject', () => {
  const citationResolver = {
    resolve: async () => new Map(),
  } as unknown as ObjectWikiSourceCitationResolver

  function contactUnit(qualifiers: unknown): ObjectWikiReadContext['units'][number] {
    const [entry] = response(['70000000-0000-4000-8000-000000000001']).current.units
    return {
      assertion: {
        ...entry!.assertion,
        unit_type: 'fact',
        label_key: 'person.attribute',
        value: { type: 'string', value: 'Konstantin Kolbrey is KAM at APA' },
        qualifiers,
      },
      head: entry!.head,
      contested: false,
      contradiction_group_id: null,
    } as ObjectWikiReadContext['units'][number]
  }

  async function assemble(qualifiers: unknown) {
    const assembled = await buildObjectWikiInput(
      citationResolver,
      input,
      subject,
      contactWikiProjection,
      { units: [contactUnit(qualifiers)], omitted: [], limitations: [], participation: null }
    )
    return assembled.units[0]!
  }

  it('carries the recorded about-subject onto the assembled unit', async () => {
    const unit = await assemble({
      schema_id: 'person_subject.v1',
      schema_version: 1,
      fields: { binding: 'named_unbound', subject_name: 'Konstantin Kolbrey' },
    })
    expect(unit.about_subject).toEqual({
      binding: 'named_unbound',
      subject_object_ref_id: null,
      subject_name: 'Konstantin Kolbrey',
    })
    // The name has to be groundable or every statement naming the third party would be dropped.
    expect(unit.grounding_text).toContain('Konstantin Kolbrey')
  })

  it('reads no about-subject from a unit written before the marker existed', async () => {
    const unit = await assemble({ schema_id: 'empty.v1', schema_version: 1, fields: {} })
    expect(unit.about_subject).toBeNull()
  })

  it('keeps exact mail-header authors internal without changing the recorded about-subject', async () => {
    const resolver: ObjectWikiSourceCitationResolver = {
      resolve: async ({ sources }) => new Map(sources.map(source => [source.source_ref, {
        source_ref: source.source_ref, object_type: source.object_type,
        label: 'Mail · Project update', observed_at: source.observed_at, href: null,
        source_author_address: ' PERSON@Example.Com ',
      }])),
    }
    const assembled = await buildObjectWikiInput(resolver, input, subject, contactWikiProjection,
      { units: [contactUnit({ schema_id: 'empty.v1', schema_version: 1, fields: {} })],
        omitted: [], limitations: [], participation: null })
    expect(assembled.units[0]?.source_author_addresses).toEqual(['person@example.com'])
    expect(assembled.units[0]?.about_subject).toBeNull()
    expect(assembled.units[0]?.citations[0]).not.toHaveProperty('source_author_address')
  })

  it('renders the same qualifier text with and without the marker', async () => {
    const legacy = await assemble({ schema_id: 'empty.v1', schema_version: 1, fields: {} })
    const marked = await assemble({
      schema_id: 'person_subject.v1',
      schema_version: 1,
      fields: { binding: 'author', subject_object_ref_id: SUBJECT_REF },
    })
    expect(marked.qualifiers_text).toBe(legacy.qualifiers_text)
  })
})

/**
 * Owner rule #1: an omission that only says how many is not something a reader
 * can act on. Both unit-level exclusions now name their units.
 */
describe('buildObjectWikiInput omission disclosure', () => {
  const citationResolver = {
    resolve: async () => new Map(),
  } as unknown as ObjectWikiSourceCitationResolver

  function unitEntry(
    unitId: string,
    labelKey: string,
    updatedAt: string
  ): ObjectWikiReadContext['units'][number] {
    const [entry] = response([unitId]).current.units
    return {
      assertion: { ...entry!.assertion, unit_type: 'fact', label_key: labelKey,
        value: { type: 'string', value: `Independent fact ${unitId}` } },
      head: { ...entry!.head, updated_at: updatedAt },
      contested: false,
      contradiction_group_id: null,
    } as ObjectWikiReadContext['units'][number]
  }

  const unitId = (index: number) => `70000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`

  it('names the units the ephemeral-work-state rule excludes', async () => {
    // The exclusion itself is a deliberate product rule (OBJECT_WIKI_EXCLUDED_LABELS, coordinator
    // review of the canonical wiki definition section 27, ledger note,
    // landed). What changes is that the page says WHICH units it dropped.
    const assembled = await buildObjectWikiInput(
      citationResolver,
      input,
      subject,
      contactWikiProjection,
      {
        units: [
          unitEntry(unitId(0), 'person.attribute', '2026-08-01T10:00:00.000Z'),
          unitEntry(unitId(1), 'chat.current_goal', '2026-08-02T10:00:00.000Z'),
          unitEntry(unitId(2), 'chat.pending_action', '2026-08-03T10:00:00.000Z'),
        ],
        omitted: [],
        limitations: [],
        participation: null,
      }
    )
    expect(assembled.units.map((unit) => unit.unit_id)).toEqual([unitId(0)])
    expect(assembled.omitted).toContainEqual({
      reason: 'ephemeral_work_state_excluded',
      count: 2,
      unit_ids: [unitId(1), unitId(2)],
    })
  })

  it('keeps owner chat questions out of contact assertions while preserving sourced questions and independent facts', async () => {
    const context: ObjectWikiReadContext = {
      units: [
        unitEntry(unitId(0), 'chat.open_question', '2026-08-01T10:00:00.000Z'),
        unitEntry(unitId(1), 'email.open_question', '2026-08-02T10:00:00.000Z'),
        unitEntry(unitId(2), 'chat.source_fact', '2026-08-03T10:00:00.000Z'),
        unitEntry(unitId(3), 'person.attribute', '2026-08-04T10:00:00.000Z'),
      ], omitted: [], limitations: [], participation: null,
    }
    const assembled = await buildObjectWikiInput(citationResolver, input, subject, contactWikiProjection, context)
    expect(assembled.units.map(unit => unit.unit_id).sort()).toEqual([unitId(1),unitId(2),unitId(3)])
    expect(assembled.omitted).toContainEqual({reason:'ephemeral_work_state_excluded',count:1,unit_ids:[unitId(0)]})
    // Assembly does not delete or rewrite the assertion/evidence history it reads.
    expect(context.units).toHaveLength(4)
    const initiative = await buildObjectWikiInput(citationResolver,
      {...input,objectType:'initiative'}, {...subject,object_type:'initiative'}, contactWikiProjection, context)
    expect(initiative.units.map(unit => unit.unit_id)).toContain(unitId(0))
  })

  it('names the units the unit budget leaves out, oldest head first', async () => {
    const units = Array.from({ length: OBJECT_WIKI_MAX_UNITS + 3 }, (_, index) =>
      unitEntry(
        unitId(index),
        'person.attribute',
        // Descending, so the assembler's newest-head-first order is exactly the index order and
        // the omitted tail is the last three ids.
        new Date(Date.UTC(2026, 0, 1) - index * 86_400_000).toISOString()
      )
    )
    const assembled = await buildObjectWikiInput(
      citationResolver,
      input,
      subject,
      contactWikiProjection,
      { units, omitted: [], limitations: [], participation: null }
    )
    expect(assembled.units).toHaveLength(OBJECT_WIKI_MAX_UNITS)
    expect(assembled.omitted).toContainEqual({
      reason: 'unit_budget_exceeded',
      count: 3,
      unit_ids: [
        unitId(OBJECT_WIKI_MAX_UNITS),
        unitId(OBJECT_WIKI_MAX_UNITS + 1),
        unitId(OBJECT_WIKI_MAX_UNITS + 2),
      ],
    })
  })
})

/**
 * A `historical_event` label may not have an `atomic_unit_head` at all
 * (AtomicUnitReconciler.ts:704,725), so the head-only `current` read could never see one and the
 * `decisions` / `commitments` sections were structurally empty on every page. The assembler now
 * issues the AU4 `timeline` read alongside it.
 */
describe('readObjectWikiContext historical units', () => {
  it('reads the occurrence half of every ref and admits its units with no head', async () => {
    const { contextRead, calls } = port({
      [SUBJECT_REF]: response(['10000000-0000-4000-8000-0000000000c1'], {
        eventIds: ['10000000-0000-4000-8000-0000000000d1'],
      }),
      [THREAD_REF_A]: response([], { eventIds: ['10000000-0000-4000-8000-0000000000d2'] }),
    })
    const context = await readObjectWikiContext(contextRead, input, subject, threads(THREAD_REF_A))

    expect(calls.filter((call) => call.profile === 'timeline').map((c) => c.object_ref_id)).toEqual(
      [SUBJECT_REF, THREAD_REF_A]
    )
    expect(context.units.map((unit) => unit.assertion.unit_id).sort()).toEqual([
      '10000000-0000-4000-8000-0000000000c1',
      '10000000-0000-4000-8000-0000000000d1',
      '10000000-0000-4000-8000-0000000000d2',
    ])
    // A head-less unit is not a defective read: `null` is what an append-only occurrence has.
    const historical = context.units.filter((unit) => unit.head === null)
    expect(historical.map((unit) => unit.assertion.unit_id).sort()).toEqual([
      '10000000-0000-4000-8000-0000000000d1',
      '10000000-0000-4000-8000-0000000000d2',
    ])
    expect(context.omitted).toEqual([])
  })

  it('pages the occurrence read on its OWN cursor and stops at the event budget', async () => {
    const { contextRead, calls } = port({
      [SUBJECT_REF]: response([], {
        eventIds: ['10000000-0000-4000-8000-0000000000d1'],
        eventsContinuationRef: 'events-1',
      }),
      [`${SUBJECT_REF}#events-1`]: response([], {
        eventIds: ['10000000-0000-4000-8000-0000000000d2'],
      }),
    })
    const context = await readObjectWikiContext(contextRead, input, subject, threads())
    const timeline = calls.filter((call) => call.profile === 'timeline')
    expect(timeline.map((call) => call.events_after)).toEqual([undefined, 'events-1'])
    // The head cursor is never mixed into the occurrence read.
    expect(timeline.every((call) => call.after === undefined)).toBe(true)
    expect(context.units).toHaveLength(2)
  })

  it('names the ref whose occurrence read still had a continuation left', async () => {
    const { contextRead } = port({
      [THREAD_REF_A]: response([], {
        eventIds: ['10000000-0000-4000-8000-0000000000d1'],
        eventsContinuationRef: 'events-1',
      }),
      [SUBJECT_REF]: response([]),
    })
    const context = await readObjectWikiContext(contextRead, input, subject, threads(THREAD_REF_A))
    expect(context.omitted).toContainEqual({
      reason: 'event_budget_exceeded',
      count: 1,
      thread_ids: [THREAD_REF_A],
    })
  })

  it('carries the reader own omitted-event count into the page disclosure', async () => {
    const { contextRead } = port({
      [SUBJECT_REF]: response([], {
        eventIds: ['10000000-0000-4000-8000-0000000000d1'],
        omittedEventCount: 4,
      }),
    })
    const context = await readObjectWikiContext(contextRead, input, subject, threads())
    expect(context.omitted).toContainEqual({ reason: 'historical_event_omitted', count: 4 })
  })

  it('discloses a denied timeline rollout cell instead of failing the whole page', async () => {
    // `current` and `timeline` are separate rollout cells, so a tenant can hold one and not the
    // other. Failing the page over the half it cannot read would withhold the half it can.
    const denied = Object.assign(new Error('disabled'), {
      code: 'ATOMIC_CONTEXT_DISABLED',
      state: 'decision_missing',
      stage: 'default',
      reason: 'no applied decision',
    })
    const context = await readObjectWikiContext(
      {
        async execute(request) {
          if (request.profile === 'timeline') throw denied
          return { context: response(['10000000-0000-4000-8000-0000000000c1']) }
        },
      },
      input,
      subject,
      threads()
    )
    expect(context.units).toHaveLength(1)
    expect(context.limitations).toContain('HISTORICAL_READ_DISABLED:decision_missing')
    expect(context.omitted).toContainEqual({
      reason: 'historical_units_unreadable',
      count: 1,
      thread_ids: [SUBJECT_REF],
    })
  })
})

/**
 * The two pools are ranked on different clocks, so the admission budget is
 * shared between them instead of ordering one against the other. Measured 2026-09-05 in the owner
 * tenant: every head in Nora Sonntag's corpus carries an `updated_at` inside a six-day harvest
 * window while `observed_at` spans two years, so a merged `updated_at` order cuts all 129
 * historical units, and a merged `observed_at` order cuts `person.attribute` from 76 to 20.
 */
describe('buildObjectWikiInput historical admission', () => {
  const citationResolver = {
    resolve: async () => new Map(),
  } as unknown as ObjectWikiSourceCitationResolver

  const unitId = (prefix: string, index: number) =>
    `7${prefix}000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`

  function headEntry(id: string, updatedAt: string): ObjectWikiReadContext['units'][number] {
    const [entry] = response([id]).current.units
    return {
      assertion: { ...entry!.assertion, unit_type: 'fact', label_key: 'person.attribute',
        value: { type: 'string', value: `Independent identity fact ${id}` } },
      head: { ...entry!.head, updated_at: updatedAt },
      contested: false,
      contradiction_group_id: null,
    } as ObjectWikiReadContext['units'][number]
  }

  function historicalEntry(
    id: string,
    observedAt: string,
    labelKey = 'email.confirmed_decision',
    unitType = 'decision'
  ): ObjectWikiReadContext['units'][number] {
    const [entry] = response([id]).current.units
    return {
      assertion: {
        ...entry!.assertion,
        unit_type: unitType,
        label_key: labelKey,
        value: { type: 'string', value: `Independent occurrence ${id}` },
        observed_at: observedAt,
      },
      head: null,
      contested: false,
      contradiction_group_id: null,
    } as ObjectWikiReadContext['units'][number]
  }

  it('splits the budget in proportion to what each pool actually holds', () => {
    // The corpus measured on the live page: 333 head units, 129 head-less ones, budget 250.
    expect(splitObjectWikiUnitBudget(333, 129, 250)).toEqual({ current: 180, historical: 70 })
    // Nothing to split while everything fits: both pools are admitted whole.
    expect(splitObjectWikiUnitBudget(100, 40, 250)).toEqual({ current: 100, historical: 40 })
    // A corpus with no history behaves exactly as it did before this change.
    expect(splitObjectWikiUnitBudget(400, 0, 250)).toEqual({ current: 250, historical: 0 })
    // And a corpus that is only history is not held back by an empty head pool.
    expect(splitObjectWikiUnitBudget(0, 400, 250)).toEqual({ current: 0, historical: 250 })
    // The split follows the corpus, not the pools' equality: 20 of 420 units is 12 of 250 slots.
    expect(splitObjectWikiUnitBudget(20, 400, 250)).toEqual({ current: 12, historical: 238 })
    // Every split spends the whole budget.
    for (const [current, historical] of [
      [333, 129],
      [20, 400],
      [1, 999],
      [999, 1],
    ] as const) {
      const split = splitObjectWikiUnitBudget(current, historical, 250)
      expect(split.current + split.historical).toBe(250)
    }
  })

  it('admits historical units the head order would have cut, and discloses each tail separately', async () => {
    // Every head is newer than every occurrence on the head clock, which is exactly the live shape.
    const heads = Array.from({ length: 260 }, (_, index) =>
      headEntry(unitId('1', index), '2026-09-01T10:00:00.000Z')
    )
    const historical = Array.from({ length: 100 }, (_, index) =>
      historicalEntry(
        unitId('2', index),
        new Date(Date.UTC(2026, 0, 1) - index * 86_400_000).toISOString()
      )
    )
    const assembled = await buildObjectWikiInput(
      citationResolver,
      input,
      subject,
      contactWikiProjection,
      { units: [...heads, ...historical], omitted: [], limitations: [], participation: null }
    )
    const split = splitObjectWikiUnitBudget(260, 100, OBJECT_WIKI_MAX_UNITS)
    expect(assembled.units).toHaveLength(OBJECT_WIKI_MAX_UNITS)
    expect(assembled.units.filter((unit) => unit.head === null)).toHaveLength(split.historical)
    expect(split.historical).toBeGreaterThan(0)
    expect(assembled.omitted.find((entry) => entry.reason === 'unit_budget_exceeded')?.count).toBe(
      260 - split.current
    )
    expect(
      assembled.omitted.find((entry) => entry.reason === 'historical_unit_budget_exceeded')?.count
    ).toBe(100 - split.historical)
  })

  it('keeps the historical tail the OLDEST occurrences, not an arbitrary slice', async () => {
    const historical = Array.from({ length: 4 }, (_, index) =>
      historicalEntry(unitId('2', index), `2026-0${index + 1}-01T09:00:00.000Z`)
    )
    const assembled = await buildObjectWikiInput(
      citationResolver,
      input,
      subject,
      contactWikiProjection,
      { units: historical, omitted: [], limitations: [], participation: null }
    )
    // Newest occurrence first, by `observed_at` — the date the page itself shows on the item.
    expect(assembled.units.map((unit) => unit.observed_at)).toEqual([
      '2026-04-01T09:00:00.000Z',
      '2026-03-01T09:00:00.000Z',
      '2026-02-01T09:00:00.000Z',
      '2026-01-01T09:00:00.000Z',
    ])
  })

  it('leaves a historical unit out of the head fingerprint but inside the unit set', async () => {
    const assembled = await buildObjectWikiInput(
      citationResolver,
      input,
      subject,
      contactWikiProjection,
      {
        units: [
          headEntry(unitId('1', 0), '2026-09-01T10:00:00.000Z'),
          historicalEntry(unitId('2', 0), '2026-04-01T09:00:00.000Z'),
        ],
        omitted: [],
        limitations: [],
        participation: null,
      }
    )
    expect(assembled.units).toHaveLength(2)
    // A unit with no head has no head version that could move; its id and assessment carry it.
    expect(assembled.heads).toHaveLength(1)
    expect(assembled.assessment_ids).toHaveLength(2)
    expect(assembled.units.find((unit) => unit.unit_id === unitId('2', 0))?.head).toBeNull()
  })

  it('routes each historical label to the section the page map declares', () => {
    // No section-map change was needed: all four labels already resolve, three by unit_type and
    // `person.biography_event` by its declared label home. The page could not see them, that is all.
    expect(sectionForUnit('decision', 'email.confirmed_decision')).toBe('decisions')
    expect(sectionForUnit('commitment', 'email.commitment')).toBe('commitments')
    expect(sectionForUnit('observation', 'person.biography_event')).toBe('identity')
    expect(sectionForUnit('correction', 'email.correction')).toBe('current')
  })
})

/**
 * Carried through the split of admission into `ObjectWikiAdmission`.
 * These cases assert the rule where it now lives — the CURRENT pool's own comparator and the one
 * page order over both pools — by driving it through `buildObjectWikiInput`, which is the only
 * caller. Deleting them would silently revert #803.
 */
describe('buildObjectWikiInput ordering', () => {
  const citationResolver = {
    resolve: async () => new Map(),
  } as unknown as ObjectWikiSourceCitationResolver

  /**
   * One renderable head-backed unit with independent occurrence and write timestamps.
   * `observed_at` is when the correspondence happened; `head.updated_at` is when the row was last
   * written, which a bulk re-extraction resets wholesale. The two are set apart here precisely so
   * a comparator keyed on the wrong one is visible.
   */
  function unitAt(
    suffix: string,
    observedAt: string,
    headUpdatedAt: string,
    contested = false
  ): ObjectWikiReadContext['units'][number] {
    const [entry] = response([`70000000-0000-4000-8000-0000000000${suffix}`]).current.units
    return {
      assertion: { ...entry!.assertion, observed_at: observedAt,
        value: { type: 'string', value: `Independent dated fact ${suffix}` } },
      head: { ...entry!.head, updated_at: headUpdatedAt },
      contested,
      contradiction_group_id: null,
    } as ObjectWikiReadContext['units'][number]
  }

  async function assembleOrder(
    units: readonly ObjectWikiReadContext['units'][number][]
  ): Promise<readonly string[]> {
    const assembled = await buildObjectWikiInput(
      citationResolver,
      input,
      subject,
      contactWikiProjection,
      { units: [...units], omitted: [], limitations: [], participation: null }
    )
    return assembled.units.map((unit) => unit.unit_id.slice(-2))
  }

  it('orders units by when they happened, not by when their rows were written', async () => {
    // Write order is the exact inverse of occurrence order -- the shape a backfill produces when
    // it walks a subject's oldest mail first. Keying on `head.updated_at` yields 11, 22, 33.
    const order = await assembleOrder([
      unitAt('11', '2024-09-18T08:48:26.000Z', '2026-09-05T07:18:22.000Z'),
      unitAt('22', '2026-02-03T12:06:55.000Z', '2026-09-05T05:00:00.000Z'),
      unitAt('33', '2026-08-31T08:15:06.000Z', '2026-09-02T09:00:00.000Z'),
    ])
    expect(order).toEqual(['33', '22', '11'])
  })

  it('still puts contested units first, whatever their dates say', async () => {
    const order = await assembleOrder([
      unitAt('11', '2026-08-31T08:15:06.000Z', '2026-09-05T07:18:22.000Z'),
      unitAt('22', '2024-09-18T08:48:26.000Z', '2026-09-02T09:00:00.000Z', true),
    ])
    expect(order).toEqual(['22', '11'])
  })

  it('falls back to the newest head write only when occurrence times tie', async () => {
    const sameInstant = '2026-05-01T10:00:00.000Z'
    const order = await assembleOrder([
      unitAt('11', sameInstant, '2026-09-01T00:00:00.000Z'),
      unitAt('22', sameInstant, '2026-09-05T00:00:00.000Z'),
    ])
    expect(order).toEqual(['22', '11'])
  })

  it('spends the CURRENT pool budget on the oldest occurrence, not the oldest head write', async () => {
    // The budget cut is where #803 was measured: with the write order inverted, a comparator on
    // `head.updated_at` would keep the 2024 unit and drop the 2026 one.
    const admission = admitObjectWikiUnits(
      [
        unitAt('11', '2024-09-18T08:48:26.000Z', '2026-09-05T07:18:22.000Z'),
        unitAt('22', '2026-02-03T12:06:55.000Z', '2026-09-05T05:00:00.000Z'),
        unitAt('33', '2026-08-31T08:15:06.000Z', '2026-09-02T09:00:00.000Z'),
      ],
      2
    )
    expect(admission.selected.map((unit) => unit.assertion.unit_id.slice(-2))).toEqual(['33', '22'])
    expect(admission.currentTail.map((unit) => unit.assertion.unit_id.slice(-2))).toEqual(['11'])
  })
})


describe('1.28 link mail profile read', () => {
  const mailId = '10000000-0000-4000-8000-0000000000d1'
  const otherRef = '50000000-0000-4000-8000-000000000002'

  function linkedResponse(target: string, qualifiers: unknown = {
    schema_id: 'empty.v1', schema_version: 1,
  }): AtomicContextResponseV2 {
    const base = response([mailId])
    return {
      ...base,
      current: { ...base.current, units: base.current.units.map((entry) => ({
        ...entry,
        assertion: { ...entry.assertion, label_key: 'person.attribute', unit_type: 'fact',
          value: { type: 'string', value: 'A participant uses the synthetic mail tool' },
          qualifiers: qualifiers as typeof entry.assertion.qualifiers },
      })) },
      relations: {
        schema: 'sara.semantic-unit-relation-view-result.v1',
        coverage: { state: 'complete', scanned_count: 1, returned_count: 1, omitted_count: 0 },
        limitations: [],
        entries: [{ relation_class: 'object_link', owner: 'object_link', unit_id: mailId,
          related_unit_id: null, related_object_ref_id: target,
          reason_code: 'author:materialization', observed_at: '2026-11-04T07:45:00Z' }],
      },
    }
  }

  async function assembledFrom(contextRead: ObjectWikiContextReadPort) {
    const context = await readObjectWikiContext(contextRead, input, subject, threads())
    return buildObjectWikiInput({ resolve: async () => new Map() }, input, subject,
      contactWikiProjection, context)
  }

  it('1.28 link includes an author-linked mail unit in the Nora profile with its source and date', async () => {
    const { contextRead } = port({ [SUBJECT_REF]: linkedResponse(SUBJECT_REF) })
    const assembled = await assembledFrom(contextRead)
    expect(assembled.units.map((unit) => unit.unit_id)).toEqual([mailId])
    const unit = assembled.units[0]!
    expect(wikiUnitAttribution(unit, { object_ref_id: SUBJECT_REF, addresses: new Set() }))
      .toBe('subject')
    expect(unit.sources[0]?.object_type).toBe('email_message')
    expect(unit.observed_at).toBe('2026-07-29T14:00:00.000Z')
  })

  it('1.28 link does not read a mail unit linked only to an unrelated contact', async () => {
    const { contextRead, calls } = port({
      [SUBJECT_REF]: response([]), [otherRef]: linkedResponse(otherRef),
    })
    const assembled = await assembledFrom(contextRead)
    expect(assembled.units).toEqual([])
    expect(calls.every((call) => call.object_ref_id === SUBJECT_REF)).toBe(true)
  })

  it('1.28 link puts a mail-backed contact fact ahead of a chat fact of the same kind', async () => {
    const { contextRead } = port({ [SUBJECT_REF]: linkedResponse(SUBJECT_REF) })
    const assembled = await assembledFrom(contextRead)
    const mail = assembled.units[0]!
    const chat = { ...mail,
      unit_id: '10000000-0000-4000-8000-0000000000d2', alias: 'chat-first',
      sources: mail.sources.map((source) => ({ ...source, object_type: 'chat_thread' as const })),
    }
    const prompt = buildObjectWikiPrompt({ ...assembled, units: [chat, mail], unit_groups: [] },
      contactWikiProjection)
    const data = JSON.parse(prompt.user) as { units: { i: string }[] }
    expect(data.units.map((unit) => unit.i)).toEqual([mail.alias, chat.alias])
  })

  it('1.28 link preserves a third-party subject when the only link to Nora is authorship', async () => {
    const { contextRead } = port({ [SUBJECT_REF]: linkedResponse(SUBJECT_REF, {
      schema_id: 'person_subject.v1', schema_version: 1,
      fields: { binding: 'participant', subject_object_ref_id: otherRef,
        subject_name: 'Another participant' },
    }) })
    const assembled = await assembledFrom(contextRead)
    const unit = assembled.units[0]!
    expect(wikiUnitAttribution(unit, { object_ref_id: SUBJECT_REF, addresses: new Set() }))
      .toBe('other')
    const data = JSON.parse(buildObjectWikiPrompt(assembled, contactWikiProjection).user)
    expect(data.units[0].about).toBe('Another participant')
  })
})
