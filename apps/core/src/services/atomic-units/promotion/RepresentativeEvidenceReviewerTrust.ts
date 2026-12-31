import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import {
  representativeTrustedReviewerRegistrySchema,
  type RepresentativeTrustedReviewerRegistry,
} from './RepresentativeEvidenceAdjudicationContracts'
import { hashRepresentativeEvidence } from './RepresentativeEvidenceContracts'

export const REPRESENTATIVE_TRUSTED_REVIEWER_REGISTRY_PATH_ENV =
  'SARA_AU3_TRUSTED_REVIEWER_REGISTRY_PATH' as const
export const REPRESENTATIVE_TRUSTED_REVIEWER_REGISTRY_HASH_ENV =
  'SARA_AU3_TRUSTED_REVIEWER_REGISTRY_SHA256' as const

const MAX_TRUSTED_REVIEWER_REGISTRY_BYTES = 256 * 1024
const verifiedRegistry = Symbol('verifiedRepresentativeReviewerRegistry')

export type VerifiedRepresentativeTrustedReviewerRegistry = Readonly<{
  registry: RepresentativeTrustedReviewerRegistry
  registry_hash: string
  readonly [verifiedRegistry]: true
}>

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) deepFreeze(child)
  }
  return value
}

export function verifyRepresentativeTrustedReviewerRegistry(input: {
  value: unknown
  expectedRegistryHash: string
  expectedTenantId: string
  expectedBuildIdentityHash: string
}): VerifiedRepresentativeTrustedReviewerRegistry {
  if (!/^[a-f0-9]{64}$/.test(input.expectedRegistryHash)) {
    throw new Error('Operator trusted reviewer registry hash must be a SHA-256 value.')
  }
  const registry = representativeTrustedReviewerRegistrySchema.parse(input.value)
  const registryHash = hashRepresentativeEvidence(registry)
  if (registryHash !== input.expectedRegistryHash) {
    throw new Error('Operator trusted reviewer registry does not match its pinned hash.')
  }
  if (registry.tenant_scope_hash !== hashRepresentativeEvidence(input.expectedTenantId)) {
    throw new Error('Operator trusted reviewer registry does not match the evaluated tenant.')
  }
  if (registry.build_identity_hash !== input.expectedBuildIdentityHash) {
    throw new Error('Operator trusted reviewer registry has a stale build identity.')
  }
  const result = { registry, registry_hash: registryHash } as {
    registry: RepresentativeTrustedReviewerRegistry
    registry_hash: string
    [verifiedRegistry]: true
  }
  Object.defineProperty(result, verifiedRegistry, {
    configurable: false,
    enumerable: false,
    value: true,
    writable: false,
  })
  return deepFreeze(result)
}

export function assertVerifiedRepresentativeTrustedReviewerRegistry(
  value: unknown
): asserts value is VerifiedRepresentativeTrustedReviewerRegistry {
  if (value === null || typeof value !== 'object' || !(verifiedRegistry in value)) {
    throw new Error('An operator-pinned trusted reviewer registry is required.')
  }
}

export async function loadOperatorTrustedReviewerRegistry(input: {
  expectedTenantId: string
  expectedBuildIdentityHash: string
  env?: NodeJS.ProcessEnv
}): Promise<VerifiedRepresentativeTrustedReviewerRegistry> {
  const env = input.env ?? process.env
  const path = env[REPRESENTATIVE_TRUSTED_REVIEWER_REGISTRY_PATH_ENV]?.trim()
  const expectedRegistryHash = env[REPRESENTATIVE_TRUSTED_REVIEWER_REGISTRY_HASH_ENV]?.trim()
  if (!path || !expectedRegistryHash) {
    throw new Error(
      `Operator trust requires ${REPRESENTATIVE_TRUSTED_REVIEWER_REGISTRY_PATH_ENV} and ${REPRESENTATIVE_TRUSTED_REVIEWER_REGISTRY_HASH_ENV}.`
    )
  }
  const bytes = await readFile(resolve(path))
  if (bytes.byteLength > MAX_TRUSTED_REVIEWER_REGISTRY_BYTES) {
    throw new Error(
      `Operator trusted reviewer registry exceeds ${MAX_TRUSTED_REVIEWER_REGISTRY_BYTES} bytes.`
    )
  }
  return verifyRepresentativeTrustedReviewerRegistry({
    value: JSON.parse(bytes.toString('utf8')),
    expectedRegistryHash,
    expectedTenantId: input.expectedTenantId,
    expectedBuildIdentityHash: input.expectedBuildIdentityHash,
  })
}
