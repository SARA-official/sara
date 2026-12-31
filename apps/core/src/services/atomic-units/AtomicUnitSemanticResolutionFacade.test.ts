import { describe, expect, it } from 'vitest'

import {
  atomicContextReadInputSchema,
  atomicContextResponseV2Schema,
  type AtomicContextReadInput,
  type AtomicContextResponseV2,
  type AtomicContextV2Reader,
} from './AtomicContextService'
import {
  AtomicUnitSemanticResolutionContractError,
  AtomicUnitSemanticResolutionFacade,
} from './AtomicUnitSemanticResolutionFacade'
import {
  ATOMIC_SEMANTIC_RESOLUTION_REQUEST_SCHEMA,
  atomicSemanticResolutionRequestSchema,
  atomicSemanticResolutionResultSchema,
  type AtomicSemanticResolutionRequest,
} from './AtomicUnitSemanticResolutionContracts'

const testCursorSecret = async () => 'atomic-context-isolated-test-secret-32bytes'
function createFacade(reader: AtomicContextV2Reader, clock?: () => Date) {
  return new AtomicUnitSemanticResolutionFacade(reader, clock, testCursorSecret)
}

// Every request/result fixture below is built and validated through the frozen contract's own
// zod schemas (importActual, not a hand-built shape) so a test can never encode a request/result
// shape the product does not actually use. Same discipline for AtomicContextResponseV2 fixtures,
// built through AtomicContextService's own real schema.

// The frozen semantic-resolution request schema types tenant_id/user_id/object_ref_id as generic
// non-empty strings (`requiredRef`), but AtomicContextReadInput (the existing C4 reader's input)
// requires strict UUIDs and throws synchronously on anything else. Fixtures here use valid UUIDs
// so the "happy path" tests actually exercise a successful read; see the dedicated
// "non-UUID identifiers" test below for the mismatch itself, which the facade must (and does)
// fail closed around rather than crash on.
function uuid(seed: number): string {
  const hex = seed.toString(16).padStart(12, '0')
  return `00000000-0000-4000-8000-${hex}`
}

const TENANT_ID = uuid(1)
const USER_ID = uuid(2)
const REF_1 = uuid(3)
const REF_2 = uuid(4)

function buildRequest(
  overrides: Partial<{
    consumerKey: 'chat-context' | 'canonical-agent-context' | 'context-read'
    currentRefs: AtomicSemanticResolutionRequest['current_refs']
    effectiveSelectors: AtomicSemanticResolutionRequest['effective_selectors']
    continuations: AtomicSemanticResolutionRequest['continuations']
    workingContextItems: AtomicSemanticResolutionRequest['working_context']['items']
  }> = {}
): AtomicSemanticResolutionRequest {
  const raw = {
    schema: ATOMIC_SEMANTIC_RESOLUTION_REQUEST_SCHEMA,
    server_owned: true,
    actor: {
      tenant_id: TENANT_ID,
      user_id: USER_ID,
      workspace_key: 'workspace-1',
      visibility_policy_revision: 'visibility-v1',
      source_policy_revision: 'source-policy-v1',
      allowed_visibility_scopes: ['tenant', 'scope'],
      deletion_enforced: true,
      no_ai_usage_enforced: true,
      memory_firewall_enforced: true,
    },
    route: {
      consumer_key: overrides.consumerKey ?? 'chat-context',
      profile_key: 'chat-context-v1',
      capability_id: 'atomic-units.chat-context-tier3',
      capability_version: '1.0.0',
      cohort: 'control',
      route_revision: 'route-v1',
    },
    query: { text: 'private query', normalized_hash: 'query-hash-aaaaaaaa' },
    current_refs: overrides.currentRefs ?? [
      { object_ref_id: REF_1, selection_reason: 'active_thread' },
    ],
    working_context: {
      schema: 'sara.working-context.v1',
      items: overrides.workingContextItems ?? [
        {
          item_id: 'item-1',
          kind: 'recent_message',
          content: 'hello there',
          runtime_ref: 'run-1',
          observed_at: '2026-08-01T00:00:00.000Z',
          instruction_authority: false,
        },
      ],
      omissions: { total_count: 0, reason_codes: [] },
    },
    effective_selectors: overrides.effectiveSelectors ?? {
      exact: true,
      relationships: false,
      vector: false,
      evidence: 'none',
    },
    bounds: { max_claims: 20, max_chars: 12_000, deadline_ms: 5_000 },
    ...(overrides.continuations ? { continuations: overrides.continuations } : {}),
  }
  return atomicSemanticResolutionRequestSchema.parse(raw)
}

const HASH_A = 'a'.repeat(64)
const HASH_B = 'b'.repeat(64)
const HASH_C = 'c'.repeat(64)
const HASH_D = 'd'.repeat(64)

function buildSourceRef(overrides: Record<string, unknown> = {}) {
  return {
    object_ref_id: uuid(500),
    object_type: 'email',
    object_id: 'msg-1',
    role: 'primary',
    source_version: '1',
    source_hash: HASH_A,
    address_hash: HASH_B,
    observed_at: '2026-08-01T00:00:00.000Z',
    ...overrides,
  }
}

function buildEvidenceRef(overrides: Record<string, unknown> = {}) {
  return {
    ...buildSourceRef(),
    locator_type: 'inline',
    visibility_scope: 'tenant',
    trust_tier: 'primary_source',
    ...overrides,
  }
}

