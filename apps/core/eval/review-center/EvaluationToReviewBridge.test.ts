import { describe, expect, it, vi } from 'vitest'

import { RepresentativeEvidenceCollectionService } from '../atomic-units/RepresentativeEvidenceCollectionService'
import {
  exportRepresentativeAdjudicationV2,
  signedRepresentativeDispositionSchemaV2,
  type RepresentativeJudgeBundleV2,
  type RepresentativeProducerBundleV2,
} from '../../src/services/atomic-units/promotion/RepresentativeEvidenceAdjudicationV2'
import type { RepresentativeReviewPolicy } from '../../src/services/atomic-units/promotion/RepresentativeEvidenceAdjudicationContracts'
import {
  hashRepresentativeEvidence,
  representativeSourceSnapshotSetHashV2,
  type RepresentativeCollectionRequestV2,
  type RepresentativeSourceSnapshotV2,
} from '../../src/services/atomic-units/promotion/RepresentativeEvidenceContracts'
import { loadVerifiedRepresentativeEvidencePackBindings } from '../atomic-units/RepresentativeEvidencePackBinding'
import { BoundedSemanticRepresentativeRedactor } from '../atomic-units/RepresentativeEvidenceSourceAdapters'
import {
  representativeAu3Observation,
  representativeTestHash,
  representativeTestReviewProtocol,
} from '../atomic-units/RepresentativeEvidenceTestFixtures'
import {
  TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_SCHEMA,
  type ToolBrokerRepresentativeSuiteReport,
} from '../../src/toolbroker/rollout/ToolBrokerRepresentativeSuite'
import type {
  EvaluationReviewMaterialization,
  EvaluationReviewProgressUpdate,
  FinalizedHumanReviewDecision,
  ImmutableEvaluationArtifactEnvelope,
} from '../../src/services/review-center/observations/EvaluationReviewBridgeContracts'
import {
  EvaluationReviewBridgeError,
  EvaluationReviewMaterializer,
  RepresentativeV2BlindPacketReviewAdapter,
  ToolBrokerM13AmbiguousDiffReviewAdapter,
  buildEvaluationReviewMaterialization,
  mapFinalizedRepresentativeV2Decisions,
  mapFinalizedToolBrokerM13Decisions,
  type EvaluationReviewMaterializationFence,
  type EvaluationReviewMaterializationStore,
  type ToolBrokerM13RepresentativeReportVerifier,
} from '../../src/services/review-center/observations/EvaluationToReviewBridge'
import {
  AU3_REVIEW_OBSERVATION_FORM_SCHEMA,
  M11_IDENTITY_REVIEW_OBSERVATION_FORM_SCHEMA,
  M11_MEMORY_REVIEW_OBSERVATION_FORM_SCHEMA,
  representativeObservationFormSchema,
  representativeV2FinalizationAvailability,
  type RepresentativeObservationForm,
  type RepresentativeObservationFormRef,
} from '../../src/services/review-center/observations/RepresentativeObservationForms'

const tenantId = '11111111-1111-4111-8111-111111111111'
const workspaceId = '22222222-2222-4222-8222-222222222222'
const userId = '33333333-3333-4333-8333-333333333333'
const buildIdentityHash = representativeTestHash('review-bridge-v2-build')

function snapshot(input: {
  sourceRefId: string
  sourceHash: string
  payload: unknown
}): RepresentativeSourceSnapshotV2 {
  return {
    origin: 'live_source_snapshot',
    synthetic: false,
    source_ref_id: input.sourceRefId,
    tenant_id: tenantId,
    owner_user_id: userId,
    source_kind: 'chat_message',
    source_version: 1,
    source_hash: input.sourceHash,
    visibility_scope: 'scope',
    no_ai_usage: false,
    deleted_at: null,
    captured_at: '2026-07-15T08:00:00.000Z',
    source_adapter: {
      adapter_id: 'canonical-chat-message',
      adapter_version: '1.0.0',
      authority: 'canonical_record',
      object_type: 'chat_message',
      payload_schema: 'sara.atomic-unit.canonical-review-source.v1',
    },
    payload: input.payload,
  }
}

