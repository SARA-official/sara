import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
  sign as ed25519Sign,
} from 'node:crypto'

import { representativePublicKeyFingerprint } from '../atomic-units/promotion/RepresentativeEvidenceAdjudication'
import { tenantAccessService } from '../TenantAccessService'
import type { ReviewerKeyMetadata } from './contracts'
import type {
  ReviewCenterRepository,
  ReviewCenterReviewerKeyRecord,
} from './ReviewCenterRepository'

const WRAPPING_KEY_VERSION = 'platform-encryption-key.v1'

export interface ReviewCenterKeyCipher {
  encrypt(plaintext: string): Promise<string>
  decrypt(ciphertext: string): Promise<string>
}

export interface ReviewCenterDecisionSigner {
  sign(input: { tenantId: string; reviewerUserId: string; canonicalPayload: string }): Promise<{
    keyEnvelopeId: string
    keyId: string
    publicKeyFingerprint: string
    signatureBase64: string
  }>
}

export interface ReviewCenterReviewerMembershipDirectory {
  listMemberships(userId: string): Promise<Array<{ tenant_id: string }>>
}

export class ReviewCenterSigningError extends Error {
  constructor(
    readonly code: string,
    message: string
  ) {
    super(message)
    this.name = 'ReviewCenterSigningError'
  }
}

/** Uses the existing platform encryption boundary without loading it during tests/import. */
export class ExistingReviewCenterKeyCipher implements ReviewCenterKeyCipher {
  async encrypt(plaintext: string): Promise<string> {
    const { encryptionService } = await import('../EncryptionService')
    return encryptionService.encrypt(plaintext)
  }

  async decrypt(ciphertext: string): Promise<string> {
    const { encryptionService } = await import('../EncryptionService')
    return encryptionService.decrypt(ciphertext)
  }
}

export class ManagedReviewCenterDecisionSigner implements ReviewCenterDecisionSigner {
  constructor(
    private readonly repository: ReviewCenterRepository,
    private readonly cipher: ReviewCenterKeyCipher = new ExistingReviewCenterKeyCipher()
  ) {}

  async sign(input: {
    tenantId: string
    reviewerUserId: string
    canonicalPayload: string
  }): Promise<{
    keyEnvelopeId: string
    keyId: string
    publicKeyFingerprint: string
    signatureBase64: string
  }> {
    const key = await this.repository.getActiveReviewerKey({
      tenantId: input.tenantId,
      reviewerUserId: input.reviewerUserId,
    })
    if (!key) {
      throw new ReviewCenterSigningError(
        'REVIEWER_KEY_NOT_ENROLLED',
        'No active reviewer signing key is enrolled. A platform administrator must enroll one before finalization.'
      )
    }
    assertUsablePublicKey(key)

    let privatePemBytes: Buffer | null = null
    try {
      privatePemBytes = Buffer.from(await this.cipher.decrypt(key.encryptedPrivateKey), 'utf8')
      const privateKey = createPrivateKey(privatePemBytes)
      if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') {
        throw new ReviewCenterSigningError(
          'REVIEWER_KEY_INVALID',
          'The enrolled reviewer private key is not a valid Ed25519 key.'
        )
      }
      const signature = ed25519Sign(null, Buffer.from(input.canonicalPayload, 'utf8'), privateKey)
      return {
        keyEnvelopeId: key.id,
        keyId: key.keyId,
        publicKeyFingerprint: key.publicKeyFingerprint,
        signatureBase64: signature.toString('base64'),
      }
    } catch (error) {
      if (error instanceof ReviewCenterSigningError) throw error
      throw new ReviewCenterSigningError(
        'REVIEWER_KEY_DECRYPTION_FAILED',
        'The enrolled reviewer signing key could not be decrypted safely.'
      )
    } finally {
      privatePemBytes?.fill(0)
    }
  }
}

export class ReviewCenterReviewerKeyService {
  constructor(
    private readonly repository: ReviewCenterRepository,
    private readonly cipher: ReviewCenterKeyCipher = new ExistingReviewCenterKeyCipher(),
    private readonly now: () => Date = () => new Date(),
    private readonly memberships: ReviewCenterReviewerMembershipDirectory = tenantAccessService
  ) {}

