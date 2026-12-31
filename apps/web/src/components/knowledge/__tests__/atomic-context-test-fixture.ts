import type { AtomicContextResponse, AtomicContextResponseV2 } from '@/lib/api/atomic-context'

const id = (value: number) => `10000000-0000-4000-8000-${String(value).padStart(12, '0')}`
const hash = (value: string) => value.repeat(64).slice(0, 64)

export function atomicContextFixture(
  overrides: Partial<AtomicContextResponse> = {}
): AtomicContextResponse {
  const subject = {
    object_ref_id: id(1),
    object_type: 'initiative',
    object_id: 'private-subject-id-not-for-display',
  }
  const evidence = {
    ...subject,
    role: 'assertion_support',
    source_version: '7',
    source_hash: hash('a'),
    address_hash: hash('b'),
    observed_at: '2026-07-13T08:00:00.000Z',
    locator_type: 'text_span',
    visibility_scope: 'tenant',
    trust_tier: 'tenant_internal',
  }
  const assertion = {
    unit_id: id(2),
    unit_type: 'assertion',
    label_key: 'initiative.current_status',
    label_schema_version: 1,
    value_type: 'string',
    value: 'Vendor review is in progress',
    qualifier_schema_version: 1,
    qualifiers: {},
    observed_at: '2026-07-13T08:00:00.000Z',
    assessment: {
      assessment_id: id(3),
      support_state: 'supported',
      confirmation_state: 'unconfirmed',
      authority_class: 'source_explicit',
      confidence_kind: 'typed_exact',
      limitations: [],
      assessed_at: '2026-07-13T08:01:00.000Z',
    },
    lineage: {
      semantic_fingerprint: hash('c'),
      canonical_meaning_hash: hash('d'),
      source_set_hash: hash('e'),
      evidence_set_hash: hash('f'),
      origin_kind: 'prepared_candidate',
      origin_ref: id(4),
      creation_operation_id: id(5),
      sources: [evidence],
      evidence_refs: [evidence],
    },
  }
  const head = {
    head_key_hash: hash('1'),
    head_version: 1,
    label_key: assertion.label_key,
    label_major_version: 1,
    cardinality_key: 'current',
    exposure_state: 'active' as const,
    updated_at: '2026-07-13T08:02:00.000Z',
  }
  const requirement = {
    profile_key: 'initiative.context.v1',
    lane_id: 'prepared.atomic_units',
    lane_variant: 'initiative',
    lane_version: '1.0.0',
    generation_number: 7,
    state: 'completed',
    freshness_status: 'current' as const,
    readiness_status: 'ready' as const,
    policy_status: 'allowed',
    source_current: true,
    output_fingerprint: hash('2'),
    evaluated_at: '2026-07-13T08:03:00.000Z',
    satisfied_at: '2026-07-13T08:03:00.000Z',
  }

  return {
    schema: 'sara.atomic-context-result.v1',
    status: 'success',
    subject_refs: [subject],
    units: [{ head, assertion }],
    contradictions: [],
    coverage: {
      status: 'complete',
      scanned_head_count: 1,
      returned_head_count: 1,
      current_unit_count: 1,
      contradiction_count: 0,
      evidence_ref_count: 1,
      omitted_head_count: 0,
      omitted_assertion_count: 0,
      continuation_available: false,
      scan_bound_reached: false,
      prepared_requirements: [requirement],
      missing_sources: [],
      limitations: [],
    },
    freshness: {
      state: 'current',
      basis: 'source_version_and_prepared_generation',
      latest_head_updated_at: '2026-07-13T08:02:00.000Z',
      oldest_source_observed_at: '2026-07-13T08:00:00.000Z',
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
    },
    omitted_count: 0,
    continuation_ref: null,
    unit_set_hash: hash('3'),
    prepared_generation: {
      state: 'current',
      generation_ref: hash('4'),
      latest_generation_number: 7,
      requirements: [requirement],
      omitted_count: 0,
    },
    limitations: [],
    ...overrides,
  }
}

/**
 * The v2 envelope, which is what `GET /api/atomic-context/{objectRefId}` actually returns on
 * origin/dev. Built by reshaping the v1 fixture so the two cannot drift apart: units and
 * contradictions move under `current`, and v2's timeline plus its extra counters are added.
 */
export function atomicContextV2Fixture(
  overrides: Partial<AtomicContextResponseV2> = {}
): AtomicContextResponseV2 {
  const v1 = atomicContextFixture()
  const { units, contradictions, coverage, omissions, ...rest } = v1
  const event = {
    event_id: id(6),
    event_type: 'historical_assertion' as const,
    observed_at: '2026-07-12T08:00:00.000Z',
    assertion: {
      ...units[0].assertion,
      unit_id: id(7),
      value: 'Vendor review was scheduled',
    },
  }

  return {
    ...rest,
    schema: 'sara.atomic-context-result.v2',
    current: { units, contradictions },
    events: [event],
    coverage: {
      ...coverage,
      historical_event_count: 1,
      scanned_event_count: 1,
      omitted_event_count: 0,
    },
    omissions: { ...omissions, historical_event_count: 0 },
    events_continuation_ref: null,
    ...overrides,
  }
}
