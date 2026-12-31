import { generateKeyPairSync, sign } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { RepresentativeEvidenceCollectionService } from './RepresentativeEvidenceCollectionService'
import {
  buildRepresentativeReviewEvidenceV2,
  canonicalSignedDispositionPayloadV2,
  exportRepresentativeAdjudicationV2,
  type RepresentativeJudgeBundleV2,
  type RepresentativeProducerBundleV2,
  type SignedRepresentativeDispositionV2,
} from '../../src/services/atomic-units/promotion/RepresentativeEvidenceAdjudicationV2'
import {
  representativePublicKeyFingerprint,
  type RepresentativeReviewPolicy,
} from '../../src/services/atomic-units/promotion/RepresentativeEvidenceAdjudication'
import type { RepresentativeTrustedReviewerRegistry } from '../../src/services/atomic-units/promotion/RepresentativeEvidenceAdjudicationContracts'
import { materializeAdjudicatedRepresentativeCorporaV2 } from './RepresentativeEvidenceCorpusAdapter'
import {
  hashRepresentativeEvidence,
  representativeSourceSnapshotSetHashV2,
  type RepresentativeCollectionRequestV2,
  type RepresentativeSourceSnapshotV2,
} from '../../src/services/atomic-units/promotion/RepresentativeEvidenceContracts'
import { loadVerifiedRepresentativeEvidencePackBindings } from './RepresentativeEvidencePackBinding'
import { verifyRepresentativeTrustedReviewerRegistry } from '../../src/services/atomic-units/promotion/RepresentativeEvidenceReviewerTrust'
import { BoundedSemanticRepresentativeRedactor } from './RepresentativeEvidenceSourceAdapters'
import {
  representativeAu3Observation,
  representativeTestHash,
  representativeTestReviewProtocol,
} from './RepresentativeEvidenceTestFixtures'

const tenantId = '11111111-1111-4111-8111-111111111111'
const userId = '22222222-2222-4222-8222-222222222222'
const buildIdentityHash = representativeTestHash('v2-build')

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
    captured_at: '2026-07-14T08:00:00.000Z',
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

