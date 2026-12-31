import { describe, expect, it } from 'vitest'

import {
  ATOMIC_SEMANTIC_CONTINUATION_SCOPE_SCHEMA,
  ATOMIC_SEMANTIC_RESOLUTION_REQUEST_SCHEMA,
  ATOMIC_SEMANTIC_RESOLUTION_RESULT_SCHEMA,
  AtomicSemanticContinuationMismatchError,
  assertAtomicSemanticContinuationScope,
  atomicSemanticClaimSchema,
  atomicSemanticContinuationScopeSchema,
  atomicSemanticResolutionContradictionSchema,
  atomicSemanticResolutionRequestSchema,
  atomicSemanticResolutionResultSchema,
  type AtomicSemanticContinuationScope,
} from './AtomicUnitSemanticResolutionContracts'

const HASH64 = 'a'.repeat(64)
const HASH64_B = 'b'.repeat(64)

const emptyWorkingContext = {
  schema: 'sara.working-context.v1',
  items: [],
  omissions: { total_count: 0, reason_codes: [] },
}

const validClaim = {
  claim_id: 'claim-1',
  rendered_content: 'The invoice total is 1,200 EUR.',
  unit_ref: 'unit-1',
  subject_ref: 'object-ref-1',
  label: { key: 'invoice.total', schema_version: 1 },
  semantic_identity: {
    semantic_fingerprint: HASH64,
    canonical_meaning_hash: HASH64_B,
    cardinality_key: null,
  },
  source_refs: [
    {
      ref: 'source-1',
      kind: 'source',
      object_ref: 'object-ref-1',
      source_hash: HASH64,
      version: 'v1',
    },
  ],
  evidence_refs: [
    { ref: 'evidence-1', kind: 'evidence', object_ref: null, source_hash: null, version: null },
  ],
  source_set_hash: HASH64,
  evidence_set_hash: HASH64_B,
  authority_class: 'stored_fact',
  derivation_type: 'stored_assertion',
  observer_ref: null,
  current_state: 'current',
  selection_origins: ['exact'],
  ranking_score: null,
  limitations: [],
  instruction_authority: false,
}

// A minimal but complete unit fixture, satisfying every required field of `unitSchema` /
// `assessmentSchema` / `lineageSchema` in `AtomicContextService.ts`. Used only to build a valid
// `contradictions` entry below -- the shape itself is reused via
// `atomicSemanticResolutionContradictionSchema`, not redeclared, so this fixture exists purely to
// exercise that reused schema end to end.
function unitFixture(unitId: string) {
  return {
    unit_id: unitId,
    unit_type: 'assertion',
    label_key: 'invoice.total',
    label_schema_version: 1,
    value_type: 'string',
    value: '1200 EUR',
    qualifier_schema_version: 1,
    qualifiers: {},
    observed_at: '2026-08-01T00:00:00.000Z',
    assessment: {
      assessment_id: '11111111-1111-4111-8111-111111111111',
      support_state: 'supported',
      confirmation_state: 'unconfirmed',
      authority_class: 'stored_fact',
      confidence_kind: 'deterministic',
      limitations: [],
      assessed_at: '2026-08-01T00:00:00.000Z',
    },
    lineage: {
      semantic_fingerprint: HASH64,
      canonical_meaning_hash: HASH64_B,
      source_set_hash: HASH64,
      evidence_set_hash: HASH64_B,
      origin_kind: 'email',
      origin_ref: 'source-1',
      creation_operation_id: '22222222-2222-4222-8222-222222222222',
      sources: [],
      evidence_refs: [],
    },
  }
}

const emptyCoverage = {
  status: 'complete',
  examined_count: 0,
  eligible_count: 0,
  returned_count: 0,
  limitations: [],
}

function baseResult(overrides: Record<string, unknown> = {}) {
  return {
    schema: ATOMIC_SEMANTIC_RESOLUTION_RESULT_SCHEMA,
    status: 'complete',
    working_context: emptyWorkingContext,
    semantic_claims: [],
    contradictions: [],
    coverage: {
      current: emptyCoverage,
      historical: emptyCoverage,
      relationships: emptyCoverage,
      vector: emptyCoverage,
      evidence: emptyCoverage,
    },
    omissions: [],
    continuations: {},
    fences: {
      route_revision: 'route-v1',
      visibility_policy_revision: 'visibility-v1',
      unit_set_hash: 'unit-set-hash-aaaaaaaa',
      prepared_generation_ref: 'prepared-generation-v1',
      representation_revision: null,
    },
    trace_ref: 'trace-ref-1',
    ...overrides,
  }
}