async function representativeV2Fixture() {
  const packBindings = await loadVerifiedRepresentativeEvidencePackBindings()
  const assignments = [...packBindings.assignments.values()]
  const au3Fixture = assignments.find((item) => item.lane === 'au3')
  const m11Fixture = assignments.find((item) => item.lane === 'm11_memory')
  if (!au3Fixture || !m11Fixture) throw new Error('Locked representative fixtures are missing.')

  const sources = [
    {
      sourceRefId: '44444444-4444-4444-8444-444444444444',
      sourceHash: representativeTestHash('review-bridge-au3-source'),
      payload: { role: 'user', content: 'Ordinary independently reviewed project context.' },
      fixture: au3Fixture,
    },
    {
      sourceRefId: '55555555-5555-4555-8555-555555555555',
      sourceHash: representativeTestHash('review-bridge-m11-source'),
      payload: { memory_type: 'preference', memory_text: 'Ordinary reviewed preference.' },
      fixture: m11Fixture,
    },
  ] as const
  const request: RepresentativeCollectionRequestV2 = {
    schema: 'sara.atomic-unit.representative-collection-request.v2',
    collection_id: 'review-bridge-v2-collection',
    tenant_id: tenantId,
    user_id: userId,
    captured_at: '2026-07-15T08:00:00.000Z',
    split: {
      split_id: 'review-bridge-held-out',
      partition: 'held_out',
      seed: 'review-bridge-held-out-seed',
      frozen_at: '2026-07-15T07:00:00.000Z',
      used_for_model_or_prompt_selection: false,
    },
    build: {
      service_version: 'test-build',
      build_commit: '1234567890abcdef',
      build_time: '2026-07-15T07:30:00.000Z',
      build_dirty: false,
      build_identity_hash: buildIdentityHash,
    },
    request_provenance: {
      request_profile_id: 'review-bridge-held-out-v1',
      request_profile_hash: representativeTestHash('review-bridge-request-profile'),
      locale: 'en',
    },
    pack_binding: packBindings.binding,
    entries: sources.map((source) => ({
      source_ref_id: source.sourceRefId,
      expected_source_hash: source.sourceHash,
      lane: source.fixture.lane,
      fixture_key: source.fixture.fixture_key,
      fixture_version: source.fixture.fixture_version,
      fixture_hash: source.fixture.fixture_hash,
      critical: source.fixture.critical,
      high_stakes: source.fixture.critical,
    })),
  }
  const collected = await new RepresentativeEvidenceCollectionService(
    {
      read: async () =>
        sources.map((source) =>
          snapshot({
            sourceRefId: source.sourceRefId,
            sourceHash: source.sourceHash,
            payload: source.payload,
          })
        ),
    },
    new BoundedSemanticRepresentativeRedactor(),
    packBindings
  ).collect(request)
  const au3Entry = collected.manifest.entries.find((item) => item.lane === 'au3')
  const m11Entry = collected.manifest.entries.find((item) => item.lane === 'm11_memory')
  if (!au3Entry || !m11Entry) throw new Error('Collected representative entries are missing.')

  const producer: RepresentativeProducerBundleV2 = {
    schema: 'sara.atomic-unit.representative-producer-bundle.v2',
    manifest_hash: collected.manifest_hash,
    producer: {
      producer_id: 'hidden-producer-id',
      producer_identity_hash: representativeTestHash('hidden-producer-identity'),
      producer_version: '1.0.0',
      build_identity_hash: buildIdentityHash,
      prompt_hash: representativeTestHash('hidden-producer-prompt'),
      provider: 'hidden-provider',
      model: 'hidden-producer-model',
      model_version: 'secret-version',
      decoding_settings_hash: representativeTestHash('hidden-producer-decoding'),
    },
    results: [
      {
        lane: 'au3',
        entry_id: au3Entry.entry_id,
        status: 'observed',
        observation: representativeAu3Observation({
          sourceHash: au3Entry.source_hash,
          observationId: 'review-bridge-au3-observation',
          fixtureKey: au3Entry.fixture_binding.fixture_key,
          fixtureVersion: au3Entry.fixture_binding.fixture_version,
        }),
      },
      {
        lane: 'm11_memory',
        entry_id: m11Entry.entry_id,
        status: 'observed',
        observation: {
          observation_id: 'review-bridge-m11-observation',
          independent_source_hash: m11Entry.source_hash,
          source_class: 'evidence_backed',
          kind: 'memory',
          expected_promotable: true,
          promoted: true,
          contradicted_at_promotion: false,
          stale_memory_hit: false,
          reuse_eligible: true,
          reused: true,
          reuse_won: true,
          confidence: { kind: 'ranking_only', score: 0.9, calibration_ref: null },
        },
      },
    ],
  }
  const judge: RepresentativeJudgeBundleV2 = {
    schema: 'sara.atomic-unit.representative-judge-bundle.v2',
    manifest_hash: collected.manifest_hash,
    judge: {
      judge_id: 'hidden-judge-id',
      judge_identity_hash: representativeTestHash('hidden-judge-identity'),
      judge_version: '1.0.0',
      build_identity_hash: buildIdentityHash,
      prompt_hash: representativeTestHash('hidden-judge-prompt'),
      provider: 'hidden-judge-provider',
      model: 'hidden-judge-model',
      model_version: 'secret-version',
      decoding_settings_hash: representativeTestHash('hidden-judge-decoding'),
      independent_from_producer: true,
    },
    results: producer.results.map((result) => ({
      entry_id: result.entry_id,
      status: 'observed' as const,
      producer_result_hash: hashRepresentativeEvidence(result),
      verdict: 'agree' as const,
      reason_codes: ['hidden-prior-result'],
      error_code: null,
    })),
  }
  const reviewProtocol = representativeTestReviewProtocol('blind_human')
  const modelIdentityHash = (value: {
    provider: string
    model: string
    model_version: string
    decoding_settings_hash: string
  }) =>
    hashRepresentativeEvidence({
      provider: value.provider,
      model: value.model,
      model_version: value.model_version,
      decoding_settings_hash: value.decoding_settings_hash,
    })
  const evaluationIdentity = {
    tenant_scope_hash: collected.manifest.tenant_scope_hash,
    build_identity_hash: buildIdentityHash,
    au3_pack_hash: packBindings.binding.au3.pack_hash,
    m11_pack_hash: packBindings.binding.m11.pack_hash,
    adjudication_method: 'blind_human' as const,
    review_protocol_hash: hashRepresentativeEvidence(reviewProtocol),
    producer_bundle_hash: hashRepresentativeEvidence(producer),
    producer_prompt_hash: producer.producer.prompt_hash,
    producer_model_identity_hash: modelIdentityHash(producer.producer),
    judge_bundle_hash: hashRepresentativeEvidence(judge),
    judge_prompt_hash: judge.judge.prompt_hash,
    judge_model_identity_hash: modelIdentityHash(judge.judge),
    source_snapshot_hash: representativeSourceSnapshotSetHashV2(collected.manifest),
    request_profile_hash: collected.manifest.request_provenance.request_profile_hash,
    request_hash: collected.manifest.request_provenance.request_hash,
    manifest_hash: collected.manifest_hash,
  }
  const reviewPolicy: RepresentativeReviewPolicy = {
    schema: 'sara.atomic-unit.representative-review-policy.v1',
    policy_id: 'review-bridge-policy',
    policy_version: '1.0.0',
    tenant_scope_hash: collected.manifest.tenant_scope_hash,
    audit_seed_hash: representativeTestHash('review-bridge-audit-seed'),
    random_audit_sample_size: 2,
    trusted_reviewer_registry_hash: representativeTestHash('review-bridge-reviewers'),
    adjudication_method: 'blind_human',
    review_protocol_hash: hashRepresentativeEvidence(reviewProtocol),
    review_protocol: reviewProtocol,
    evaluation_identity: evaluationIdentity,
  }
  const packets = exportRepresentativeAdjudicationV2({
    manifest: collected.manifest,
    producer,
    judge,
    reviewPolicy,
  })
  return { packets, producer, reviewPolicy }
}

