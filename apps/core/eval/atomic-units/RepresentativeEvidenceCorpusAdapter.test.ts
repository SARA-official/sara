import { generateKeyPairSync, sign } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import {
  canonicalSignedDispositionPayload,
  importSignedRepresentativeDispositions,
  representativeAdjudicationProtocolSchema,
  representativeReviewPolicySchema,
} from '../../src/services/atomic-units/promotion/RepresentativeEvidenceAdjudication'
import {
  assertVerifiedRepresentativeAdjudicatedCorpora,
  materializeAdjudicatedRepresentativeCorpora,
} from './RepresentativeEvidenceCorpusAdapter'
import {
  representativePacketFixture,
  rehashRepresentativePacket,
  representativeTestHash,
  representativeTestReviewProtocol,
  signRepresentativePacket,
} from './RepresentativeEvidenceTestFixtures'

describe('materializeAdjudicatedRepresentativeCorpora', () => {
  it('builds evaluator-ready AU3 and M11 corpora after valid signed review', async () => {
    // Given
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const { packet, reviewPolicy, trustedReviewerRegistry } =
      await representativePacketFixture(publicKey)
    const disposition = signRepresentativePacket(packet, privateKey)

    // When
    const result = materializeAdjudicatedRepresentativeCorpora({
      packet,
      disposition,
      publicKey,
      au3PackHash: representativeTestHash('au3-pack'),
      m11PackHash: representativeTestHash('m11-pack'),
      reviewPolicy,
      trustedReviewerRegistry,
      expectedTenantId: 'tenant-a',
      expectedBuildIdentityHash: reviewPolicy.evaluation_identity.build_identity_hash,
    })

    // Then
    expect(result.au3?.corpus.observations).toHaveLength(1)
    expect(result.m11?.corpus.observations).toHaveLength(1)
    expect(result.au3?.corpus.provenance.packet_hash).toBe(packet.packet_hash)
    expect(result.m11?.corpus.provenance.packet_hash).toBe(packet.packet_hash)
    expect(result.au3?.corpus.provenance.trusted_reviewer_registry_hash).toBe(
      packet.trusted_reviewer_registry_hash
    )
    expect(result.m11?.corpus.provenance.trusted_reviewer_registry_hash).toBe(
      packet.trusted_reviewer_registry_hash
    )
    expect(
      result.m11?.corpus.provenance.observation_reviews.some(
        (review) =>
          review.prompt_injection_suspected &&
          review.disposition_class === 'injection_reviewed_safe'
      )
    ).toBe(true)
    expect(result.review).toMatchObject({
      human_review_verified: true,
      adjudication_method: 'blind_human',
      review_protocol_hash: representativeTestHash(representativeTestReviewProtocol('blind_human')),
      reviewer_key_fingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
      review_evidence_hash: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    expect(result.au3?.corpus.provenance.adjudication).toMatchObject({
      method: 'blind_human',
      review_protocol: {
        method: 'blind_human',
        blindness_proven: true,
        reviewer_visibility: {
          producer_output: 'withheld',
          judge_output: 'withheld',
          model_identity: 'withheld',
        },
      },
    })
    expect(result.artifact_hash).toMatch(/^[a-f0-9]{64}$/)
    expect(() => assertVerifiedRepresentativeAdjudicatedCorpora(result)).not.toThrow()
    expect(() =>
      assertVerifiedRepresentativeAdjudicatedCorpora(JSON.parse(JSON.stringify(result)))
    ).toThrow(/verified signed adjudication/i)
  })

  it('rejects a tampered Ed25519 signature', async () => {
    // Given
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const { packet, reviewPolicy, trustedReviewerRegistry } =
      await representativePacketFixture(publicKey)
    const disposition = signRepresentativePacket(packet, privateKey)
    const tampered = {
      ...disposition,
      signature: {
        ...disposition.signature,
        value_base64: `${disposition.signature.value_base64.startsWith('A') ? 'B' : 'A'}${disposition.signature.value_base64.slice(1)}`,
      },
    }

    // When / Then
    expect(() =>
      importSignedRepresentativeDispositions({
        packet,
        disposition: tampered,
        publicKey,
        reviewPolicy,
        trustedReviewerRegistry,
        expectedTenantId: 'tenant-a',
        expectedBuildIdentityHash: reviewPolicy.evaluation_identity.build_identity_hash,
      })
    ).toThrow(/signature is invalid/i)
  })

  it('classifies identical signed decisions from genuinely different protocols without mirroring counts', async () => {
    const { privateKey: blindPrivateKey, publicKey: blindPublicKey } =
      generateKeyPairSync('ed25519')
    const { privateKey: assistedPrivateKey, publicKey: assistedPublicKey } =
      generateKeyPairSync('ed25519')
    const blind = await representativePacketFixture(blindPublicKey, {
      adjudicationMethod: 'blind_human',
    })
    const assisted = await representativePacketFixture(assistedPublicKey, {
      adjudicationMethod: 'approved_model_with_human_audit',
    })
    const blindDisposition = signRepresentativePacket(blind.packet, blindPrivateKey)
    const assistedDisposition = signRepresentativePacket(assisted.packet, assistedPrivateKey)

    const blindReview = materializeAdjudicatedRepresentativeCorpora({
      packet: blind.packet,
      disposition: blindDisposition,
      publicKey: blindPublicKey,
      au3PackHash: representativeTestHash('au3-pack'),
      m11PackHash: representativeTestHash('m11-pack'),
      reviewPolicy: blind.reviewPolicy,
      trustedReviewerRegistry: blind.trustedReviewerRegistry,
      expectedTenantId: 'tenant-a',
      expectedBuildIdentityHash: blind.reviewPolicy.evaluation_identity.build_identity_hash,
    })
    const assistedReview = materializeAdjudicatedRepresentativeCorpora({
      packet: assisted.packet,
      disposition: assistedDisposition,
      publicKey: assistedPublicKey,
      au3PackHash: representativeTestHash('au3-pack'),
      m11PackHash: representativeTestHash('m11-pack'),
      reviewPolicy: assisted.reviewPolicy,
      trustedReviewerRegistry: assisted.trustedReviewerRegistry,
      expectedTenantId: 'tenant-a',
      expectedBuildIdentityHash: assisted.reviewPolicy.evaluation_identity.build_identity_hash,
    })

    expect(blindDisposition.dispositions.map((item) => item.disposition)).toEqual(
      assistedDisposition.dispositions.map((item) => item.disposition)
    )
    expect(blindReview.adjudication_method).toBe('blind_human')
    expect(assistedReview.adjudication_method).toBe('approved_model_with_human_audit')
    expect(blindReview.review_protocol_hash).not.toBe(assistedReview.review_protocol_hash)
    expect(blindReview.au3?.corpus.provenance.adjudication.blindness_proven).toBe(true)
    expect(
      assistedReview.au3?.corpus.provenance.adjudication.review_protocol.blindness_proven
    ).toBe(false)
  })

  it('rejects a signed relabeling and a disposition with a missing method', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const { packet, reviewPolicy, trustedReviewerRegistry } = await representativePacketFixture(
      publicKey,
      { adjudicationMethod: 'blind_human' }
    )
    const valid = signRepresentativePacket(packet, privateKey)
    const relabeledUnsigned = {
      ...valid,
      adjudication_method: 'approved_model_with_human_audit' as const,
      signature: { ...valid.signature, value_base64: '' },
    }
    const relabeled = {
      ...relabeledUnsigned,
      signature: {
        ...relabeledUnsigned.signature,
        value_base64: sign(
          null,
          Buffer.from(canonicalSignedDispositionPayload(relabeledUnsigned), 'utf8'),
          privateKey
        ).toString('base64'),
      },
    }

    expect(() =>
      materializeAdjudicatedRepresentativeCorpora({
        packet,
        disposition: relabeled,
        publicKey,
        au3PackHash: representativeTestHash('au3-pack'),
        m11PackHash: representativeTestHash('m11-pack'),
        reviewPolicy,
        trustedReviewerRegistry,
        expectedTenantId: 'tenant-a',
        expectedBuildIdentityHash: reviewPolicy.evaluation_identity.build_identity_hash,
      })
    ).toThrow(/method or protocol binding/i)

    const missingMethod = { ...valid, adjudication_method: undefined } as unknown as typeof valid
    expect(() =>
      materializeAdjudicatedRepresentativeCorpora({
        packet,
        disposition: missingMethod as typeof valid,
        publicKey,
        au3PackHash: representativeTestHash('au3-pack'),
        m11PackHash: representativeTestHash('m11-pack'),
        reviewPolicy,
        trustedReviewerRegistry,
        expectedTenantId: 'tenant-a',
        expectedBuildIdentityHash: reviewPolicy.evaluation_identity.build_identity_hash,
      })
    ).toThrow(/adjudication_method/i)
  })

  it('fails closed when a blind protocol artifact does not prove blindness', async () => {
    const protocol = representativeTestReviewProtocol('blind_human')
    const withoutBlindnessProof = {
      ...protocol,
      blindness_proven: false as const,
    }

    expect(() => representativeAdjudicationProtocolSchema.parse(withoutBlindnessProof)).toThrow()
    const { publicKey } = generateKeyPairSync('ed25519')
    const { reviewPolicy } = await representativePacketFixture(publicKey)
    expect(() =>
      representativeReviewPolicySchema.parse({
        ...reviewPolicy,
        review_protocol: withoutBlindnessProof,
        review_protocol_hash: representativeTestHash(withoutBlindnessProof),
      })
    ).toThrow()
  })

  it('rejects a packet relabeled to an assisted method after the operator protocol was pinned', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const { packet, reviewPolicy, trustedReviewerRegistry } = await representativePacketFixture(
      publicKey,
      { adjudicationMethod: 'blind_human' }
    )
    const { packet_hash: ignoredPacketHash, ...packetWithoutHash } = packet
    void ignoredPacketHash
    const relabeledPacket = rehashRepresentativePacket({
      ...packetWithoutHash,
      adjudication_method: 'approved_model_with_human_audit',
    })
    const disposition = signRepresentativePacket(relabeledPacket, privateKey)

    expect(() =>
      materializeAdjudicatedRepresentativeCorpora({
        packet: relabeledPacket,
        disposition,
        publicKey,
        au3PackHash: representativeTestHash('au3-pack'),
        m11PackHash: representativeTestHash('m11-pack'),
        reviewPolicy,
        trustedReviewerRegistry,
        expectedTenantId: 'tenant-a',
        expectedBuildIdentityHash: reviewPolicy.evaluation_identity.build_identity_hash,
      })
    ).toThrow(/method|protocol|integrity/i)
  })
})