  async list(input: { tenantId: string }): Promise<ReviewerKeyMetadata[]> {
    const keys = await this.repository.listReviewerKeys(input)
    return keys.map(toReviewerKeyMetadata)
  }

  async enroll(input: {
    tenantId: string
    reviewerUserId: string
    actorUserId: string
    rotateExisting: boolean
    reason?: string
  }): Promise<ReviewerKeyMetadata> {
    const memberships = await this.memberships.listMemberships(input.reviewerUserId)
    if (!memberships.some((membership) => membership.tenant_id === input.tenantId)) {
      throw new ReviewCenterSigningError(
        'REVIEWER_TENANT_MEMBERSHIP_REQUIRED',
        'The reviewer must have an active membership in the selected tenant before a signing key can be enrolled.'
      )
    }
    const { privateKey, publicKey } = generateKeyPairSync('ed25519')
    const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' })
    const privatePemBytes = Buffer.isBuffer(privatePem)
      ? privatePem
      : Buffer.from(privatePem, 'utf8')
    try {
      const publicKeyPem = publicKey.export({ type: 'spki', format: 'pem' }).toString()
      const fingerprint = representativePublicKeyFingerprint(publicKey)
      const encryptedPrivateKey = await this.cipher.encrypt(privatePemBytes.toString('utf8'))
      const record = await this.repository.enrollReviewerKey({
        id: randomUUID(),
        tenantId: input.tenantId,
        reviewerUserId: input.reviewerUserId,
        keyId: `reviewer-${input.reviewerUserId}-${randomUUID()}`,
        publicKeyPem,
        publicKeyFingerprint: fingerprint,
        encryptedPrivateKey,
        wrappingKeyVersion: WRAPPING_KEY_VERSION,
        createdBy: input.actorUserId,
        rotateExisting: input.rotateExisting,
        rotationReason: input.reason?.trim() || null,
        eventId: randomUUID(),
        now: this.now(),
      })
      return toReviewerKeyMetadata(record)
    } finally {
      privatePemBytes.fill(0)
    }
  }

  async revoke(input: {
    tenantId: string
    keyEnvelopeId: string
    actorUserId: string
    reason: string
  }): Promise<ReviewerKeyMetadata> {
    const record = await this.repository.revokeReviewerKey({
      id: randomUUID(),
      tenantId: input.tenantId,
      keyEnvelopeId: input.keyEnvelopeId,
      reason: input.reason,
      revokedBy: input.actorUserId,
      eventId: randomUUID(),
      now: this.now(),
    })
    return toReviewerKeyMetadata(record)
  }
}

function assertUsablePublicKey(record: ReviewCenterReviewerKeyRecord): void {
  if (record.revokedAt) {
    throw new ReviewCenterSigningError(
      'REVIEWER_KEY_REVOKED',
      'The reviewer signing key has been revoked.'
    )
  }
  try {
    const publicKey = createPublicKey(record.publicKeyPem)
    if (
      publicKey.asymmetricKeyType !== 'ed25519' ||
      representativePublicKeyFingerprint(publicKey) !== record.publicKeyFingerprint
    ) {
      throw new Error('fingerprint mismatch')
    }
  } catch {
    throw new ReviewCenterSigningError(
      'REVIEWER_KEY_INVALID',
      'The enrolled reviewer public key or fingerprint is invalid.'
    )
  }
}

function toReviewerKeyMetadata(record: ReviewCenterReviewerKeyRecord): ReviewerKeyMetadata {
  return {
    id: record.id,
    reviewerUserId: record.reviewerUserId,
    keyId: record.keyId,
    keyVersion: record.keyVersion,
    algorithm: 'ed25519',
    publicKeyFingerprint: record.publicKeyFingerprint,
    createdAt: record.createdAt.toISOString(),
    revokedAt: record.revokedAt?.toISOString() ?? null,
    revocationReason: record.revocationReason,
  }
}