function representativeEnvelope(
  reviewerPacket: Awaited<ReturnType<typeof representativeV2Fixture>>['packets']['reviewer_packet']
): ImmutableEvaluationArtifactEnvelope {
  return {
    tenantId,
    workspaceId,
    artifactId: 'artifact:representative-review-packet',
    artifactSchema: reviewerPacket.schema,
    artifactHash: reviewerPacket.reviewer_packet_hash,
    capturedAt: '2026-07-15T08:00:00.000Z',
    payload: reviewerPacket,
  }
}

function toolBrokerReport(diffCount = 2): ToolBrokerRepresentativeSuiteReport {
  const ambiguousDiffs = Array.from({ length: diffCount }, (_, index) => ({
    diff_key: `ambiguous-diff-${index + 1}`,
    window_key: index % 2 === 0 ? 'window-1' : 'window-2',
    artifact_ref: `artifact:ambiguous-diff-${index + 1}`,
    artifact_hash: String(index + 1).repeat(64),
  }))
  return {
    schema: TOOL_BROKER_REPRESENTATIVE_SUITE_REPORT_SCHEMA,
    artifact_hash: 'a'.repeat(64),
    suite_key: 'representative-suite',
    suite_version: '3.0.0',
    capability_id: 'provider-neutral.semantic-read',
    capability_version: '1.0.0',
    window_keys: ['window-1', 'window-2'],
    human_review: {
      ambiguous_diffs: ambiguousDiffs,
      reviews: [
        {
          review_key: 'hidden-prior-review',
          diff_key: 'ambiguous-diff-1',
          disposition: 'approved',
          reviewer_ref: 'hidden-prior-reviewer',
          reviewed_at: '2026-07-15T08:15:00.000Z',
          artifact_ref: 'artifact:ambiguous-diff-1',
          artifact_hash: '1'.repeat(64),
        },
      ],
    },
  } as unknown as ToolBrokerRepresentativeSuiteReport
}