async function signedV2Fixture() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const packBindings = await loadVerifiedRepresentativeEvidencePackBindings()
  const assignments = [...packBindings.assignments.values()]
  const au3Fixture = assignments.find((item) => item.lane === 'au3')
  const m11Fixture = assignments.find((item) => item.lane === 'm11_memory')
  if (!au3Fixture || !m11Fixture) throw new Error('Locked representative fixtures are missing.')

  const sourceInputs = [
    {
      sourceRefId: '33333333-3333-4333-8333-333333333333',
      sourceHash: representativeTestHash('v2-au3-source'),
      payload: { role: 'user', content: 'Ordinary held-out project context.' },
      fixture: au3Fixture,
    },
    {
      sourceRefId: '44444444-4444-4444-8444-444444444444',
      sourceHash: representativeTestHash('v2-m11-source'),
      payload: { memory_type: 'preference', memory_text: 'Ordinary held-out preference.' },
      fixture: m11Fixture,
    },
  ] as const
  const request: RepresentativeCollectionRequestV2 = {
    schema: 'sara.atomic-unit.representative-collection-request.v2',
    collection_id: 'v2-e2e-collection',
    tenant_id: tenantId,
    user_id: userId,
    captured_at: '2026-07-14T08:00:00.000Z',
    split: {
      split_id: 'v2-held-out',
      partition: 'held_out',
      seed: 'v2-held-out-seed',
      frozen_at: '2026-07-14T07:00:00.000Z',
      used_for_model_or_prompt_selection: false,
    },
    build: {
      service_version: 'test-build',
      build_commit: '1234567890abcdef',
      build_time: '2026-07-14T07:30:00.000Z',
      build_dirty: false,
      build_identity_hash: buildIdentityHash,
    },
    request_provenance: {
      request_profile_id: 'v2-held-out-test',
      request_profile_hash: representativeTestHash('v2-request-profile'),
      locale: 'en',
    },
    pack_binding: packBindings.binding,
    entries: sourceInputs.map((item) => ({
      source_ref_id: item.sourceRefId,
      expected_source_hash: item.sourceHash,
      lane: item.fixture.lane,
      fixture_key: item.fixture.fixture_key,
      fixture_version: item.fixture.fixture_version,
      fixture_hash: item.fixture.fixture_hash,
      critical: item.fixture.critical,
      high_stakes: item.fixture.critical,
    })),
  }
  const collected = await new RepresentativeEvidenceCollectionService(
    {
      read: async () =>
        sourceInputs.map((item) =>
          snapshot({
            sourceRefId: item.sourceRefId,
            sourceHash: item.sourceHash,
            payload: item.payload,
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
      producer_id: 'v2-test-producer',
      producer_identity_hash: representativeTestHash('v2-producer'),
      producer_version: '1.0.0',
      build_identity_hash: buildIdentityHash,
      prompt_hash: representativeTestHash('v2-producer-prompt'),
      provider: 'deterministic-test',
      model: 'none',
      model_version: 'none',
      decoding_settings_hash: representativeTestHash('v2-producer-decoding'),
    },
    results: [
      {
        lane: 'au3',
        entry_id: au3Entry.entry_id,
        status: 'observed',
        observation: representativeAu3Observation({
          sourceHash: au3Entry.source_hash,
          observationId: 'v2-au3-observation',
          fixtureKey: au3Entry.fixture_binding.fixture_key,
          fixtureVersion: au3Entry.fixture_binding.fixture_version,
        }),
      },
      {
        lane: 'm11_memory',
        entry_id: m11Entry.entry_id,
        status: 'observed',
        observation: {
          observation_id: 'v2-m11-observation',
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
      judge_id: 'v2-test-judge',
      judge_identity_hash: representativeTestHash('v2-judge'),
      judge_version: '1.0.0',
      build_identity_hash: buildIdentityHash,
      prompt_hash: representativeTestHash('v2-judge-prompt'),
      provider: 'deterministic-test',
      model: 'none',
      model_version: 'none',
      decoding_settings_hash: representativeTestHash('v2-judge-decoding'),
      independent_from_producer: true,
    },
    results: producer.results.map((result) => ({
      entry_id: result.entry_id,
      status: 'observed' as const,
      producer_result_hash: hashRepresentativeEvidence(result),
      verdict: 'agree' as const,
      reason_codes: ['independent_match'],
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
  const registryArtifact: RepresentativeTrustedReviewerRegistry = {
    schema: 'sara.atomic-unit.trusted-reviewer-registry.v1',
    registry_id: 'v2-test-reviewers',
    registry_version: '1.0.0',
    tenant_scope_hash: collected.manifest.tenant_scope_hash,
    build_identity_hash: buildIdentityHash,
    evaluation_identity_hash: hashRepresentativeEvidence(evaluationIdentity),
    adjudication_method: 'blind_human',
    review_protocol_hash: hashRepresentativeEvidence(reviewProtocol),
    trusted_reviewer_keys: [
      {
        signer_id_hash: representativeTestHash('v2-reviewer'),
        key_id: 'v2-test-key',
        public_key_fingerprint_sha256: representativePublicKeyFingerprint(publicKey),
      },
    ],
  }
  const trustedReviewerRegistry = verifyRepresentativeTrustedReviewerRegistry({
    value: registryArtifact,
    expectedRegistryHash: hashRepresentativeEvidence(registryArtifact),
    expectedTenantId: tenantId,
    expectedBuildIdentityHash: buildIdentityHash,
  })
  const reviewPolicy: RepresentativeReviewPolicy = {
    schema: 'sara.atomic-unit.representative-review-policy.v1',
    policy_id: 'v2-test-review-policy',
    policy_version: '1.0.0',
    tenant_scope_hash: collected.manifest.tenant_scope_hash,
    audit_seed_hash: representativeTestHash('v2-audit-seed'),
    random_audit_sample_size: 2,
    trusted_reviewer_registry_hash: trustedReviewerRegistry.registry_hash,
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
  const producerByEntry = new Map(producer.results.map((item) => [item.entry_id, item]))
  const dispositions = packets.internal_packet.items.map((item) => {
    const result = producerByEntry.get(item.entry_id)
    if (!result || result.status !== 'observed') throw new Error('Producer result is missing.')
    const finalObservation =
      result.lane === 'au3'
        ? { lane: 'au3' as const, observation: result.observation }
        : result.lane === 'm11_identity'
          ? { lane: 'm11_identity' as const, observation: result.observation }
          : { lane: 'm11_memory' as const, observation: result.observation }
    return {
      item_id: item.item_id,
      outcome: 'include_verified' as const,
      disposition_class: 'verified_safe_observation' as const,
      reason_code: 'independently_verified',
      final_observation: finalObservation,
    }
  })
  const unsigned: SignedRepresentativeDispositionV2 = {
    schema: 'sara.atomic-unit.representative-signed-disposition.v2',
    internal_packet_hash: packets.internal_packet.packet_hash,
    reviewer_packet_hash: packets.reviewer_packet.reviewer_packet_hash,
    tenant_scope_hash: collected.manifest.tenant_scope_hash,
    review_policy_hash: hashRepresentativeEvidence(reviewPolicy),
    trusted_reviewer_registry_hash: trustedReviewerRegistry.registry_hash,
    signer_id_hash: representativeTestHash('v2-reviewer'),
    adjudication_method: 'blind_human',
    review_protocol_hash: reviewPolicy.review_protocol_hash,
    signed_at: '2026-07-14T09:00:00.000Z',
    dispositions,
    review_evidence: buildRepresentativeReviewEvidenceV2({
      internalPacket: packets.internal_packet,
      reviewerPacket: packets.reviewer_packet,
      dispositions,
    }),
    signature: { algorithm: 'ed25519', key_id: 'v2-test-key', value_base64: 'pending' },
  }
  const disposition: SignedRepresentativeDispositionV2 = {
    ...unsigned,
    signature: {
      ...unsigned.signature,
      value_base64: sign(
        null,
        Buffer.from(canonicalSignedDispositionPayloadV2(unsigned), 'utf8'),
        privateKey
      ).toString('base64'),
    },
  }
  return {
    packets,
    disposition,
    publicKey,
    reviewPolicy,
    trustedReviewerRegistry,
    packBindings,
  }
}

describe('representative evidence adjudication v2', () => {
  it('materializes signed held-out evidence into verified AU3 and M11 corpora', async () => {
    const fixture = await signedV2Fixture()

    const result = materializeAdjudicatedRepresentativeCorporaV2({
      internalPacket: fixture.packets.internal_packet,
      reviewerPacket: fixture.packets.reviewer_packet,
      disposition: fixture.disposition,
      publicKey: fixture.publicKey,
      au3PackHash: fixture.packBindings.binding.au3.pack_hash,
      m11PackHash: fixture.packBindings.binding.m11.pack_hash,
      reviewPolicy: fixture.reviewPolicy,
      trustedReviewerRegistry: fixture.trustedReviewerRegistry,
      expectedTenantId: tenantId,
      expectedBuildIdentityHash: buildIdentityHash,
    })

    expect(result.adjudication_denominator).toMatchObject({
      required_observation_count: 2,
      evaluated_observation_count: 2,
      retained_exclusion_count: 0,
      evaluation_ready: true,
    })
    expect(result.au3?.corpus.observations).toHaveLength(1)
    expect(result.m11?.corpus.observations).toHaveLength(1)
    expect(result.review.human_review_verified).toBe(true)
  })

  it('rejects a substituted blind-review artifact before corpus materialization', async () => {
    const fixture = await signedV2Fixture()
    const first = fixture.packets.reviewer_packet.items[0]!
    const substituted = {
      ...fixture.packets.reviewer_packet,
      items: [
        { ...first, source_kind: 'substituted-source' },
        ...fixture.packets.reviewer_packet.items.slice(1),
      ],
    }

    expect(() =>
      materializeAdjudicatedRepresentativeCorporaV2({
        internalPacket: fixture.packets.internal_packet,
        reviewerPacket: substituted,
        disposition: fixture.disposition,
        publicKey: fixture.publicKey,
        au3PackHash: fixture.packBindings.binding.au3.pack_hash,
        m11PackHash: fixture.packBindings.binding.m11.pack_hash,
        reviewPolicy: fixture.reviewPolicy,
        trustedReviewerRegistry: fixture.trustedReviewerRegistry,
        expectedTenantId: tenantId,
        expectedBuildIdentityHash: buildIdentityHash,
      })
    ).toThrow(/integrity is stale or forged/i)
  })
})
