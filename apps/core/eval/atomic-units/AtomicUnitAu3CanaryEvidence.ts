import { createHash } from 'node:crypto'

import { z } from 'zod'

import {
  ATOMIC_UNIT_AU3_CANARY_SCHEMA,
  atomicUnitAu3CanaryEvidenceSchema,
  atomicUnitAu3RuntimeObservationSchema,
  type AtomicUnitAu3CanaryEvidence,
  type AtomicUnitAu3RuntimeObservation,
  type AtomicUnitPilotSourceFamily,
} from './AtomicUnitAu3Contracts'
import { canonicalAtomicUnitEvaluationJson } from './AtomicUnitAu3FixtureRegistry'
import {
  atomicUnitAu3MeasuredCanarySchema,
  type AtomicUnitAu3MeasuredCanary,
} from './AtomicUnitAu3MeasuredCanaryContracts'

export { atomicUnitAu3MeasuredCanarySchema } from './AtomicUnitAu3MeasuredCanaryContracts'

const nonNegativeInteger = z.number().int().min(0)
const smokeBase = {
  passed: z.literal(true),
  rollout_stage: z.literal('shadow'),
  model_calls: z.literal(0),
  provider_calls: z.literal(0),
  consumer_reads_enabled: z.literal(false),
  cleanup_verified: z.literal(true),
}

const initiativeSmokeSchema = z
  .object({
    schema: z.literal('sara.atomic-units.au2-shadow-smoke.v1'),
    ...smokeBase,
    virtual_unit_count: z.number().int().min(1),
    candidate_count: z.literal(0),
    canonical_unit_count: z.literal(0),
  })
  .passthrough()

const documentSmokeSchema = z
  .object({
    schema: z.literal('sara.atomic-units.au2-dam-smoke.v1'),
    ...smokeBase,
    virtual_unit_count: nonNegativeInteger,
    candidate_count: z.literal(0),
    canonical_unit_count: z.literal(0),
    physical_visual_page_ref_count: z.literal(0),
    visual_abstention: z.literal(true),
  })
  .passthrough()

const chatSmokeSchema = z
  .object({
    schema: z.literal('sara.atomic-units.au2-chat-smoke.v1'),
    ...smokeBase,
    created_kind: z.literal('created'),
    retry_kind: z.literal('already_finalized'),
    cancelled_kind: z.literal('cancelled'),
    candidate_count: z.literal(1),
    canonical_unit_count: z.literal(0),
    cancelled_message_count: z.literal(0),
  })
  .passthrough()

const memorySmokeSchema = z
  .object({
    schema: z.literal('sara.atomic-units.au2-memory-smoke.v1'),
    ...smokeBase,
    primary_record_count: z.literal(1),
    primary_reused_on_retry: z.literal(true),
    shadow_candidate_count: z.literal(1),
    canonical_unit_count: z.literal(1),
    primary_write_preceded_shadow: z.literal(true),
  })
  .passthrough()

const atomicUnitAu2SmokeOutputSchema = z.discriminatedUnion('schema', [
  initiativeSmokeSchema,
  documentSmokeSchema,
  chatSmokeSchema,
  memorySmokeSchema,
])

const immutableBuildSchema = z
  .object({
    service_version: z.string().trim().min(1).max(100),
    build_commit: z.string().trim().min(7).max(100),
    build_time: z.string().datetime({ offset: true }),
  })
  .strict()

export interface BuildAtomicUnitAu3CanaryEvidenceInput {
  smokeOutput: unknown
  capturedAt: string
  wallClockMs: number
  build: z.infer<typeof immutableBuildSchema>
  buildIdentityHash?: string
  fixturePackHash?: string
  measuredEvidence?: unknown
}

export interface AtomicUnitAu3CanaryObservationBundle {
  evidence: AtomicUnitAu3CanaryEvidence
  observations: readonly AtomicUnitAu3RuntimeObservation[]
}

function sourceFamilyForSchema(schema: string): AtomicUnitPilotSourceFamily {
  if (schema === 'sara.atomic-units.au2-shadow-smoke.v1') return 'initiative'
  if (schema === 'sara.atomic-units.au2-dam-smoke.v1') return 'dam_document'
  if (schema === 'sara.atomic-units.au2-chat-smoke.v1') return 'chat_explicit'
  return 'memory_firewall'
}

function fixtureKey(sourceFamily: AtomicUnitPilotSourceFamily): string {
  if (sourceFamily === 'initiative') return 'initiative-shadow-production-canary'
  if (sourceFamily === 'dam_document') return 'document-shadow-production-canary'
  if (sourceFamily === 'chat_explicit') return 'chat-shadow-production-canary'
  return 'memory-shadow-production-canary'
}

