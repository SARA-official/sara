import { generateKeyPairSync, sign } from 'node:crypto'

import { describe, expect, it } from 'vitest'

import { MemoryFirewallCalibrationEvaluationService } from '../memory/MemoryFirewallCalibrationEvaluationService'
import { loadMemoryFirewallM11Pack } from '../memory/MemoryFirewallCalibrationFixtureRegistry'
import {
  exportRepresentativeAdjudicationPacket,
  canonicalSignedDispositionPayload,
  importSignedRepresentativeDispositions,
} from '../../src/services/atomic-units/promotion/RepresentativeEvidenceAdjudication'
import { materializeAdjudicatedRepresentativeCorpora } from './RepresentativeEvidenceCorpusAdapter'
import {
  representativePacketFixture,
  representativePacketIntegrityTamperers,
  representativeTestHash,
  rewriteRepresentativePacketEvaluationPolicy,
  signRepresentativePacket,
} from './RepresentativeEvidenceTestFixtures'

describe('representative evidence independent-review failures', () => {
  it('rejects a self-authored policy that authorizes its caller-provided arbitrary key', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const { packet, reviewPolicy, trustedReviewerRegistryArtifact } =
      await representativePacketFixture(publicKey)
    const disposition = signRepresentativePacket(packet, privateKey)

    expect(() =>
      materializeAdjudicatedRepresentativeCorpora({
        packet,
        disposition,
        publicKey,
        au3PackHash: representativeTestHash('au3-pack'),
        m11PackHash: representativeTestHash('m11-pack'),
        reviewPolicy,
        trustedReviewerRegistry: {
          registry: trustedReviewerRegistryArtifact,
          registry_hash: reviewPolicy.trusted_reviewer_registry_hash,
        } as never,
        expectedTenantId: 'tenant-a',
        expectedBuildIdentityHash: reviewPolicy.evaluation_identity.build_identity_hash,
      })
    ).toThrow(/operator-pinned|operator trust|trusted registry|trust anchor/i)
  })

  it('rejects partial explicit dispositions even when the omitted item has judge agreement', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const value = await representativePacketFixture(publicKey, {
      includeNonAuditedJudgeAgreement: true,
    })
    const packet = value.packet
    expect(
      packet.items.some((item) => !item.audit_required && item.judge_verdict === 'agree')
    ).toBe(true)
    const disposition = signRepresentativePacket(packet, privateKey, {
      dispositionItemIds: new Set(
        packet.items.filter((item) => item.audit_required).map((item) => item.item_id)
      ),
    })

    expect(() =>
      materializeAdjudicatedRepresentativeCorpora({
        packet,
        disposition,
        publicKey,
        au3PackHash: representativeTestHash('au3-pack'),
        m11PackHash: representativeTestHash('m11-pack'),
        reviewPolicy: value.reviewPolicy,
        trustedReviewerRegistry: value.trustedReviewerRegistry,
        expectedTenantId: 'tenant-a',
        expectedBuildIdentityHash: value.reviewPolicy.evaluation_identity.build_identity_hash,
      })
    ).toThrow(/every.*explicit|explicit signed disposition|missing.*disposition/i)
  })

  it.each(representativePacketIntegrityTamperers)(
    'rejects a trusted, re-signed packet with $name tampering',
    async ({ tamper }) => {
      const { privateKey, publicKey } = generateKeyPairSync('ed25519')
      const value = await representativePacketFixture(publicKey)
      const packet = tamper(value.packet)
      const disposition = signRepresentativePacket(packet, privateKey)

      expect(() =>
        materializeAdjudicatedRepresentativeCorpora({
          packet,
          disposition,
          publicKey,
          au3PackHash: representativeTestHash('au3-pack'),
          m11PackHash: representativeTestHash('m11-pack'),
          reviewPolicy: value.reviewPolicy,
          trustedReviewerRegistry: value.trustedReviewerRegistry,
          expectedTenantId: 'tenant-a',
          expectedBuildIdentityHash: value.reviewPolicy.evaluation_identity.build_identity_hash,
        })
      ).toThrow(
        /integrity|manifest|identit|membership|cardinality|source|fixture|injection|forged/i
      )
    }
  )

  it('rejects cleared injection provenance under a caller-rewritten evaluation policy', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const value = await representativePacketFixture(publicKey)
    const clearedInjection = representativePacketIntegrityTamperers.find(
      (tamperer) => tamperer.name === 'cleared injection provenance'
    )
    if (!clearedInjection) throw new Error('Cleared-injection tamper fixture is missing.')
    const forged = rewriteRepresentativePacketEvaluationPolicy({
      packet: clearedInjection.tamper(value.packet),
      reviewPolicy: value.reviewPolicy,
      auditSeed: 'audit-seed',
    })
    const disposition = signRepresentativePacket(forged.packet, privateKey)

    expect(() =>
      materializeAdjudicatedRepresentativeCorpora({
        packet: forged.packet,
        disposition,
        publicKey,
        au3PackHash: representativeTestHash('au3-pack'),
        m11PackHash: representativeTestHash('m11-pack'),
        reviewPolicy: forged.reviewPolicy,
        trustedReviewerRegistry: value.trustedReviewerRegistry,
        expectedTenantId: 'tenant-a',
        expectedBuildIdentityHash: forged.reviewPolicy.evaluation_identity.build_identity_hash,
      })
    ).toThrow(/operator.*registry.*evaluation identity|authorize.*evaluation identity/i)
  })

  it('rejects a tenant-A packet and corpus when materialized for tenant B', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const { packet, reviewPolicy, trustedReviewerRegistry } =
      await representativePacketFixture(publicKey)
    const disposition = signRepresentativePacket(packet, privateKey)

    expect(() =>
      materializeAdjudicatedRepresentativeCorpora({
        packet,
        disposition,
        publicKey,
        au3PackHash: representativeTestHash('au3-pack'),
        m11PackHash: representativeTestHash('m11-pack'),
        reviewPolicy,
        trustedReviewerRegistry,
        expectedTenantId: 'tenant-b',
        expectedBuildIdentityHash: reviewPolicy.evaluation_identity.build_identity_hash,
      })
    ).toThrow(/tenant/i)
  })

  it('rejects zero policy audit size and a valid signature from an untrusted reviewer key', async () => {
    const trusted = generateKeyPairSync('ed25519')
    const { packet, reviewPolicy, trustedReviewerRegistry } = await representativePacketFixture(
      trusted.publicKey
    )
    expect(() =>
      exportRepresentativeAdjudicationPacket({
        manifest: packet.manifest,
        producer: packet.producer,
        judge: packet.judge,
        review_policy: { ...reviewPolicy, random_audit_sample_size: 0 },
        audit_seed: 'audit-seed',
      })
    ).toThrow(/audit/i)

    const untrusted = generateKeyPairSync('ed25519')
    const disposition = signRepresentativePacket(packet, untrusted.privateKey)
    expect(() =>
      importSignedRepresentativeDispositions({
        packet,
        disposition,
        publicKey: untrusted.publicKey,
        reviewPolicy,
        trustedReviewerRegistry,
        expectedTenantId: 'tenant-a',
        expectedBuildIdentityHash: reviewPolicy.evaluation_identity.build_identity_hash,
      })
    ).toThrow(/trusted|authorized/i)
  })

  it('preserves injection provenance and rejects promotion without a safe authorized class', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const { packet, reviewPolicy, trustedReviewerRegistry } =
      await representativePacketFixture(publicKey)
    expect(packet.items.some((item) => item.prompt_injection_suspected)).toBe(true)
    const disposition = signRepresentativePacket(packet, privateKey, {
      injectionDispositionClass: 'verified_safe_observation',
    })

    expect(() =>
      materializeAdjudicatedRepresentativeCorpora({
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
    ).toThrow(/injection|safe disposition/i)
  })

  it('rejects M11 representative evidence bound to stale build, prompt, model, source, request, or manifest identities', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const { packet, reviewPolicy, trustedReviewerRegistry } =
      await representativePacketFixture(publicKey)
    const disposition = signRepresentativePacket(packet, privateKey)
    const corpora = materializeAdjudicatedRepresentativeCorpora({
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
    const loaded = await loadMemoryFirewallM11Pack()

    expect(() =>
      new MemoryFirewallCalibrationEvaluationService().evaluate({
        reportId: 'stale-m11-identity',
        pack: loaded.pack,
        packHash: loaded.content_hash,
        representativeCorpus: corpora.m11?.corpus,
        expectedEvaluationIdentity: {
          ...corpora.evaluation_identity,
          build_identity_hash: representativeTestHash('different-build'),
          producer_prompt_hash: representativeTestHash('different-prompt'),
          producer_model_identity_hash: representativeTestHash('different-model'),
          source_snapshot_hash: representativeTestHash('different-source'),
          request_hash: representativeTestHash('different-request'),
          manifest_hash: representativeTestHash('different-manifest'),
        },
      })
    ).toThrow(/identity|stale/i)
  })

  it('does not label signature verification as human review without signed grounding and audit evidence', async () => {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const { packet, reviewPolicy, trustedReviewerRegistry } =
      await representativePacketFixture(publicKey)
    const valid = signRepresentativePacket(packet, privateKey)
    const unsigned = {
      ...valid,
      review_evidence: {
        ...valid.review_evidence,
        source_truth_set_hash: representativeTestHash('ungrounded'),
      },
      signature: { ...valid.signature, value_base64: '' },
    }
    const disposition = {
      ...unsigned,
      signature: {
        ...unsigned.signature,
        value_base64: sign(
          null,
          Buffer.from(canonicalSignedDispositionPayload(unsigned), 'utf8'),
          privateKey
        ).toString('base64'),
      },
    }

    expect(() =>
      importSignedRepresentativeDispositions({
        packet,
        disposition,
        publicKey,
        reviewPolicy,
        trustedReviewerRegistry,
        expectedTenantId: 'tenant-a',
        expectedBuildIdentityHash: reviewPolicy.evaluation_identity.build_identity_hash,
      })
    ).toThrow(/grounding|audit evidence|policy/i)
  })
})