const validContradiction = {
  contradiction_group_id: '33333333-3333-4333-8333-333333333333',
  head: {
    head_key_hash: HASH64,
    head_version: 1,
    label_key: 'invoice.total',
    label_major_version: 1,
    cardinality_key: 'invoice.total::object-ref-1',
    exposure_state: 'contested',
    updated_at: '2026-08-01T00:00:00.000Z',
  },
  assertions: [
    unitFixture('44444444-4444-4444-8444-444444444444'),
    unitFixture('55555555-5555-4555-8555-555555555555'),
  ],
  omitted_assertion_count: 0,
}

const continuation: AtomicSemanticContinuationScope = {
  schema: ATOMIC_SEMANTIC_CONTINUATION_SCOPE_SCHEMA,
  selector: 'historical',
  tenant_id: 'tenant-1',
  user_id: 'user-1',
  workspace_key: 'workspace-1',
  visibility_policy_revision: 'visibility-v1',
  route_revision: 'route-v1',
  normalized_query_hash: 'query-hash-aaaaaaaa',
  current_refs_hash: 'current-refs-aaaaaaaa',
  unit_set_hash: 'unit-set-hash-aaaaaaaa',
  prepared_generation_ref: 'prepared-generation-v1',
  representation_revision: null,
  last_stable_position: 'position-1',
}

const expectedContinuation = {
  selector: continuation.selector,
  tenant_id: continuation.tenant_id,
  user_id: continuation.user_id,
  workspace_key: continuation.workspace_key,
  visibility_policy_revision: continuation.visibility_policy_revision,
  route_revision: continuation.route_revision,
  normalized_query_hash: continuation.normalized_query_hash,
  current_refs_hash: continuation.current_refs_hash,
  unit_set_hash: continuation.unit_set_hash,
  prepared_generation_ref: continuation.prepared_generation_ref,
  representation_revision: continuation.representation_revision,
}