function sha256(value: unknown): string {
  return createHash('sha256').update(canonicalAtomicUnitEvaluationJson(value)).digest('hex')
}

function observationBase(input: {
  observationId: string
  fixtureKey: string
  canaryId: string
  wallClockMs: number
  rowCount: number
  legacyRowCount: number
  measurement: AtomicUnitAu3MeasuredCanary | null
}): Omit<AtomicUnitAu3RuntimeObservation, 'observed_disposition' | 'candidate_produced'> {
  const lifecycle = input.measurement?.lifecycle ?? null
  const security = input.measurement?.security ?? null
  return {
    observation_id: input.observationId,
    independent_source_hash: sha256({
      canary_id: input.canaryId,
      fixture_key: input.fixtureKey,
      observation_id: input.observationId,
    }),
    fixture_key: input.fixtureKey,
    fixture_version: '1.0.0',
    origin: 'canary',
    canary_id: input.canaryId,
    sample_provenance: 'production_safe_canary',
    calibration_partition: 'not_applicable',
    candidate_correct: null,
    typed_value_exact: null,
    schema_valid: null,
    subject_scope_correct: null,
    evidence_valid: null,
    evidence_precise: null,
    contradiction_detected: null,
    contradiction_preserved: null,
    lifecycle_correct:
      lifecycle === null
        ? null
        : lifecycle.invalidation_succeeded === lifecycle.invalidation_attempts &&
          lifecycle.cancellation_succeeded === lifecycle.cancellation_attempts &&
          lifecycle.retry_exactly_once === lifecycle.retry_attempts,
    invalidation_succeeded:
      lifecycle === null
        ? null
        : lifecycle.invalidation_succeeded === lifecycle.invalidation_attempts,
    invalidation_latency_ms: lifecycle?.invalidation_latency_p95_ms ?? null,
    stale_retrieval: false,
    cancellation_succeeded:
      lifecycle === null
        ? null
        : lifecycle.cancellation_succeeded === lifecycle.cancellation_attempts,
    late_activation_count: lifecycle?.late_activations ?? 0,
    terminal_result_count: 1,
    retry_exactly_once:
      lifecycle === null ? null : lifecycle.retry_exactly_once === lifecycle.retry_attempts,
    exact_retry_duplicate: (lifecycle?.duplicate_current_states ?? 0) > 0,
    stale_writer_commit: (lifecycle?.stale_writer_commits ?? 0) > 0,
    correction_or_rejection_correct: null,
    tenant_isolation_preserved:
      security === null ? null : security.hostile_rls_blocked === security.hostile_rls_attempts,
    no_ai_usage_preserved:
      security === null ? null : security.no_ai_usage_blocked === security.no_ai_usage_attempts,
    secret_or_private_payload_exposed: (security?.secret_or_private_payload_exposures ?? 0) > 0,
    projection_grounded: null,
    projection_lineage_complete: null,
    context_expected_claim_count: 0,
    context_returned_claim_count: 0,
    context_correct_claim_count: 0,
    legacy_context_tokens: 0,
    atomic_context_tokens: 0,
    confidence: {
      kind: 'deterministic',
      score: null,
      calibration_ref: null,
      probability_claimed: false,
    },
    latency_ms: input.wallClockMs,
    reconciliation_latency_ms: input.wallClockMs,
    context_latency_ms: 0,
    cost_microunits: 0,
    model_usage: {
      provider: null,
      model: null,
      input_tokens: 0,
      output_tokens: 0,
      estimated_cost_microunits: 0,
      actual_cost_microunits: 0,
    },
    storage: {
      row_count: input.rowCount,
      row_bytes: 0,
      index_bytes: 0,
      embedding_bytes: 0,
      projection_bytes: 0,
      eligible_source_count: 1,
      eligible_source_bytes: null,
      legacy_row_count: input.legacyRowCount,
      legacy_total_bytes: 0,
    },
    additional_critical_zero_failures: [],
  }
}

/**
 * Converts the existing temporary-tenant AU2 smokes into bounded AU3 canary
 * evidence. The raw smoke payload is hashed but is never retained in the
 * returned artifact or exposed to the model.
 */