function buildUnit(overrides: Record<string, unknown> = {}) {
  return {
    unit_id: uuid(600),
    authorization_snapshot_hash: HASH_A,
    unit_type: 'state',
    label_key: 'test.label',
    label_schema_version: 1,
    value_type: 'string',
    value: { type: 'string', value: 'hello' },
    qualifier_schema_version: 1,
    qualifiers: {},
    observed_at: '2026-08-01T00:00:00.000Z',
    assessment: {
      assessment_id: uuid(700),
      support_state: 'supported',
      confirmation_state: 'confirmed',
      authority_class: 'explicit_user_message',
      confidence_kind: 'model_self_assessment',
      limitations: [],
      assessed_at: '2026-08-01T00:00:00.000Z',
    },
    lineage: {
      semantic_fingerprint: HASH_C,
      canonical_meaning_hash: HASH_D,
      source_set_hash: HASH_A,
      evidence_set_hash: HASH_B,
      origin_kind: 'chat_message',
      origin_ref: 'msg-1',
      creation_operation_id: uuid(800),
      sources: [buildSourceRef()],
      evidence_refs: [buildEvidenceRef()],
    },
    ...overrides,
  }
}

function buildHead(overrides: Record<string, unknown> = {}) {
  return {
    head_key_hash: HASH_A,
    head_version: 1,
    label_key: 'test.label',
    label_major_version: 1,
    cardinality_key: 'cardinality-1',
    exposure_state: 'active',
    updated_at: '2026-08-01T00:00:00.000Z',
    ...overrides,
  }
}

function buildContextResponse(
  overrides: Partial<{
    objectRefId: string
    status: AtomicContextResponseV2['status']
    coverage: Partial<AtomicContextResponseV2['coverage']>
    continuationRef: string | null
    eventsContinuationRef: string | null
    relations: AtomicContextResponseV2['relations']
    limitations: string[]
    currentUnits: unknown[]
    contradictions: unknown[]
    events: unknown[]
  }> = {}
): AtomicContextResponseV2 {
  const objectRefId = overrides.objectRefId ?? REF_1
  const raw = {
    schema: 'sara.atomic-context-result.v2',
    status: overrides.status ?? 'success',
    subject_refs: [{ object_ref_id: objectRefId, object_type: 'email', object_id: 'msg-1' }],
    current: {
      units: overrides.currentUnits ?? [],
      contradictions: overrides.contradictions ?? [],
    },
    events: overrides.events ?? [],
    coverage: {
      status: 'complete',
      scanned_head_count:
        (overrides.currentUnits?.length ?? 0) + (overrides.contradictions?.length ?? 0),
      returned_head_count:
        (overrides.currentUnits?.length ?? 0) + (overrides.contradictions?.length ?? 0),
      current_unit_count: overrides.currentUnits?.length ?? 0,
      contradiction_count: overrides.contradictions?.length ?? 0,
      evidence_ref_count: 0,
      omitted_head_count: 0,
      omitted_assertion_count: 0,
      continuation_available: false,
      scan_bound_reached: false,
      prepared_requirements: [],
      missing_sources: [],
      limitations: [],
      historical_event_count: overrides.events?.length ?? 0,
      scanned_event_count: overrides.events?.length ?? 0,
      omitted_event_count: 0,
      ...overrides.coverage,
    },
    freshness: {
      state: 'current',
      basis: 'source_version_and_prepared_generation',
      latest_head_updated_at: null,
      oldest_source_observed_at: null,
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
      historical_event_count: 0,
    },
    omitted_count: 0,
    continuation_ref: overrides.continuationRef ?? null,
    events_continuation_ref:
      overrides.eventsContinuationRef === undefined ? null : overrides.eventsContinuationRef,
    unit_set_hash: 'b'.repeat(64),
    prepared_generation: {
      state: 'current',
      generation_ref: 'c'.repeat(64),
      latest_generation_number: 1,
      requirements: [],
      omitted_count: 0,
    },
    limitations: overrides.limitations ?? [],
    ...(overrides.relations ? { relations: overrides.relations } : {}),
  }
  return atomicContextResponseV2Schema.parse(raw)
}

class FakeReader implements AtomicContextV2Reader {
  public readonly calls: AtomicContextReadInput[] = []
  constructor(
    private readonly handler: (
      input: AtomicContextReadInput
    ) => Promise<AtomicContextResponseV2 | undefined>
  ) {}

  async readV2(input: AtomicContextReadInput): Promise<AtomicContextResponseV2 | undefined> {
    this.calls.push(input)
    return this.handler(input)
  }
}