describe('Atomic Unit semantic resolution contracts', () => {
  it('accepts only server-owned requests with the currently proven visibility scopes', () => {
    const request = {
      schema: ATOMIC_SEMANTIC_RESOLUTION_REQUEST_SCHEMA,
      server_owned: true,
      actor: {
        tenant_id: 'tenant-1',
        user_id: 'user-1',
        workspace_key: 'workspace-1',
        visibility_policy_revision: 'visibility-v1',
        source_policy_revision: 'source-policy-v1',
        allowed_visibility_scopes: ['tenant', 'scope'],
        deletion_enforced: true,
        no_ai_usage_enforced: true,
        memory_firewall_enforced: true,
      },
      route: {
        consumer_key: 'chat-context',
        profile_key: 'chat-context-v1',
        capability_id: 'atomic-units.chat-context-tier3',
        capability_version: '1.0.0',
        cohort: 'control',
        route_revision: 'route-v1',
      },
      query: { text: 'private query', normalized_hash: 'query-hash-aaaaaaaa' },
      current_refs: [{ object_ref_id: 'object-ref-1', selection_reason: 'active_thread' }],
      working_context: {
        schema: 'sara.working-context.v1',
        items: [],
        omissions: { total_count: 0, reason_codes: [] },
      },
      effective_selectors: {
        exact: true,
        relationships: false,
        vector: false,
        evidence: 'none',
      },
      bounds: { max_claims: 20, max_chars: 12_000, deadline_ms: 5_000 },
    }

    expect(atomicSemanticResolutionRequestSchema.parse(request)).toMatchObject({
      server_owned: true,
      actor: { allowed_visibility_scopes: ['tenant', 'scope'] },
    })
    expect(() =>
      atomicSemanticResolutionRequestSchema.parse({
        ...request,
        actor: { ...request.actor, allowed_visibility_scopes: ['user_private'] },
      })
    ).toThrow()
    expect(() =>
      atomicSemanticResolutionRequestSchema.parse({ ...request, server_owned: false })
    ).toThrow()
  })

  it('binds every continuation to selector, actor, visibility, route, and data fences', () => {
    expect(atomicSemanticContinuationScopeSchema.parse(continuation)).toEqual(continuation)
    expect(assertAtomicSemanticContinuationScope(continuation, expectedContinuation)).toEqual(
      continuation
    )

    for (const [key, changed] of [
      ['selector', 'vector'],
      ['tenant_id', 'tenant-2'],
      ['user_id', 'user-2'],
      ['workspace_key', 'workspace-2'],
      ['visibility_policy_revision', 'visibility-v2'],
      ['route_revision', 'route-v2'],
      ['normalized_query_hash', 'query-hash-bbbbbbbb'],
      ['current_refs_hash', 'current-refs-bbbbbbbb'],
      ['unit_set_hash', 'unit-set-hash-bbbbbbbb'],
      ['prepared_generation_ref', 'prepared-generation-v2'],
      ['representation_revision', 'representation-v2'],
    ] as const) {
      expect(() =>
        assertAtomicSemanticContinuationScope(continuation, {
          ...expectedContinuation,
          [key]: changed,
        })
      ).toThrow(AtomicSemanticContinuationMismatchError)
    }
  })

  it('keeps omissions and continuations selector-specific and internally consistent', () => {
    const result = {
      schema: ATOMIC_SEMANTIC_RESOLUTION_RESULT_SCHEMA,
      status: 'partial',
      working_context: emptyWorkingContext,
      semantic_claims: [],
      contradictions: [],
      coverage: {
        current: {
          status: 'complete',
          examined_count: 2,
          eligible_count: 2,
          returned_count: 2,
          limitations: [],
        },
        historical: {
          status: 'partial',
          examined_count: 20,
          eligible_count: 20,
          returned_count: 10,
          limitations: ['BOUND_REACHED'],
        },
        relationships: {
          status: 'disabled',
          examined_count: 0,
          eligible_count: 0,
          returned_count: 0,
          limitations: [],
        },
        vector: {
          status: 'disabled',
          examined_count: 0,
          eligible_count: 0,
          returned_count: 0,
          limitations: [],
        },
        evidence: {
          status: 'disabled',
          examined_count: 0,
          eligible_count: 0,
          returned_count: 0,
          limitations: [],
        },
      },
      omissions: [
        {
          selector: 'historical',
          reason_code: 'BOUND_REACHED',
          count: 10,
          resumable: true,
          continuation_ref: 'opaque-history-continuation',
        },
      ],
      continuations: { historical: 'opaque-history-continuation' },
      fences: {
        route_revision: 'route-v1',
        visibility_policy_revision: 'visibility-v1',
        unit_set_hash: 'unit-set-hash-aaaaaaaa',
        prepared_generation_ref: 'prepared-generation-v1',
        representation_revision: null,
      },
      trace_ref: 'trace-ref-1',
    }

    expect(atomicSemanticResolutionResultSchema.parse(result)).toMatchObject({
      continuations: { historical: 'opaque-history-continuation' },
    })
    expect(() =>
      atomicSemanticResolutionResultSchema.parse({
        ...result,
        omissions: [{ ...result.omissions[0], continuation_ref: null }],
      })
    ).toThrow(/Only resumable omissions/)
  })

  it('carries a resolved semantic claim, a contradiction, and non-empty working context (design doc section 6.5)', () => {
    const workingContext = {
      schema: 'sara.working-context.v1',
      items: [
        {
          item_id: 'item-1',
          kind: 'recent_message',
          content: 'Customer asked about the invoice total.',
          runtime_ref: 'thread-1',
          observed_at: '2026-08-01T00:00:00.000Z',
          instruction_authority: false,
        },
      ],
      omissions: { total_count: 0, reason_codes: [] },
    }

    const result = baseResult({
      working_context: workingContext,
      semantic_claims: [validClaim],
      contradictions: [validContradiction],
    })

    const parsed = atomicSemanticResolutionResultSchema.parse(result)
    // No non-null assertions needed: all three fields are required by the schema, so the inferred
    // type is already non-optional. (An earlier revision of this file carried `!` here plus a
    // comment saying the test below asserts the schema accepts them missing -- both were left over
    // from the abandoned `optional()` design and described the opposite of what ships.)
    expect(parsed.working_context.items).toHaveLength(1)
    expect(parsed.semantic_claims).toHaveLength(1)
    expect(parsed.semantic_claims[0]).toMatchObject({ claim_id: 'claim-1', unit_ref: 'unit-1' })
    expect(parsed.contradictions).toHaveLength(1)
    expect(parsed.contradictions[0]).toMatchObject({
      contradiction_group_id: '33333333-3333-4333-8333-333333333333',
    })
  })

  it('requires working_context, semantic_claims, and contradictions so a result cannot silently omit content', () => {
    // These three are REQUIRED, matching design doc section 6.5. An earlier revision of this change
    // made them optional to avoid breaking `AtomicUnitSemanticResolutionFacade.resolve()`, which
    // parses a result it assembles. That was reversed deliberately: an optional content field leaves
    // a consumer unable to distinguish "resolution ran and found no claims" from "this producer
    // cannot express claims at all" -- which is the omission this amendment exists to remove. The
    // facade now emits all three, with empty collections where it has no content yet.
    const result = baseResult()
    for (const key of ['working_context', 'semantic_claims', 'contradictions'] as const) {
      const withoutField = { ...result }
      delete (withoutField as Record<string, unknown>)[key]
      expect(() => atomicSemanticResolutionResultSchema.parse(withoutField)).toThrow()
    }

    // An empty array/bundle is also a valid, present value.
    expect(atomicSemanticResolutionResultSchema.parse(result)).toMatchObject({
      working_context: emptyWorkingContext,
      semantic_claims: [],
      contradictions: [],
    })
  })

  // The claim-level unknown-field check exists below, but nothing asserted it at the RESULT level.
  // That is the level a producer actually assembles and `.parse()`es -- the C5 facade's `resolve()`
  // does exactly this and converts a failure into `AtomicUnitSemanticResolutionContractError` --
  // so an unknown key smuggled alongside the contracted
  // content fields -- a second content channel bypassing the amendment, or a stale field name from a
  // producer written against an older shape -- must fail hard rather than be stripped and ignored.
  it('rejects an unknown field on the result itself rather than silently dropping it', () => {
    const result = baseResult()

    expect(() =>
      atomicSemanticResolutionResultSchema.parse({ ...result, extra_field: 'nope' })
    ).toThrow()

    // Specifically including a plausible-looking content field that is NOT in the contract: the
    // amendment named exactly three (working_context, semantic_claims, contradictions), and a
    // fourth must not enter through the side door.
    expect(() =>
      atomicSemanticResolutionResultSchema.parse({
        ...result,
        semantic_units: [{ unit_id: 'unit-1' }],
      })
    ).toThrow()

    // And a content field with the right name but the wrong shape fails just as hard -- 'strict'
    // rejects unknown keys, the field schemas reject wrong ones.
    expect(() =>
      atomicSemanticResolutionResultSchema.parse({
        ...result,
        semantic_claims: [{ claim_id: 'c' }],
      })
    ).toThrow()
  })

  it('validates a semantic claim against the design doc section 6.4 shape and rejects unknown fields', () => {
    expect(atomicSemanticClaimSchema.parse(validClaim)).toMatchObject({
      claim_id: 'claim-1',
      derivation_type: 'stored_assertion',
      instruction_authority: false,
    })

    // instruction_authority is a fixed `false` literal, matching every other trust-labelled item in
    // this contract file (working-context items use the same literal).
    expect(() =>
      atomicSemanticClaimSchema.parse({ ...validClaim, instruction_authority: true })
    ).toThrow()

    // .strict() rejects an unknown field, consistent with every other schema in this file.
    expect(() => atomicSemanticClaimSchema.parse({ ...validClaim, extra_field: 'nope' })).toThrow()

    // unit_ref is nullable: a virtual-canonical claim (design doc section 6.4) retains
    // `unit_ref: null` rather than being forced into a stored Unit reference.
    expect(atomicSemanticClaimSchema.parse({ ...validClaim, unit_ref: null })).toMatchObject({
      unit_ref: null,
    })
  })

  it('reuses the existing Atomic Context contradiction shape rather than a redeclared lookalike', () => {
    expect(atomicSemanticResolutionContradictionSchema.parse(validContradiction)).toMatchObject({
      contradiction_group_id: '33333333-3333-4333-8333-333333333333',
      omitted_assertion_count: 0,
    })
    // The reused shape still enforces its own frozen invariant: at least two assertions per
    // contradiction group.
    expect(() =>
      atomicSemanticResolutionContradictionSchema.parse({
        ...validContradiction,
        assertions: [validContradiction.assertions[0]],
      })
    ).toThrow()
  })
})