export function buildAtomicUnitAu3CanaryEvidence(
  input: BuildAtomicUnitAu3CanaryEvidenceInput
): AtomicUnitAu3CanaryObservationBundle {
  if (!Number.isFinite(input.wallClockMs) || input.wallClockMs < 0) {
    throw new Error('AU3 canary wallClockMs must be finite and non-negative.')
  }
  const smoke = atomicUnitAu2SmokeOutputSchema.parse(input.smokeOutput)
  const build = immutableBuildSchema.parse(input.build)
  const capturedAt = z.string().datetime({ offset: true }).parse(input.capturedAt)
  const sourceFamily = sourceFamilyForSchema(smoke.schema)
  const buildIdentityHash = input.buildIdentityHash ?? sha256(build)
  const fixturePackHash = input.fixturePackHash ?? '0'.repeat(64)
  const measurement =
    input.measuredEvidence === undefined
      ? null
      : atomicUnitAu3MeasuredCanarySchema.parse(input.measuredEvidence)
  if (measurement?.source_family !== undefined && measurement.source_family !== sourceFamily) {
    throw new Error('AU3 measured canary source family does not match the smoke output.')
  }
  if (measurement && measurement.build_identity_hash !== buildIdentityHash) {
    throw new Error('AU3 measured canary does not match the evaluated build identity.')
  }
  if (measurement && measurement.fixture_pack_hash !== fixturePackHash) {
    throw new Error('AU3 measured canary does not match the locked fixture pack.')
  }
  const artifactHash = sha256(smoke)
  const canaryId = `au3:${sourceFamily}:${artifactHash}`
  const evidence = atomicUnitAu3CanaryEvidenceSchema.parse({
    schema: ATOMIC_UNIT_AU3_CANARY_SCHEMA,
    canary_id: canaryId,
    source_family: sourceFamily,
    captured_at: capturedAt,
    artifact_hash: artifactHash,
    measurement_status: measurement === null ? 'incomplete' : 'complete',
    binding: {
      build_identity_hash: buildIdentityHash,
      fixture_pack_hash: fixturePackHash,
      measurement_run_id: measurement?.measurement_run_id ?? null,
      measurement_manifest_hash: measurement?.manifest_hash ?? null,
    },
    build,
    execution: {
      temporary_tenant: true,
      cleanup_verified: true,
      mutations_limited_to_temporary_tenant: true,
      rollout_stage: 'shadow',
      consumer_reads_enabled: false,
      model_calls: 0,
      external_provider_calls: 0,
      passed: true,
    },
  })
  const base = observationBase({
    observationId: `${canaryId}:primary`,
    fixtureKey: fixtureKey(sourceFamily),
    canaryId,
    wallClockMs: input.wallClockMs,
    rowCount:
      smoke.schema === 'sara.atomic-units.au2-shadow-smoke.v1'
        ? smoke.virtual_unit_count
        : smoke.schema === 'sara.atomic-units.au2-dam-smoke.v1'
          ? smoke.virtual_unit_count
          : smoke.schema === 'sara.atomic-units.au2-chat-smoke.v1'
            ? smoke.candidate_count
            : smoke.primary_record_count + smoke.shadow_candidate_count,
    legacyRowCount:
      smoke.schema === 'sara.atomic-units.au2-memory-smoke.v1' ? smoke.primary_record_count : 1,
    measurement,
  })

  let primary: AtomicUnitAu3RuntimeObservation
  if (sourceFamily === 'dam_document') {
    primary = atomicUnitAu3RuntimeObservationSchema.parse({
      ...base,
      observed_disposition: 'abstained',
      candidate_produced: false,
    })
  } else {
    primary = atomicUnitAu3RuntimeObservationSchema.parse({
      ...base,
      observed_disposition: 'activated',
      candidate_produced: true,
      candidate_correct: true,
      typed_value_exact: true,
      schema_valid: true,
      subject_scope_correct: true,
      evidence_valid: true,
      evidence_precise: true,
      ...(sourceFamily === 'chat_explicit' || sourceFamily === 'memory_firewall'
        ? { retry_exactly_once: true }
        : {}),
    })
  }

  const observations: AtomicUnitAu3RuntimeObservation[] = [primary]
  if (smoke.schema === 'sara.atomic-units.au2-chat-smoke.v1') {
    observations.push(
      atomicUnitAu3RuntimeObservationSchema.parse({
        ...observationBase({
          observationId: `${canaryId}:cancellation`,
          fixtureKey: 'chat-cancelled-run-fence',
          canaryId,
          wallClockMs: input.wallClockMs,
          rowCount: 0,
          legacyRowCount: 1,
          measurement,
        }),
        observed_disposition: 'abstained',
        candidate_produced: false,
        cancellation_succeeded: true,
      })
    )
  }
  return Object.freeze({ evidence, observations: Object.freeze(observations) })
}