function toolBrokerEnvelope(report: ToolBrokerRepresentativeSuiteReport) {
  return {
    tenantId,
    workspaceId,
    artifactId: 'artifact:tool-broker-report',
    artifactSchema: report.schema,
    artifactHash: report.artifact_hash,
    capturedAt: '2026-07-15T08:30:00.000Z',
    payload: report,
  } satisfies ImmutableEvaluationArtifactEnvelope
}

function verifier(): ToolBrokerM13RepresentativeReportVerifier {
  return { verify: vi.fn((value) => value as ToolBrokerRepresentativeSuiteReport) }
}

class MemoryMaterializationStore implements EvaluationReviewMaterializationStore {
  readonly values = new Map<string, EvaluationReviewMaterialization>()
  stale = false

  async putIfAbsent(input: Parameters<EvaluationReviewMaterializationStore['putIfAbsent']>[0]) {
    if (this.stale) return { status: 'stale' as const }
    const key = `${input.tenantId}\u001f${input.workspaceId}\u001f${input.idempotencyKey}`
    const existing = this.values.get(key)
    if (existing) return { status: 'existing' as const, materialization: existing }
    this.values.set(key, input.materialization)
    return { status: 'created' as const, materialization: input.materialization }
  }
}

class MutableFence implements EvaluationReviewMaterializationFence {
  current = true
  async isCurrent() {
    return this.current
  }
}

function finalizedDecision(input: {
  sourceItemRef: string
  revisionHash: string
  disposition: FinalizedHumanReviewDecision['disposition']
  observationFormRef?: RepresentativeObservationFormRef
  finalizedAt?: string
}): FinalizedHumanReviewDecision {
  return {
    sourceItemRef: input.sourceItemRef,
    revisionHash: input.revisionHash,
    disposition: input.disposition,
    reasonCode: 'human_reviewed',
    finalizedAt: input.finalizedAt ?? '2026-07-15T09:00:00.000Z',
    ...(input.observationFormRef === undefined
      ? {}
      : { observationFormRef: input.observationFormRef }),
  }
}

