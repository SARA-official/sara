import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto'
import { getGeneralEncryptionKeyRing } from '../../security/VersionedKeyRing'

const REFERENCE_VERSION = 1
const ALGORITHM = 'aes-256-gcm'
const IV_BYTES = 12
const TAG_BYTES = 16

export type ReviewCenterReferenceKind = 'capability' | 'atomic_object' | 'atomic_target'

interface ReviewCenterReferencePayload {
  v: typeof REFERENCE_VERSION
  tenantId: string
  kind: ReviewCenterReferenceKind
  values: string[]
}

export class ReviewCenterReferenceError extends Error {
  constructor(message = 'The Review Center reference is invalid or no longer usable.') {
    super(message)
    this.name = 'ReviewCenterReferenceError'
  }
}

/**
 * Keeps database and provider identifiers out of browser-facing URLs while
 * binding every reference to one tenant and one semantic reference kind.
 */
export class ReviewCenterReferenceCodec {
  private readonly key: Buffer

  constructor(secret: string = referenceSecret()) {
    if (secret.length < 32) {
      throw new Error('Review Center reference encryption requires a 32-character platform secret.')
    }
    this.key = Buffer.from(
      hkdfSync(
        'sha256',
        Buffer.from(secret, 'utf8'),
        Buffer.from('sara-review-center-reference-v1', 'utf8'),
        Buffer.from('opaque-browser-reference', 'utf8'),
        32
      )
    )
  }

  encode(input: {
    tenantId: string
    kind: ReviewCenterReferenceKind
    values: readonly string[]
  }): string {
    const payload: ReviewCenterReferencePayload = {
      v: REFERENCE_VERSION,
      tenantId: required(input.tenantId),
      kind: input.kind,
      values: input.values.map(required),
    }
    if (payload.values.length === 0 || payload.values.length > 4) {
      throw new ReviewCenterReferenceError()
    }
    const iv = randomBytes(IV_BYTES)
    const cipher = createCipheriv(ALGORITHM, this.key, iv)
    const ciphertext = Buffer.concat([
      cipher.update(JSON.stringify(payload), 'utf8'),
      cipher.final(),
    ])
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url')
  }

  decode(input: {
    reference: string
    tenantId: string
    kind: ReviewCenterReferenceKind
  }): readonly string[] {
    try {
      const reference = required(input.reference)
      if (reference !== input.reference) throw new ReviewCenterReferenceError()
      const token = Buffer.from(reference, 'base64url')
      if (token.toString('base64url') !== reference) throw new ReviewCenterReferenceError()
      if (token.length <= IV_BYTES + TAG_BYTES) throw new ReviewCenterReferenceError()
      const iv = token.subarray(0, IV_BYTES)
      const tag = token.subarray(IV_BYTES, IV_BYTES + TAG_BYTES)
      const ciphertext = token.subarray(IV_BYTES + TAG_BYTES)
      const decipher = createDecipheriv(ALGORITHM, this.key, iv)
      decipher.setAuthTag(tag)
      const payload = JSON.parse(
        Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8')
      ) as Partial<ReviewCenterReferencePayload>
      if (
        payload.v !== REFERENCE_VERSION ||
        payload.tenantId !== required(input.tenantId) ||
        payload.kind !== input.kind ||
        !Array.isArray(payload.values) ||
        payload.values.length === 0 ||
        payload.values.length > 4 ||
        !payload.values.every((value) => typeof value === 'string' && value.trim().length > 0)
      ) {
        throw new ReviewCenterReferenceError()
      }
      return payload.values
    } catch (error) {
      if (error instanceof ReviewCenterReferenceError) throw error
      throw new ReviewCenterReferenceError()
    }
  }
}

function required(value: string): string {
  const normalized = value.trim()
  if (!normalized) throw new ReviewCenterReferenceError()
  return normalized
}

function referenceSecret(): string {
  const secret = getGeneralEncryptionKeyRing().activeKey()
  if (!secret) {
    throw new Error(
      'A platform encryption or session secret is required for Review Center references.'
    )
  }
  return secret
}

let referenceCodec: ReviewCenterReferenceCodec | null = null

export function getReviewCenterReferenceCodec(): ReviewCenterReferenceCodec {
  referenceCodec ??= new ReviewCenterReferenceCodec()
  return referenceCodec
}
