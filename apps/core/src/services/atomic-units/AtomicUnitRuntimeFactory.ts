import { createHash } from 'node:crypto'
import type { Kysely } from 'kysely'

import type { Database } from '../../config/database'
import {
  Aes256GcmFingerprintKeyEncryptionBoundary,
  KyselyTenantFingerprintKeyStore,
} from './AtomicUnitFingerprintKeyInfrastructure'
import { AtomicUnitFingerprintService } from './AtomicUnitFingerprintService'

export const ATOMIC_UNIT_FINGERPRINT_WRAPPING_KEY_VERSION = 'platform-v1' as const
export const ATOMIC_UNIT_FINGERPRINT_WRAPPING_KEY_VERSION_V2 = 'platform-v2' as const

type FingerprintKeyEnvironment = {
  readonly ATOMIC_UNIT_FINGERPRINT_KEK_V1?: string
  readonly ATOMIC_UNIT_FINGERPRINT_KEK_V2?: string
}

export interface AtomicUnitFingerprintRuntime {
  readonly fingerprints: AtomicUnitFingerprintService
  ensureTenantKey(tenantId: string): Promise<void>
}

export function createAtomicUnitFingerprintRuntime(
  db: Kysely<Database>,
  envSource?: FingerprintKeyEnvironment,
  scope?: 'single-write'
): AtomicUnitFingerprintRuntime {
  const v1 = decodeWrappingKey(
    envSource?.ATOMIC_UNIT_FINGERPRINT_KEK_V1 ?? process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V1,
    'ATOMIC_UNIT_FINGERPRINT_KEK_V1'
  )
  const v2 = decodeWrappingKey(
    envSource?.ATOMIC_UNIT_FINGERPRINT_KEK_V2 ?? process.env.ATOMIC_UNIT_FINGERPRINT_KEK_V2,
    'ATOMIC_UNIT_FINGERPRINT_KEK_V2'
  )
  if (!v1 && !v2) {
    throw new Error(
      'ATOMIC_UNIT_FINGERPRINT_KEK_V1 or ATOMIC_UNIT_FINGERPRINT_KEK_V2 is required for Atomic Unit shadow execution.'
    )
  }
  const activeVersion = v2
    ? ATOMIC_UNIT_FINGERPRINT_WRAPPING_KEY_VERSION_V2
    : ATOMIC_UNIT_FINGERPRINT_WRAPPING_KEY_VERSION

  const boundary = new Aes256GcmFingerprintKeyEncryptionBoundary({
    resolve(version) {
      switch (version) {
        case ATOMIC_UNIT_FINGERPRINT_WRAPPING_KEY_VERSION:
          if (v1) return v1
          throw new Error('ATOMIC_UNIT_FINGERPRINT_KEK_V1 is not configured.')
        case ATOMIC_UNIT_FINGERPRINT_WRAPPING_KEY_VERSION_V2:
          if (v2) return v2
          throw new Error('ATOMIC_UNIT_FINGERPRINT_KEK_V2 is not configured.')
        default:
          throw new Error(`Unknown Atomic Unit fingerprint wrapping-key version: ${version}`)
      }
    },
  })
  const fingerprints = new AtomicUnitFingerprintService(
    new KyselyTenantFingerprintKeyStore(db, scope),
    boundary
  )
  return {
    fingerprints,
    async ensureTenantKey(tenantId: string) {
      await fingerprints.provisionTenantKey(tenantId, activeVersion)
    },
  }
}

function decodeWrappingKey(
  value: string | undefined,
  variable: keyof FingerprintKeyEnvironment
): Buffer | undefined {
  const encoded = value?.trim()
  if (!encoded) return undefined
  const key = /^[a-f0-9]{64}$/i.test(encoded)
    ? Buffer.from(encoded, 'hex')
    : Buffer.from(encoded, 'base64url')
  if (key.length !== 32 || key.every((byte) => byte === 0)) {
    key.fill(0)
    throw new Error(`${variable} must encode exactly 32 non-zero bytes.`)
  }
  const isolated = Buffer.from(key)
  key.fill(0)
  return isolated
}

export function atomicUnitShadowArtifactFingerprint(value: unknown): string {
  return createHash('sha256')
    .update('sara.atomic-unit-shadow-artifact.v1\0')
    .update(JSON.stringify(value))
    .digest('hex')
}
