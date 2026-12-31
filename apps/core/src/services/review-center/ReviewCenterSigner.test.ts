import { createPublicKey, verify } from 'node:crypto'

import { describe, expect, it, vi } from 'vitest'

import type {
  EnrollReviewerKeyPersistenceInput,
  ReviewCenterRepository,
  ReviewCenterReviewerKeyRecord,
} from './ReviewCenterRepository'
import {
  ManagedReviewCenterDecisionSigner,
  ReviewCenterReviewerKeyService,
  ReviewCenterSigningError,
  type ReviewCenterKeyCipher,
} from './ReviewCenterSigner'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const REVIEWER_ID = '22222222-2222-4222-8222-222222222222'
const ACTOR_ID = '33333333-3333-4333-8333-333333333333'

class TestCipher implements ReviewCenterKeyCipher {
  async encrypt(plaintext: string): Promise<string> {
    return `test-envelope:${Buffer.from(plaintext, 'utf8').toString('base64')}`
  }

  async decrypt(ciphertext: string): Promise<string> {
    const prefix = 'test-envelope:'
    if (!ciphertext.startsWith(prefix)) throw new Error('Invalid test envelope.')
    return Buffer.from(ciphertext.slice(prefix.length), 'base64').toString('utf8')
  }
}

describe('managed Review Center reviewer signing keys', () => {
  it('enrolls encrypted Ed25519 material and signs without exposing the private key', async () => {
    let stored: ReviewCenterReviewerKeyRecord | null = null
    const repository = {
      enrollReviewerKey: async (input: EnrollReviewerKeyPersistenceInput) => {
        stored = {
          id: input.id,
          tenantId: input.tenantId,
          reviewerUserId: input.reviewerUserId,
          keyId: input.keyId,
          keyVersion: 1,
          algorithm: 'ed25519' as const,
          publicKeyPem: input.publicKeyPem,
          publicKeyFingerprint: input.publicKeyFingerprint,
          encryptedPrivateKey: input.encryptedPrivateKey,
          wrappingKeyVersion: input.wrappingKeyVersion,
          createdBy: input.createdBy,
          createdAt: input.now,
          revokedAt: null,
          revocationReason: null,
        }
        return stored
      },
      getActiveReviewerKey: async () => stored,
    } as unknown as ReviewCenterRepository
    const cipher = new TestCipher()
    const keyService = new ReviewCenterReviewerKeyService(
      repository,
      cipher,
      () => new Date('2026-07-15T10:00:00.000Z'),
      { listMemberships: async () => [{ tenant_id: TENANT_ID }] }
    )

    const metadata = await keyService.enroll({
      tenantId: TENANT_ID,
      reviewerUserId: REVIEWER_ID,
      actorUserId: ACTOR_ID,
      rotateExisting: false,
    })

    expect(stored).not.toBeNull()
    expect(stored!.encryptedPrivateKey).toMatch(/^test-envelope:/)
    expect(stored!.encryptedPrivateKey).not.toContain('PRIVATE KEY')
    expect(JSON.stringify(metadata)).not.toMatch(/private|encrypted|pem/i)

    const payload = '{"schema":"sara.review-center.test.v1"}'
    const signed = await new ManagedReviewCenterDecisionSigner(repository, cipher).sign({
      tenantId: TENANT_ID,
      reviewerUserId: REVIEWER_ID,
      canonicalPayload: payload,
    })
    expect(signed.publicKeyFingerprint).toBe(metadata.publicKeyFingerprint)
    expect(
      verify(
        null,
        Buffer.from(payload, 'utf8'),
        createPublicKey(stored!.publicKeyPem),
        Buffer.from(signed.signatureBase64, 'base64')
      )
    ).toBe(true)
  })

  it('returns an actionable not-enrolled state instead of using a test-only signer', async () => {
    const repository = {
      getActiveReviewerKey: async () => null,
    } as unknown as ReviewCenterRepository
    const signer = new ManagedReviewCenterDecisionSigner(repository, new TestCipher())

    await expect(
      signer.sign({
        tenantId: TENANT_ID,
        reviewerUserId: REVIEWER_ID,
        canonicalPayload: '{}',
      })
    ).rejects.toEqual(
      expect.objectContaining<Partial<ReviewCenterSigningError>>({
        code: 'REVIEWER_KEY_NOT_ENROLLED',
      })
    )
  })

  it('rejects key enrollment when the reviewer is not a member of the selected tenant', async () => {
    const enrollReviewerKey = vi.fn()
    const repository = { enrollReviewerKey } as unknown as ReviewCenterRepository
    const keyService = new ReviewCenterReviewerKeyService(
      repository,
      new TestCipher(),
      () => new Date('2026-07-15T10:00:00.000Z'),
      { listMemberships: async () => [{ tenant_id: '44444444-4444-4444-8444-444444444444' }] }
    )

    await expect(
      keyService.enroll({
        tenantId: TENANT_ID,
        reviewerUserId: REVIEWER_ID,
        actorUserId: ACTOR_ID,
        rotateExisting: false,
      })
    ).rejects.toEqual(
      expect.objectContaining<Partial<ReviewCenterSigningError>>({
        code: 'REVIEWER_TENANT_MEMBERSHIP_REQUIRED',
      })
    )
    expect(enrollReviewerKey).not.toHaveBeenCalled()
  })
})