describe('AtomicUnitSemanticResolutionFacade', () => {
  it('shares candidate count scope within a snapshot and starts a fresh confirmation batch', async () => {
    const batches: unknown[] = []
    const reader: AtomicContextV2Reader = {readV2: async (_input, scope) => {
      batches.push(scope?.completenessBatch)
      return buildContextResponse()
    }}
    await createFacade(reader).resolve(buildRequest())
    expect(batches.length).toBeGreaterThanOrEqual(4)
    const middle = batches.length / 2
    expect(batches.slice(0,middle).every(batch => batch === batches[0])).toBe(true)
    expect(batches.slice(middle).every(batch => batch === batches[middle])).toBe(true)
    expect(batches[0]).not.toBe(batches[middle])
    expect(batches[0]).toMatchObject({tenantId:TENANT_ID,objectRefIds:expect.any(Array)})
  })

  it('keeps an invalid ref failure out of the valid subjects UUID count batch', async () => {
    const batches: unknown[] = []
    const reader: AtomicContextV2Reader = {readV2: async (input, scope) => {
      atomicContextReadInputSchema.parse(input)
      batches.push(scope?.completenessBatch?.objectRefIds)
      return buildContextResponse({objectRefId:input.object_ref_id})
    }}
    await createFacade(reader).resolve(buildRequest({currentRefs:[
      {object_ref_id:REF_1,selection_reason:'active_thread'},
      {object_ref_id:'not-a-uuid',selection_reason:'current_run'},
    ]}))
    expect(batches.length).toBeGreaterThan(0)
    expect(batches.every(ids => JSON.stringify(ids) === JSON.stringify([REF_1]))).toBe(true)
  })

  it('returns working_context separately from the resolved result, unchanged', async () => {
    const reader = new FakeReader(async () => buildContextResponse())
    const facade = createFacade(reader)
    const request = buildRequest()

    const outcome = await facade.resolve(request)

    expect(outcome.working_context).toEqual(request.working_context)
    // The amended result schema now carries working_context as a required field, so the result
    // DOES have the key -- the earlier assertion that it must not was pinning the reduced contract
    // this amendment fixes. What still matters, and is asserted here, is that the bundle is passed
    // through unchanged and that both places agree: the facade never manufactures or mutates a
    // working-context item.
    expect(outcome.result.working_context).toEqual(request.working_context)
    expect(outcome.result.working_context).toEqual(outcome.working_context)
    // NOTE for slice 4: the outer `working_context` on the outcome is now redundant with the one
    // inside `result`. It existed only because the reduced contract had nowhere to put it.
    // Collapsing the two belongs to the slice that wires a consumer, not to this amendment.
    expect(atomicSemanticResolutionResultSchema.parse(outcome.result)).toEqual(outcome.result)
  })

  it.each(['chat-context', 'canonical-agent-context', 'context-read'] as const)(
    'resolves a valid request for consumer_key=%s',
    async (consumerKey) => {
      const reader = new FakeReader(async () => buildContextResponse())
      const facade = createFacade(reader)
      const request = buildRequest({ consumerKey })

      const outcome = await facade.resolve(request)

      expect(outcome.result.status).toBe('complete')
      expect(outcome.result.coverage.current.status).toBe('complete')
    }
  )

  it('fails closed when the underlying reader throws, instead of throwing past the caller', async () => {
    const reader = new FakeReader(async () => {
      throw new Error('connection reset')
    })
    const facade = createFacade(reader)

    const outcome = await facade.resolve(buildRequest())

    expect(outcome.result.status).toBe('unavailable')
    expect(outcome.result.coverage.current).toMatchObject({
      status: 'unavailable',
      limitations: ['CONTEXT_READER_ERROR'],
    })
    expect(outcome.result.coverage.historical).toMatchObject({
      status: 'unavailable',
      limitations: ['CONTEXT_READER_ERROR'],
    })
  })

  it('fails closed when the subject cannot be read (readV2 resolves undefined)', async () => {
    const reader = new FakeReader(async () => undefined)
    const facade = createFacade(reader)

    const outcome = await facade.resolve(buildRequest())

    expect(outcome.result.coverage.current).toMatchObject({
      status: 'unavailable',
      limitations: ['SUBJECT_NOT_READABLE'],
    })
  })

  it('marks vector and evidence disabled when not effectively selected, unavailable when they are', async () => {
    const reader = new FakeReader(async () => buildContextResponse())
    const facade = createFacade(reader)

    const off = await facade.resolve(buildRequest())
    expect(off.result.coverage.vector.status).toBe('disabled')
    expect(off.result.coverage.evidence.status).toBe('disabled')
    expect(off.result.omissions.some((o) => o.selector === 'vector')).toBe(false)

    const on = await facade.resolve(
      buildRequest({
        effectiveSelectors: {
          exact: true,
          relationships: false,
          vector: true,
          evidence: 'references',
        },
      })
    )
    expect(on.result.coverage.vector).toMatchObject({
      status: 'unavailable',
      limitations: ['VECTOR_READER_NOT_IMPLEMENTED'],
    })
    expect(on.result.coverage.evidence).toMatchObject({
      status: 'unavailable',
      limitations: ['EVIDENCE_READER_NOT_IMPLEMENTED'],
    })
    // No reader exists for either selector, so no resumable continuation can ever be fabricated.
    const vectorOmission = on.result.omissions.find((o) => o.selector === 'vector')
    expect(vectorOmission).toMatchObject({ resumable: false, continuation_ref: null })
  })

  it('uses the relations already returned by readV2 for the relationships selector without a second query', async () => {
    const relations = {
      schema: 'sara.semantic-unit-relation-view-result.v1' as const,
      entries: [],
      coverage: {
        state: 'partial' as const,
        scanned_count: 5,
        returned_count: 3,
        omitted_count: 2,
      },
      limitations: ['RELATIONS_OMITTED'],
    }
    const reader = new FakeReader(async () => buildContextResponse({ relations }))
    const facade = createFacade(reader)

    const outcome = await facade.resolve(
      buildRequest({
        effectiveSelectors: { exact: true, relationships: true, vector: false, evidence: 'none' },
      })
    )

    expect(outcome.result.coverage.relationships).toMatchObject({
      status: 'partial',
      examined_count: 5,
      eligible_count: 5,
      returned_count: 3,
    })
    // Both profiles are read twice for before/after fencing; relationships add no separate query.
    expect(reader.calls).toHaveLength(4)
  })

  it('reports relationships unavailable when requested but no relation collaborator is wired', async () => {
    const reader = new FakeReader(async () => buildContextResponse())
    const facade = createFacade(reader)

    const outcome = await facade.resolve(
      buildRequest({
        effectiveSelectors: { exact: true, relationships: true, vector: false, evidence: 'none' },
      })
    )

    expect(outcome.result.coverage.relationships).toMatchObject({
      status: 'unavailable',
      limitations: ['RELATIONS_READER_UNAVAILABLE'],
    })
  })

  it('consumes a continuation on a second facade call and returns the next multi-ref claim exactly once', async () => {
    const reader = new FakeReader(async (input) =>
      buildContextResponse({
        objectRefId: input.object_ref_id,
        currentUnits:
          input.profile === 'current'
            ? [
                {
                  head: buildHead(),
                  assertion: buildUnit({
                    unit_id: input.after ? uuid(902) : uuid(901),
                    value: input.after ? 'second full value' : 'first full value',
                  }),
                },
              ]
            : [],
        continuationRef: input.profile === 'current' && !input.after ? HASH_D : null,
        coverage:
          input.profile === 'current'
            ? {
                status: input.after ? 'complete' : 'partial',
                continuation_available: !input.after,
                scanned_head_count: input.after ? 1 : 2,
              }
            : undefined,
      })
    )
    const facade = createFacade(reader)
    const request = buildRequest({
      currentRefs: [
        { object_ref_id: REF_1, selection_reason: 'active_thread' },
        { object_ref_id: REF_2, selection_reason: 'selected_object' },
      ],
    })
    request.bounds.max_claims = 1
    const first = await facade.resolve(request)
    const next = first.result.continuations.current
    expect(next).toMatch(/^acu2\./)
    expect(first.result.semantic_claims.map((claim) => claim.claim_id)).toEqual([uuid(901)])
    expect(first.result.coverage.current).toMatchObject({
      status: 'partial',
      eligible_count: 2,
      returned_count: 1,
    })
    const second = await facade.resolve({ ...request, continuations: { current: next } })
    expect(second.result.semantic_claims.map((claim) => claim.claim_id)).toEqual([uuid(902)])
    expect(second.result.semantic_claims[0]?.rendered_content).toContain('second full value')
    expect(second.result.continuations.current).toBeUndefined()
    expect(second.result.coverage.current).toMatchObject({ status: 'complete', returned_count: 1 })
    // Two refs × (two current pages + one history page) × two fences × two consumer calls.
    expect(reader.calls).toHaveLength(24)
    expect(reader.calls.some((input) => input.after === HASH_D)).toBe(true)
  })

  it('refuses a legacy or foreign opaque continuation instead of silently replaying page one', async () => {
    const facade = createFacade(new FakeReader(async () => buildContextResponse()))
    await expect(
      facade.resolve(buildRequest({ continuations: { current: 'caller-supplied-opaque-token' } }))
    ).rejects.toMatchObject({ code: 'ATOMIC_SEMANTIC_CONTINUATION_MISMATCH' })
  })

  it('refuses snapshot or trusted actor changes between consumer calls even when unit IDs stay unchanged', async () => {
    let value = 'original'
    let authorization = HASH_A
    const reader = new FakeReader(async (input) =>
      buildContextResponse({
        currentUnits:
          input.profile === 'current'
            ? [901, 902].map((id) => ({
                head: buildHead(),
                assertion: buildUnit({
                  unit_id: uuid(id),
                  value,
                  authorization_snapshot_hash: authorization,
                }),
              }))
            : [],
      })
    )
    const facade = createFacade(reader)
    const request = buildRequest()
    request.bounds.max_claims = 1
    const first = await facade.resolve(request)
    const continued = { ...request, continuations: first.result.continuations }
    await expect(
      facade.resolve({ ...continued, actor: { ...request.actor, user_id: uuid(99) } })
    ).rejects.toMatchObject({ code: 'ATOMIC_SEMANTIC_CONTINUATION_MISMATCH' })
    authorization = HASH_B
    await expect(facade.resolve(continued)).rejects.toMatchObject({
      code: 'ATOMIC_SEMANTIC_CONTINUATION_MISMATCH',
    })
    authorization = HASH_A
    value = 'source changed without a new unit identity'
    await expect(facade.resolve(continued)).rejects.toMatchObject({
      code: 'ATOMIC_SEMANTIC_CONTINUATION_MISMATCH',
    })
  })

  it('does not replay an exhausted current stream while continuing historical content', async () => {
    const reader = new FakeReader(async (input) =>
      buildContextResponse({
        currentUnits:
          input.profile === 'current'
            ? [{ head: buildHead(), assertion: buildUnit({ unit_id: uuid(901) }) }]
            : [],
        events:
          input.profile === 'timeline'
            ? [
                {
                  event_id: uuid(903),
                  event_type: 'historical_assertion',
                  observed_at: '2026-07-01T00:00:00.000Z',
                  assertion: buildUnit({ unit_id: uuid(902) }),
                },
              ]
            : [],
      })
    )
    const facade = createFacade(reader)
    const request = buildRequest()
    request.bounds.max_claims = 1
    const first = await facade.resolve(request)
    expect(first.result.semantic_claims[0]?.claim_id).toBe(uuid(901))
    expect(first.result.continuations.current).toBeUndefined()
    expect(first.result.continuations.historical).toBeDefined()
    const second = await facade.resolve({ ...request, continuations: first.result.continuations })
    expect(second.result.semantic_claims.map((claim) => claim.claim_id)).toEqual([uuid(902)])
    expect(second.result.continuations).toEqual({})
  })

  it.each(['current_pages', 'timeline_pages', 'current_failure', 'timeline_failure', 'current_page_count', 'timeline_page_count'] as const)(
    'reports only closed snapshot comparison primitives for %s and still refuses the read', async variant => {
      const rounds = { current: 0, timeline: 0 }
      const facade = createFacade(new FakeReader(async input => {
        const stream = input.profile === 'current' ? 'current' : 'timeline'
        const cursor = stream === 'current' ? input.after : input.events_after
        if (!cursor) rounds[stream] += 1
        const changed = variant.startsWith(stream) && rounds[stream] === 2
        if (changed && variant.endsWith('_failure')) throw new Error('private reader failure')
        const extraPage = changed && variant.endsWith('_page_count') && !cursor
        return buildContextResponse({
          ...(changed && variant.endsWith('_pages') ? { limitations: ['private snapshot value'] } : {}),
          ...(extraPage ? stream === 'current' ? { continuationRef: HASH_D } : { eventsContinuationRef: HASH_D } : {}),
        })
      }))
      const error = await facade.resolve(buildRequest()).catch(error => error)
      expect(error).toMatchObject({code: 'ATOMIC_SEMANTIC_CONTINUATION_MISMATCH'})
      const currentChanged = variant.startsWith('current')
      const failed = variant.endsWith('_failure')
      const extra = variant.endsWith('_page_count')
      expect(error.snapshotComparison).toEqual({
        current_pages_equal: !currentChanged,
        timeline_pages_equal: currentChanged,
        current_failures_equal: !(currentChanged && failed),
        timeline_failures_equal: !(!currentChanged && failed),
        first_current_page_count: 1,
        confirmed_current_page_count: currentChanged ? failed ? 0 : extra ? 2 : 1 : 1,
        first_timeline_page_count: 1,
        confirmed_timeline_page_count: !currentChanged ? failed ? 0 : extra ? 2 : 1 : 1,
      })
      expect(JSON.stringify(error.snapshotComparison)).not.toContain('private')
      expect(error.result).toBeUndefined()
    }
  )

  it('refuses a changed logical snapshot during one read and detects a non-advancing source cursor', async () => {
    let currentReads = 0
    const changing = createFacade(
      new FakeReader(async (input) => {
        if (input.profile === 'current') currentReads += 1
        return buildContextResponse({
          currentUnits:
            input.profile === 'current'
              ? [{ head: buildHead(), assertion: buildUnit({ value: currentReads }) }]
              : [],
        })
      })
    )
    await expect(changing.resolve(buildRequest())).rejects.toMatchObject({
      code: 'ATOMIC_SEMANTIC_CONTINUATION_MISMATCH',
    })
    const looping = createFacade(
      new FakeReader(async () => buildContextResponse({ continuationRef: HASH_D }))
    )
    const result = await looping.resolve(buildRequest())
    expect(result.result.coverage.current).toMatchObject({
      status: 'unavailable',
      limitations: ['CONTEXT_CONTINUATION_DID_NOT_ADVANCE'],
    })
    expect(result.result.semantic_claims).toEqual([])
    expect(result.result.continuations.current).toBeUndefined()
  })

  it('discloses legacy missing authorization metadata without promising an unusable continuation', async () => {
    const reader = new FakeReader(async (input) =>
      buildContextResponse({
        currentUnits:
          input.profile === 'current'
            ? [901, 902].map((id) => ({
                head: buildHead(),
                assertion: buildUnit({ unit_id: uuid(id), authorization_snapshot_hash: undefined }),
              }))
            : [],
      })
    )
    const request = buildRequest()
    request.bounds.max_claims = 1
    const outcome = await createFacade(reader).resolve(request)
    expect(outcome.result.coverage.current.status).toBe('partial')
    expect(outcome.result.continuations.current).toBeUndefined()
    expect(outcome.result.omissions).toContainEqual(
      expect.objectContaining({ selector: 'current', resumable: false, continuation_ref: null })
    )
    expect(outcome.result.coverage.current.limitations.join(' ')).toContain(
      'continuation cannot be verified'
    )
    expect(outcome.result.coverage.current.limitations.join(' ')).not.toContain(
      'Continue with the supplied token'
    )
  })

  it('bounds the whole serialized core outcome and rejects metadata that cannot fit', async () => {
    const reader = new FakeReader(async (input) =>
      buildContextResponse({
        currentUnits:
          input.profile === 'current'
            ? [901, 902, 903].map((id) => ({
                head: buildHead(),
                assertion: buildUnit({ unit_id: uuid(id), value: 'full content '.repeat(80) }),
              }))
            : [],
      })
    )
    const facade = createFacade(reader)
    const request = buildRequest()
    request.bounds.max_chars = 6_000
    const result = await facade.resolve(request)
    expect(JSON.stringify(result).length).toBeLessThanOrEqual(request.bounds.max_chars)
    expect(result.result.semantic_claims.length).toBeGreaterThan(0)
    expect(result.result.continuations.current).toBeDefined()
    const tiny = { ...request, bounds: { ...request.bounds, max_chars: 1 } }
    await expect(facade.resolve(tiny)).rejects.toThrow('metadata and required disclosures exceed')
  })

  it('reports a mapping failure as a gap rather than complete empty coverage', async () => {
    const reader = new FakeReader(async (input) => {
      const response = buildContextResponse({
        currentUnits:
          input.profile === 'current' ? [{ head: buildHead(), assertion: buildUnit() }] : [],
      })
      // Corrupt a collaborator result after its fixture schema parse to exercise the facade's
      // existing defensive mapper. Such a failure must never become successful empty content.
      if (response.current.units[0])
        response.current.units[0].assertion.lineage.sources[0]!.source_version =
          1 as unknown as string
      return response
    })
    const outcome = await createFacade(reader).resolve(buildRequest())
    expect(outcome.result.semantic_claims).toEqual([])
    expect(outcome.result.coverage.current).toMatchObject({
      status: 'partial',
      eligible_count: 1,
      returned_count: 0,
    })
    expect(outcome.result.coverage.current.limitations).toContain(
      'ATOMIC_CONTEXT_CLAIM_MAPPING_FAILED'
    )
    expect(outcome.result.omissions).toContainEqual(
      expect.objectContaining({ selector: 'current', count: 1, resumable: false })
    )
  })

  it('returns complete claims at whole-claim continuation boundaries', async () => {
    const body = '🧠 '.repeat(10_000)
    const firstUnit = buildUnit({ value: { body } })
    const secondUnit = buildUnit({
      unit_id: uuid(601),
      assessment: { ...buildUnit().assessment, assessment_id: uuid(701) },
      value: { value: 'next claim' },
    })
    const reader = new FakeReader(async (input) =>
      buildContextResponse({
        currentUnits:
          input.profile === 'current'
            ? [
                { head: buildHead(), assertion: firstUnit },
                {
                  head: buildHead({ head_key_hash: HASH_B, cardinality_key: 'cardinality-2' }),
                  assertion: secondUnit,
                },
              ]
            : [],
      })
    )
    const facade = createFacade(reader)
    const firstPage = await facade.resolve(buildRequest())
    expect(firstPage.result.semantic_claims).toHaveLength(1)
    expect(JSON.parse(firstPage.result.semantic_claims[0]!.rendered_content).value).toEqual({
      body,
    })
    expect(firstPage.result.coverage.current.status).toBe('partial')
    const continuation = firstPage.result.continuations.current
    expect(continuation).toBeTruthy()

    const nextPage = await facade.resolve(
      buildRequest({ continuations: { current: continuation! } })
    )
    expect(nextPage.result.semantic_claims).toHaveLength(1)
    expect(JSON.parse(nextPage.result.semantic_claims[0]!.rendered_content).value).toEqual({
      value: 'next claim',
    })
    expect(nextPage.result.coverage.current.status).toBe('complete')
  })

  it('is vacuously complete with no current_refs, and measures four one-page reads per ref for snapshot fencing up to the schema max', async () => {
    const reader = new FakeReader(async () => buildContextResponse())
    const facade = createFacade(reader)

    const empty = await facade.resolve(buildRequest({ currentRefs: [] }))
    expect(empty.result.status).toBe('complete')
    expect(empty.result.coverage.current).toMatchObject({ status: 'complete', examined_count: 0 })

    const maxRefs = Array.from({ length: 50 }, (_, index) => ({
      object_ref_id: uuid(1000 + index),
      selection_reason: 'active_thread' as const,
    }))
    reader.calls.length = 0
    const atMax = await facade.resolve(buildRequest({ currentRefs: maxRefs }))
    expect(reader.calls).toHaveLength(200) // 50 refs * 2 profiles * 2 snapshot passes
    expect(atMax.result.status).toBe('complete')

    // The frozen request schema itself is the true bound: one more ref than the max is rejected
    // before it ever reaches the facade.
    expect(() =>
      atomicSemanticResolutionRequestSchema.parse({
        ...buildRequest(),
        current_refs: [
          ...maxRefs,
          { object_ref_id: uuid(9999), selection_reason: 'active_thread' },
        ],
      })
    ).toThrow()
  })

  it('fails closed, not crashes, when an identifier the frozen request schema allows is not a UUID the existing reader requires', async () => {
    // The frozen request schema types tenant_id/user_id/object_ref_id as generic non-empty
    // strings (`requiredRef`); the existing AtomicContextReadInput this facade delegates to
    // requires strict UUIDs and (exactly like the real AtomicContextService.readV1) throws
    // synchronously via `.parse()` on anything else. This is a real gap between the frozen outer
    // contract and the reader it names as its orchestration target, not a hypothetical: this test
    // reuses the real, unmocked atomicContextReadInputSchema to reproduce that exact throw, and
    // proves the facade absorbs it as a fail-closed per-selector "unavailable" rather than letting
    // the reader's ZodError propagate past the caller.
    const reader = new FakeReader(async (input) => {
      atomicContextReadInputSchema.parse(input)
      return buildContextResponse()
    })
    const facade = createFacade(reader)

    const outcome = await facade.resolve(
      buildRequest({
        currentRefs: [{ object_ref_id: 'not-a-uuid', selection_reason: 'active_thread' }],
      })
    )

    expect(outcome.result.coverage.current).toMatchObject({
      status: 'unavailable',
      limitations: ['CONTEXT_READER_ERROR'],
    })
    expect(outcome.result.status).toBe('unavailable')
  })

  it('never accepts an instruction_authority: true working-context item (schema-enforced)', () => {
    expect(() =>
      buildRequest({
        workingContextItems: [
          {
            item_id: 'item-1',
            kind: 'recent_message',
            content: 'hello',
            runtime_ref: 'run-1',
            observed_at: '2026-08-01T00:00:00.000Z',
            // @ts-expect-error -- deliberately violating the frozen literal(false) to prove the
            // schema itself rejects it; the facade never constructs an item like this.
            instruction_authority: true,
          },
        ],
      })
    ).toThrow()
  })

  it('throws AtomicUnitSemanticResolutionContractError, not a raw ZodError, if assembly ever violates the frozen result contract', async () => {
    // Force an internally inconsistent relations coverage (returned > scanned) past this
    // module's own TypeScript types via an untyped reader response, to prove the facade's final
    // parse() guard converts a contract violation into its own typed error rather than leaking a
    // raw ZodError or an invalid object.
    const badRelations = {
      schema: 'sara.semantic-unit-relation-view-result.v1' as const,
      entries: [],
      coverage: {
        state: 'complete' as const,
        scanned_count: 1,
        returned_count: 1,
        omitted_count: 0,
      },
      limitations: [],
    }
    const reader = new FakeReader(async () => {
      const response = buildContextResponse({ relations: badRelations })
      // Mutate past the schema after construction to defeat buildContextResponse's own
      // validation and simulate a collaborator returning an out-of-contract shape.
      return {
        ...response,
        relations: { ...badRelations, coverage: { ...badRelations.coverage, returned_count: 5 } },
      }
    })
    const facade = createFacade(reader)

    await expect(
      facade.resolve(
        buildRequest({
          effectiveSelectors: { exact: true, relationships: true, vector: false, evidence: 'none' },
        })
      )
    ).rejects.toThrow(AtomicUnitSemanticResolutionContractError)
  })

  describe('semantic_claims and contradictions (slice 4)', () => {
    it('populates semantic_claims with real content resolved from current units and historical events', async () => {
      const currentUnit = buildUnit({ unit_id: uuid(900), label_key: 'crm.deal_stage' })
      const historicalUnit = buildUnit({ unit_id: uuid(901), label_key: 'crm.deal_stage' })
      const reader = new FakeReader(async (input) =>
        buildContextResponse({
          currentUnits:
            input.profile === 'current' ? [{ head: buildHead(), assertion: currentUnit }] : [],
          events:
            input.profile === 'timeline'
              ? [
                  {
                    event_id: uuid(902),
                    event_type: 'historical_assertion',
                    observed_at: '2026-07-01T00:00:00.000Z',
                    assertion: historicalUnit,
                  },
                ]
              : [],
        })
      )
      const facade = createFacade(reader)

      const outcome = await facade.resolve(buildRequest())

      expect(outcome.result.semantic_claims).toHaveLength(2)
      const current = outcome.result.semantic_claims.find(
        (claim) => claim.claim_id === currentUnit.unit_id
      )
      const historical = outcome.result.semantic_claims.find(
        (claim) => claim.claim_id === historicalUnit.unit_id
      )
      expect(current).toMatchObject({
        unit_ref: currentUnit.unit_id,
        subject_ref: REF_1,
        label: { key: 'crm.deal_stage', schema_version: 1 },
        semantic_identity: {
          semantic_fingerprint: HASH_C,
          canonical_meaning_hash: HASH_D,
          cardinality_key: 'cardinality-1',
        },
        source_set_hash: HASH_A,
        evidence_set_hash: HASH_B,
        authority_class: 'explicit_user_message',
        derivation_type: 'stored_assertion',
        current_state: 'current',
        selection_origins: ['exact'],
        ranking_score: null,
        instruction_authority: false,
      })
      expect(current?.source_refs).toEqual([
        {
          ref: HASH_B,
          kind: 'source',
          object_ref: expect.any(String),
          source_hash: HASH_A,
          version: '1',
        },
      ])
      expect(current?.rendered_content).toContain('hello')
      // Historical claims never have a head, so there is no real cardinality_key to report.
      expect(historical).toMatchObject({
        current_state: 'historical',
        semantic_identity: { cardinality_key: null },
      })
      // The frozen contract's own schema is the real assertion here: if the mapping produced
      // anything it disallows (e.g. a truthy instruction_authority), parsing already threw before
      // this point.
      expect(atomicSemanticResolutionResultSchema.parse(outcome.result)).toEqual(outcome.result)
    })

    it('carries contested groups through in contradictions, and does not duplicate them into semantic_claims', async () => {
      const sideA = buildUnit({ unit_id: uuid(910) })
      const sideB = buildUnit({ unit_id: uuid(911) })
      const contradictionGroup = {
        contradiction_group_id: uuid(912),
        head: buildHead({ exposure_state: 'contested' }),
        assertions: [sideA, sideB],
        omitted_assertion_count: 0,
      }
      const reader = new FakeReader(async (input) =>
        buildContextResponse({
          contradictions: input.profile === 'current' ? [contradictionGroup] : [],
        })
      )
      const facade = createFacade(reader)

      const outcome = await facade.resolve(buildRequest())

      expect(outcome.result.contradictions).toEqual([contradictionGroup])
      // Neither contested assertion is duplicated into semantic_claims: contradictions is their
      // one and only representation in this result.
      expect(outcome.result.semantic_claims).toHaveLength(0)
    })

    it('merges selection_origins for the same Unit reached from two current_refs, without duplicating the claim', async () => {
      const sharedUnit = buildUnit({ unit_id: uuid(920) })
      const reader = new FakeReader(async (input) =>
        buildContextResponse({
          objectRefId: input.object_ref_id,
          currentUnits:
            input.profile === 'current' ? [{ head: buildHead(), assertion: sharedUnit }] : [],
        })
      )
      const facade = createFacade(reader)

      const outcome = await facade.resolve(
        buildRequest({
          currentRefs: [
            { object_ref_id: REF_1, selection_reason: 'active_thread' },
            { object_ref_id: REF_2, selection_reason: 'selected_object' },
          ],
        })
      )

      const claims = outcome.result.semantic_claims.filter(
        (claim) => claim.claim_id === sharedUnit.unit_id
      )
      expect(claims).toHaveLength(1)
      expect(claims[0].selection_origins).toEqual(['exact'])
    })

    it('reports relationships coverage without fabricating a semantic claim for it', async () => {
      const relations = {
        schema: 'sara.semantic-unit-relation-view-result.v1' as const,
        entries: [
          {
            relation_class: 'supports' as const,
            owner: 'evidence' as const,
            unit_id: uuid(930),
            related_unit_id: uuid(931),
            related_object_ref_id: null,
            reason_code: 'evidence_support',
            observed_at: '2026-08-01T00:00:00.000Z',
          },
        ],
        coverage: {
          state: 'complete' as const,
          scanned_count: 1,
          returned_count: 1,
          omitted_count: 0,
        },
        limitations: [],
      }
      const reader = new FakeReader(async () => buildContextResponse({ relations }))
      const facade = createFacade(reader)

      const outcome = await facade.resolve(
        buildRequest({
          effectiveSelectors: { exact: true, relationships: true, vector: false, evidence: 'none' },
        })
      )

      expect(outcome.result.coverage.relationships).toMatchObject({
        status: 'complete',
        returned_count: 1,
      })
      expect(outcome.result.semantic_claims).toHaveLength(0)
    })

    it('reports empty semantic_claims and contradictions when the reader genuinely returns nothing, not as an unpopulated placeholder', async () => {
      const reader = new FakeReader(async () => buildContextResponse())
      const facade = createFacade(reader)

      const outcome = await facade.resolve(buildRequest())

      expect(outcome.result.semantic_claims).toEqual([])
      expect(outcome.result.contradictions).toEqual([])
    })
  })

  describe('deterministic claim merge (AU5 C11, exit gate B)', () => {
    /* Two current_refs that both reach the same three units. Reversing the refs reverses the
       order in which the facade sees every unit; the merged claim list must not notice. */
    function twoRefReader(sharedUnitIds: readonly string[], clock: () => Date) {
      const reader = new FakeReader(async (input) =>
        buildContextResponse({
          objectRefId: input.object_ref_id,
          currentUnits:
            input.profile === 'current'
              ? sharedUnitIds.map((unitId, index) => ({
                  head: buildHead({ head_version: index + 1 }),
                  assertion: buildUnit({ unit_id: unitId, label_key: `label.${index}` }),
                }))
              : [],
          events:
            input.profile === 'timeline'
              ? [
                  {
                    event_id: uuid(950),
                    event_type: 'historical_assertion',
                    observed_at: '2026-07-01T00:00:00.000Z',
                    assertion: buildUnit({ unit_id: uuid(951), label_key: 'label.historical' }),
                  },
                ]
              : [],
        })
      )
      return createFacade(reader, clock)
    }

    it('B1: returns byte-identical semantic_claims for the same request twice and with current_refs reversed', async () => {
      const unitIds = [uuid(903), uuid(901), uuid(902)]
      let tick = 0
      const clock = () => new Date(Date.UTC(2026, 8, 6, 3, 0, tick++))
      const facade = twoRefReader(unitIds, clock)
      const forward = buildRequest({
        currentRefs: [
          { object_ref_id: REF_1, selection_reason: 'active_thread' },
          { object_ref_id: REF_2, selection_reason: 'selected_object' },
        ],
      })
      const reversed = buildRequest({
        currentRefs: [
          { object_ref_id: REF_2, selection_reason: 'selected_object' },
          { object_ref_id: REF_1, selection_reason: 'active_thread' },
        ],
      })

      const first = await facade.resolve(forward)
      const second = await facade.resolve(forward)
      const third = await facade.resolve(reversed)

      const claimsOf = (outcome: typeof first) => JSON.stringify(outcome.result.semantic_claims)
      expect(claimsOf(second)).toBe(claimsOf(first))
      expect(claimsOf(third)).toBe(claimsOf(first))
      expect(first.result.semantic_claims.map((claim) => claim.source_set_hash)).toEqual(
        third.result.semantic_claims.map((claim) => claim.source_set_hash)
      )
      expect(first.result.semantic_claims.map((claim) => claim.evidence_set_hash)).toEqual(
        third.result.semantic_claims.map((claim) => claim.evidence_set_hash)
      )
      /* D2: current before historical, then claim_id ascending within equal rank. */
      const currentIds = first.result.semantic_claims
        .filter((claim) => claim.current_state === 'current')
        .map((claim) => claim.claim_id)
      expect(currentIds).toEqual([...unitIds].sort())
      expect(first.result.semantic_claims.at(-1)?.current_state).toBe('historical')
      /* D3: the trace_ref is a function of the request, not of the wall clock. The facade no
         longer reads the clock at all; a ticking clock must leave the trace_ref unchanged. */
      expect(second.result.trace_ref).toBe(first.result.trace_ref)
      expect(third.result.trace_ref).toBe(first.result.trace_ref)
      expect(tick).toBe(0)
    })

    it('B2: resumes historical independently and returns a different event on the second call', async () => {
      const reader = new FakeReader(async (input) =>
        buildContextResponse({
          events:
            input.profile === 'timeline'
              ? [901, 902].map((id) => ({
                  event_id: uuid(id + 10),
                  event_type: 'historical_assertion',
                  observed_at: '2026-07-01T00:00:00.000Z',
                  assertion: buildUnit({ unit_id: uuid(id) }),
                }))
              : [],
        })
      )
      const facade = createFacade(reader)
      const request = buildRequest()
      request.bounds.max_claims = 1
      const first = await facade.resolve(request)
      expect(first.result.continuations.historical).toMatch(/^acu2\./)
      expect(first.result.continuations.current).toBeUndefined()
      const second = await facade.resolve({ ...request, continuations: first.result.continuations })
      expect(first.result.semantic_claims.map((claim) => claim.claim_id)).toEqual([uuid(901)])
      expect(second.result.semantic_claims.map((claim) => claim.claim_id)).toEqual([uuid(902)])
      expect(second.result.continuations.historical).toBeUndefined()
    })
  })
})

