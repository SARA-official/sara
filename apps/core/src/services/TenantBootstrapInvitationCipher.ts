import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'

import { getGeneralEncryptionKeyRing, type VersionedKeyRing } from '../security/VersionedKeyRing'
import { encryptionService, parseGeneralCiphertextEnvelope } from './EncryptionService'
import { OperationError } from '../utils/errors'

export interface GeneralInvitationCipher {
  encrypt(value: string): Promise<string>
  decrypt(value: string): Promise<string>
  activeKeyVersion(): string
  legacyKeyVersion(): string | null
}

const LEGACY_INVITATION_VERSION = 1

function legacyInvitationKey(keyRing: VersionedKeyRing): Buffer {
  return createHash('sha256').update(`tenant-bootstrap:${keyRing.legacyKey()}`).digest()
}

function encryptLegacyInvitationToken(token: string, keyRing: VersionedKeyRing): string {
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', legacyInvitationKey(keyRing), iv)
  const ciphertext = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()])
  return Buffer.concat([
    Buffer.from([LEGACY_INVITATION_VERSION]),
    iv,
    cipher.getAuthTag(),
    ciphertext,
  ]).toString('base64url')
}

function parseLegacyInvitationToken(packed: string): Buffer | null {
  const value = Buffer.from(packed, 'base64url')
  return value.length >= 30 && value[0] === LEGACY_INVITATION_VERSION ? value : null
}

export function assertGeneralInvitationCipherKeyRingAuthority(
  cipher: GeneralInvitationCipher,
  keyRing: VersionedKeyRing
): void {
  if (
    cipher.activeKeyVersion() !== keyRing.activeVersion ||
    cipher.legacyKeyVersion() !== keyRing.legacyVersion
  ) {
    throw new Error('general invitation cipher does not match the designated key ring')
  }
}

export async function encryptTenantBootstrapInvitationToken(
  token: string,
  cipher: GeneralInvitationCipher = encryptionService,
  keyRing: VersionedKeyRing = getGeneralEncryptionKeyRing()
): Promise<string> {
  // The shared-reader bridge must preserve the invitation-specific historical
  // format. Pre-bridge production readers cannot parse pgcrypto payloads or the
  // versioned general envelope used after every reader has upgraded.
  if (keyRing.source === 'legacy-env-bridge') {
    return encryptLegacyInvitationToken(token, keyRing)
  }
  assertGeneralInvitationCipherKeyRingAuthority(cipher, keyRing)
  const ciphertext = await cipher.encrypt(token)
  const envelope = parseGeneralCiphertextEnvelope(ciphertext)
  if (!envelope || envelope.keyVersion !== keyRing.activeVersion) {
    throw new Error('general invitation cipher did not write the active versioned envelope')
  }
  return ciphertext
}

export async function decryptTenantBootstrapInvitationToken(
  packed: string,
  cipher: GeneralInvitationCipher = encryptionService,
  keyRing: VersionedKeyRing = getGeneralEncryptionKeyRing()
): Promise<string> {
  try {
    if (packed.startsWith('sara-general:')) {
      assertGeneralInvitationCipherKeyRingAuthority(cipher, keyRing)
      return await cipher.decrypt(packed)
    }

    const legacyInvitation = parseLegacyInvitationToken(packed)
    if (legacyInvitation) {
      // Pre-key-ring tenant bootstrap format. It is tied to the one designated
      // legacy general key and is never attempted with the active or other keys.
      const decipher = createDecipheriv(
        'aes-256-gcm',
        legacyInvitationKey(keyRing),
        legacyInvitation.subarray(1, 13)
      )
      decipher.setAuthTag(legacyInvitation.subarray(13, 29))
      return Buffer.concat([
        decipher.update(legacyInvitation.subarray(29)),
        decipher.final(),
      ]).toString('utf8')
    }

    // The first shared-reader bridge release briefly emitted historical
    // unversioned pgcrypto payloads for invitations. Keep that bounded format
    // readable through the generic cipher, which uses only the designated
    // legacy key for unversioned ciphertext.
    assertGeneralInvitationCipherKeyRingAuthority(cipher, keyRing)
    return await cipher.decrypt(packed)
  } catch {
    throw new OperationError('Invitation material is invalid', 'INVITATION_DECRYPT_FAILED', 500)
  }
}

export async function assertTenantBootstrapInvitationCipherReady(
  cipher: GeneralInvitationCipher = encryptionService,
  keyRing?: VersionedKeyRing
): Promise<void> {
  try {
    const resolvedKeyRing = keyRing ?? getGeneralEncryptionKeyRing()
    const probe = randomBytes(32).toString('base64url')
    const ciphertext = await encryptTenantBootstrapInvitationToken(probe, cipher, resolvedKeyRing)
    const plaintext = await decryptTenantBootstrapInvitationToken(
      ciphertext,
      cipher,
      resolvedKeyRing
    )
    if (plaintext !== probe) throw new Error('tenant bootstrap invitation round trip mismatched')
  } catch {
    throw new OperationError(
      'Tenant bootstrap cryptography is unavailable',
      'BOOTSTRAP_CRYPTO_UNAVAILABLE',
      503
    )
  }
}