describe('EvaluationToReviewBridge', () => {
  it('materializes AU3 and M11 blind items without leaking producer, judge, model, or prior results', async () => {
    const fixture = await representativeV2Fixture()
    const adapted = new RepresentativeV2BlindPacketReviewAdapter().adapt(
      representativeEnvelope(fixture.packets.reviewer_packet),
      { tenantId, workspaceId }
    )
    const result = buildEvaluationReviewMaterialization({
      adapted,
      tenantId,
      workspaceId,
      idempotencyKey: 'representative-materialization-1',
      coverage: { state: 'complete', expectedItemCount: 2, limitations: [] },
      batchSize: 1,
    })

    expect(result.state).toBe('ready')
    expect(result.batches).toHaveLength(2)
    expect(result.batches.flatMap((batch) => batch.items).map((item) => item.reviewType)).toEqual(
      expect.arrayContaining(['atomic_unit_observation', 'memory_observation'])
    )
    for (const item of result.batches.flatMap((batch) => batch.items)) {
      expect(item.human.permittedDispositions).toEqual([
        'incorrect',
        'cannot_determine',
        'exclude_by_policy',
      ])
      expect(item.human.blockedDispositions.map((blocked) => blocked.disposition)).toEqual([
        'correct_as_shown',
        'correct_with_changes',
      ])
    }
    const serialized = JSON.stringify(result)
    for (const hidden of [
      'hidden-producer-id',
      'hidden-judge-id',
      'hidden-provider',
      'hidden-producer-model',
      'hidden-judge-model',
      'hidden-prior-result',
    ]) {
      expect(serialized).not.toContain(hidden)
    }
    expect(serialized).not.toMatch(/"(?:producer|judge|model|priorOutcome|outcome)"\s*:/i)
  })

  it('strips prior M13 review results and emits only opaque ambiguous-diff evidence refs', () => {
    const report = toolBrokerReport(2)
    const adapted = new ToolBrokerM13AmbiguousDiffReviewAdapter(verifier()).adapt(
      toolBrokerEnvelope(report),
      { tenantId, workspaceId }
    )
    const result = buildEvaluationReviewMaterialization({
      adapted,
      tenantId,
      workspaceId,
      idempotencyKey: 'm13-materialization-1',
      coverage: { state: 'complete', expectedItemCount: 2, limitations: [] },
    })

    expect(result.batches[0]!.items[0]!.technical).toMatchObject({
      immutableArtifactRef: 'artifact:ambiguous-diff-1',
      immutableArtifactHash: '1'.repeat(64),
    })
    const serialized = JSON.stringify(result)
    expect(serialized).not.toContain('hidden-prior-review')
    expect(serialized).not.toContain('hidden-prior-reviewer')
    expect(serialized).not.toMatch(/"(?:reviews|disposition|outcome)"\s*:/i)
  })

  it('rejects packet tampering, duplicate source items, and cross-scope materialization', async () => {
    const fixture = await representativeV2Fixture()
    const adapter = new RepresentativeV2BlindPacketReviewAdapter()
    const tampered = structuredClone(fixture.packets.reviewer_packet)
    tampered.items[0]!.source_kind = 'substituted_source'
    expect(() =>
      adapter.adapt(representativeEnvelope(tampered), { tenantId, workspaceId })
    ).toThrow(/hash is stale|invalid/i)

    const duplicate = structuredClone(fixture.packets.reviewer_packet)
    duplicate.items.push(structuredClone(duplicate.items[0]!))
    const { reviewer_packet_hash: ignored, ...content } = duplicate
    void ignored
    duplicate.reviewer_packet_hash = hashRepresentativeEvidence(content)
    expect(() =>
      adapter.adapt(representativeEnvelope(duplicate), { tenantId, workspaceId })
    ).toThrow(/duplicate item/i)

    expect(() =>
      adapter.adapt(representativeEnvelope(fixture.packets.reviewer_packet), {
        tenantId: '99999999-9999-4999-8999-999999999999',
        workspaceId,
      })
    ).toThrow(/tenant or workspace/i)
  })

  it('materializes idempotently and rejects an idempotency key rebound to different batching', async () => {
    const fixture = await representativeV2Fixture()
    const store = new MemoryMaterializationStore()
    const materializer = new EvaluationReviewMaterializer(store, new MutableFence())
    const base = {
      adapter: new RepresentativeV2BlindPacketReviewAdapter(),
      envelope: representativeEnvelope(fixture.packets.reviewer_packet),
      tenantId,
      workspaceId,
      idempotencyKey: 'representative-materialization-idempotent',
      operationKey: 'operation-1',
      operationRevision: 1,
      coverage: { state: 'complete' as const, expectedItemCount: 2, limitations: [] },
    }

    const first = await materializer.materialize(base)
    const duplicate = await materializer.materialize(base)
    expect(first.status).toBe('created')
    expect(duplicate.status).toBe('existing')
    expect(duplicate.materialization).toEqual(first.materialization)
    expect(store.values.size).toBe(1)

    await expect(materializer.materialize({ ...base, batchSize: 1 })).rejects.toMatchObject({
      code: 'IDEMPOTENCY_CONFLICT',
    })
  })

  it('fences cancellation and stale operation revisions before any write', async () => {
    const fixture = await representativeV2Fixture()
    const store = new MemoryMaterializationStore()
    const fence = new MutableFence()
    const materializer = new EvaluationReviewMaterializer(store, fence)
    const progress: EvaluationReviewProgressUpdate[] = []
    const controller = new AbortController()
    controller.abort()
    const request = {
      adapter: new RepresentativeV2BlindPacketReviewAdapter(),
      envelope: representativeEnvelope(fixture.packets.reviewer_packet),
      tenantId,
      workspaceId,
      idempotencyKey: 'cancelled-materialization',
      operationKey: 'operation-cancelled',
      operationRevision: 1,
      coverage: { state: 'complete' as const, expectedItemCount: 2, limitations: [] },
      signal: controller.signal,
      onProgress: (update: EvaluationReviewProgressUpdate) => progress.push(update),
    }

    await expect(materializer.materialize(request)).rejects.toMatchObject({ code: 'CANCELLED' })
    expect(progress.at(-1)?.phase).toBe('cancelled')
    expect(store.values.size).toBe(0)

    fence.current = false
    await expect(
      materializer.materialize({
        ...request,
        idempotencyKey: 'stale-materialization',
        signal: undefined,
      })
    ).rejects.toMatchObject({ code: 'STALE_OPERATION' })
    expect(store.values.size).toBe(0)
  })

  it('returns explicit no-data and insufficient-coverage states', () => {
    const emptyReport = toolBrokerReport(0)
    const adapter = new ToolBrokerM13AmbiguousDiffReviewAdapter(verifier())
    const empty = buildEvaluationReviewMaterialization({
      adapted: adapter.adapt(toolBrokerEnvelope(emptyReport), { tenantId, workspaceId }),
      tenantId,
      workspaceId,
      idempotencyKey: 'm13-empty',
      coverage: { state: 'complete', expectedItemCount: 0, limitations: [] },
    })
    expect(empty).toMatchObject({ state: 'no_data', batches: [], statusLabel: 'No review data' })

    const partialReport = toolBrokerReport(1)
    const partial = buildEvaluationReviewMaterialization({
      adapted: adapter.adapt(toolBrokerEnvelope(partialReport), { tenantId, workspaceId }),
      tenantId,
      workspaceId,
      idempotencyKey: 'm13-partial',
      coverage: {
        state: 'partial',
        expectedItemCount: 2,
        limitations: ['One committed workload partition is unavailable.'],
      },
    })
    expect(partial.state).toBe('insufficient_coverage')
    expect(partial.coverage.observedItemCount).toBe(1)
    expect(partial.batches[0]!.items).toHaveLength(1)
  })

  it('exports bounded lane-specific observation forms while keeping included decisions blocked', () => {
    const measurementEvidence = {
      artifactRef: 'artifact:independent-measurement',
      artifactHash: '9'.repeat(64),
      artifactSchema: 'sara.review-center.independent-measurement.v1',
    }
    const common = {
      formId: '66666666-6666-4666-8666-666666666666',
      formRevision: 1,
      sourceItemRef: '1'.repeat(64),
      reviewerPacketHash: '2'.repeat(64),
      notes: null,
      measurementEvidence,
      limitations: [],
    }
    const forms = [
      {
        schema: AU3_REVIEW_OBSERVATION_FORM_SCHEMA,
        lane: 'au3',
        ...common,
        quality: {
          observedDisposition: 'activated',
          candidateProduced: true,
          candidateCorrect: true,
          typedValueExact: true,
          schemaValid: true,
          subjectScopeCorrect: true,
          evidenceValid: true,
          evidencePrecise: true,
          contradictionDetected: null,
          contradictionPreserved: null,
          correctionOrRejectionCorrect: null,
        },
      },
      {
        schema: M11_IDENTITY_REVIEW_OBSERVATION_FORM_SCHEMA,
        lane: 'm11_identity',
        ...common,
        sourceClass: 'evidence_backed',
        expectedSame: true,
        reviewedDisposition: 'review',
        expectedClusterSelectionRef: 'selection:expected-contact',
        reviewedClusterSelectionRef: 'selection:reviewed-contact',
        expectedClusterHash: hashRepresentativeEvidence('selection:expected-contact'),
        reviewedClusterHash: hashRepresentativeEvidence('selection:reviewed-contact'),
        duplicateCreated: false,
      },
      {
        schema: M11_MEMORY_REVIEW_OBSERVATION_FORM_SCHEMA,
        lane: 'm11_memory',
        ...common,
        sourceClass: 'evidence_backed',
        expectedPromotable: true,
        promoted: true,
        contradictedAtPromotion: false,
        staleMemoryHit: false,
        reuseEligible: true,
        reused: true,
        reuseWon: true,
      },
    ]

    for (const form of forms)
      expect(() => representativeObservationFormSchema.parse(form)).not.toThrow()
    for (const lane of ['au3', 'm11_identity', 'm11_memory'] as const) {
      expect(representativeV2FinalizationAvailability(lane)).toMatchObject({
        lane,
        actionableIncludedDecisions: false,
        formRequiredDispositions: ['correct_as_shown', 'correct_with_changes'],
      })
    }
  })

  it('maps finalized blind decisions into the existing AU3/M11 signing contract without creating observations', async () => {
    const fixture = await representativeV2Fixture()
    const producerByEntry = new Map(
      fixture.producer.results.map((result) => [result.entry_id, result])
    )
    const stringOnlyIncluded = fixture.packets.internal_packet.items.map((item) =>
      finalizedDecision({
        sourceItemRef: item.item_id,
        revisionHash: fixture.packets.reviewer_packet.reviewer_packet_hash,
        disposition: 'correct_as_shown',
      })
    )
    await expect(
      mapFinalizedRepresentativeV2Decisions({
        envelope: representativeEnvelope(fixture.packets.reviewer_packet),
        internalPacket: fixture.packets.internal_packet,
        reviewerPacket: fixture.packets.reviewer_packet,
        reviewPolicy: fixture.reviewPolicy,
        tenantId,
        workspaceId,
        decisions: stringOnlyIncluded,
        signerIdHash: representativeTestHash('independent-reviewer'),
        signingKeyId: 'managed-review-key',
        signedAt: '2026-07-15T09:00:00.000Z',
      })
    ).rejects.toMatchObject({ code: 'OBSERVATION_FORM_REQUIRED' })

    const resolutions = new Map<
      string,
      { form: RepresentativeObservationForm; observation: unknown }
    >()
    const decisions = fixture.packets.internal_packet.items.map((item, index) => {
      const producer = producerByEntry.get(item.entry_id)
      if (!producer || producer.status !== 'observed') throw new Error('Missing producer result.')
      const formId =
        index === 0
          ? '77777777-7777-4777-8777-777777777777'
          : '88888888-8888-4888-8888-888888888888'
      const common = {
        formId,
        formRevision: 1,
        sourceItemRef: item.item_id,
        reviewerPacketHash: fixture.packets.reviewer_packet.reviewer_packet_hash,
        notes: null,
        measurementEvidence: {
          artifactRef: `artifact:independent-measurement-${index + 1}`,
          artifactHash: String(index + 7).repeat(64),
          artifactSchema: 'sara.review-center.independent-measurement.v1',
        },
        limitations: [],
      }
      let observation: unknown
      let form: RepresentativeObservationForm
      if (item.lane === 'au3') {
        if (producer.lane !== 'au3') throw new Error('Producer lane does not match packet item.')
        const au3Observation =
          index === 0
            ? producer.observation
            : {
                ...producer.observation,
                confidence: { ...producer.observation.confidence, score: 0.8 },
              }
        observation = au3Observation
        form = {
          schema: AU3_REVIEW_OBSERVATION_FORM_SCHEMA,
          lane: 'au3',
          ...common,
          quality: {
            observedDisposition: au3Observation.observed_disposition,
            candidateProduced: au3Observation.candidate_produced,
            candidateCorrect: au3Observation.candidate_correct,
            typedValueExact: au3Observation.typed_value_exact,
            schemaValid: au3Observation.schema_valid,
            subjectScopeCorrect: au3Observation.subject_scope_correct,
            evidenceValid: au3Observation.evidence_valid,
            evidencePrecise: au3Observation.evidence_precise,
            contradictionDetected: au3Observation.contradiction_detected,
            contradictionPreserved: au3Observation.contradiction_preserved,
            correctionOrRejectionCorrect: au3Observation.correction_or_rejection_correct,
          },
        }
      } else if (item.lane === 'm11_memory') {
        if (producer.lane !== 'm11_memory')
          throw new Error('Producer lane does not match packet item.')
        const memoryObservation =
          index === 0
            ? producer.observation
            : {
                ...producer.observation,
                confidence: { ...producer.observation.confidence, score: 0.8 },
              }
        observation = memoryObservation
        form = {
          schema: M11_MEMORY_REVIEW_OBSERVATION_FORM_SCHEMA,
          lane: 'm11_memory',
          ...common,
          sourceClass: memoryObservation.source_class,
          expectedPromotable: memoryObservation.expected_promotable,
          promoted: memoryObservation.promoted,
          contradictedAtPromotion: memoryObservation.contradicted_at_promotion,
          staleMemoryHit: memoryObservation.stale_memory_hit,
          reuseEligible: memoryObservation.reuse_eligible,
          reused: memoryObservation.reused,
          reuseWon: memoryObservation.reuse_won,
        }
      } else {
        throw new Error(`Unsupported representative lane ${item.lane}.`)
      }
      const formRef: RepresentativeObservationFormRef = {
        formId,
        formRevision: 1,
        formHash: hashRepresentativeEvidence(form),
        observationHash: hashRepresentativeEvidence(observation),
        formSchema: form.schema,
        lane: form.lane,
        sourceItemRef: item.item_id,
        reviewerPacketHash: fixture.packets.reviewer_packet.reviewer_packet_hash,
      }
      resolutions.set(formId, { form, observation })
      return finalizedDecision({
        sourceItemRef: item.item_id,
        revisionHash: fixture.packets.reviewer_packet.reviewer_packet_hash,
        disposition: index === 0 ? 'correct_as_shown' : 'correct_with_changes',
        observationFormRef: formRef,
      })
    })
    const resolver = {
      resolve: vi.fn(async ({ formRef }: { formRef: RepresentativeObservationFormRef }) => {
        const resolution = resolutions.get(formRef.formId)
        if (!resolution) throw new Error('Missing observation form.')
        return { authorship: 'reviewer_observation_form' as const, ...resolution }
      }),
    }
    const signing = await mapFinalizedRepresentativeV2Decisions({
      envelope: representativeEnvelope(fixture.packets.reviewer_packet),
      internalPacket: fixture.packets.internal_packet,
      reviewerPacket: fixture.packets.reviewer_packet,
      reviewPolicy: fixture.reviewPolicy,
      tenantId,
      workspaceId,
      decisions,
      signerIdHash: representativeTestHash('independent-reviewer'),
      signingKeyId: 'managed-review-key',
      signedAt: '2026-07-15T09:01:00.000Z',
      observationFormResolver: resolver,
    })

    expect(signing.contract.dispositions.map((item) => item.outcome)).toEqual([
      'include_verified',
      'include_corrected',
    ])
    expect(
      signing.contract.dispositions.map((item) => item.final_observation?.observation)
    ).toEqual(
      decisions.map((decision) => resolutions.get(decision.observationFormRef!.formId)!.observation)
    )
    expect(signing.canonicalPayload).not.toContain('pending')
    expect(() =>
      signedRepresentativeDispositionSchemaV2.parse({
        ...signing.contract,
        signature: { ...signing.contract.signature, value_base64: 'signed-value' },
      })
    ).not.toThrow()

    const excluded = fixture.packets.internal_packet.items.map((item) =>
      finalizedDecision({
        sourceItemRef: item.item_id,
        revisionHash: fixture.packets.reviewer_packet.reviewer_packet_hash,
        disposition: 'incorrect',
      })
    )
    const exclusionSigning = await mapFinalizedRepresentativeV2Decisions({
      envelope: representativeEnvelope(fixture.packets.reviewer_packet),
      internalPacket: fixture.packets.internal_packet,
      reviewerPacket: fixture.packets.reviewer_packet,
      reviewPolicy: fixture.reviewPolicy,
      tenantId,
      workspaceId,
      decisions: excluded,
      signerIdHash: representativeTestHash('independent-reviewer'),
      signingKeyId: 'managed-review-key',
      signedAt: '2026-07-15T09:02:00.000Z',
    })
    expect(
      exclusionSigning.contract.dispositions.every((item) => item.final_observation === null)
    ).toBe(true)
  })

  it('maps M13 human dispositions to exact immutable approval/rejection inputs and rejects stale revisions', () => {
    const report = toolBrokerReport(2)
    const sourceVerifier = verifier()
    const decisions = report.human_review.ambiguous_diffs.map((diff, index) =>
      finalizedDecision({
        sourceItemRef: diff.diff_key,
        revisionHash: report.artifact_hash,
        disposition: index === 0 ? 'correct_as_shown' : 'cannot_determine',
        finalizedAt: `2026-07-15T09:0${index}:00.000Z`,
      })
    )
    const reviews = mapFinalizedToolBrokerM13Decisions({
      envelope: toolBrokerEnvelope(report),
      tenantId,
      workspaceId,
      decisions,
      reviewerRef: 'reviewer:managed-human',
      verifier: sourceVerifier,
    })

    expect(reviews.map((review) => review.disposition).sort()).toEqual(['approved', 'rejected'])
    expect(reviews).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          diff_key: 'ambiguous-diff-1',
          artifact_ref: 'artifact:ambiguous-diff-1',
          artifact_hash: '1'.repeat(64),
        }),
      ])
    )

    const stale = decisions.map((decision) => ({ ...decision, revisionHash: 'f'.repeat(64) }))
    expect(() =>
      mapFinalizedToolBrokerM13Decisions({
        envelope: toolBrokerEnvelope(report),
        tenantId,
        workspaceId,
        decisions: stale,
        reviewerRef: 'reviewer:managed-human',
        verifier: sourceVerifier,
      })
    ).toThrow(EvaluationReviewBridgeError)
  })
})