describe('authenticated Atomic Context continuation keys', () => {
  it('fails closed for absent signing authority and rejects rotation without replaying page one', async () => {
    const reader = new FakeReader(async (input) =>
      buildContextResponse({
        currentUnits:
          input.profile === 'current'
            ? [1, 2].map((id) => ({
                head: buildHead(),
                assertion: buildUnit({ unit_id: uuid(700 + id) }),
              }))
            : [],
      })
    )
    const request = buildRequest()
    request.bounds.max_claims = 1
    let secret = 'atomic-context-isolated-test-secret-32bytes'
    const facade = new AtomicUnitSemanticResolutionFacade(reader, undefined, async () => secret)
    const first = await facade.resolve(request)
    const continuation = first.result.continuations.current!
    expect(continuation).toMatch(/^acu2\.[a-f0-9]{64}\.1\.0\.[a-f0-9]{64}$/)
    secret = 'rotated-atomic-context-isolated-secret-32bytes'
    await expect(
      facade.resolve({ ...request, continuations: { current: continuation } })
    ).rejects.toMatchObject({ code: 'ATOMIC_SEMANTIC_CONTINUATION_MISMATCH' })
    secret = ''
    await expect(facade.resolve(request)).rejects.toMatchObject({
      code: 'ATOMIC_SEMANTIC_RESOLUTION_CONTRACT_FAILED',
    })
    await expect(
      facade.resolve({ ...request, continuations: { current: continuation } })
    ).rejects.toMatchObject({ code: 'ATOMIC_SEMANTIC_RESOLUTION_CONTRACT_FAILED' })
  })
})

describe('internal exact-mail source scope', () => {
  it('keeps baseline subjects unfiltered and filters mail-derived subjects through current and timeline pages', async () => {
    const calls: any[] = []
    const reader = { readV2: async (input: any, scope: any) => {
      calls.push([input, scope]); return buildContextResponse({ objectRefId: input.object_ref_id })
    } }
    const request = buildRequest({ currentRefs: [{ object_ref_id: REF_1, selection_reason: 'active_thread' },
      { object_ref_id: REF_2, selection_reason: 'current_run' }] })
    const sources = [{ object_ref_id: uuid(8), source_version: '3', source_hash: HASH_A }]
    const result = await createFacade(reader).resolve(request, { exact_mail_scope: { subject_ids: [REF_2], sources } })
    expect(result.result.status).not.toBe('unavailable')
    expect(calls.length).toBeGreaterThanOrEqual(4)
    expect(calls.filter(([input]) => input.object_ref_id === REF_1).every(([, scope]) => scope?.exactMailSources === undefined)).toBe(true)
    expect(calls.filter(([input]) => input.object_ref_id === REF_2).every(([, scope]) => scope.exactMailSources === sources)).toBe(true)
    expect([...new Set(calls.filter(([input]) => input.object_ref_id === REF_2).map(([input]) => input.profile))].sort()).toEqual(['current', 'timeline'])
  })
})
