import { createHash } from 'node:crypto'

export const PREPARED_ASSET_READINESS_CONTRACT_VERSION = 'prepared-asset-readiness.v1' as const

export type PreparedAssetRequirement = 'native_text' | 'ocr' | 'segments' | 'embedding' | 'visual'

export interface PreparedAssetReadinessIdentity {
  contractVersion: typeof PREPARED_ASSET_READINESS_CONTRACT_VERSION
  tenantId: string
  assetId: string
  assetVersionId: string
  assetVersionNumber: number
  requirement: PreparedAssetRequirement
  variant: string
  algorithmVersion: string
  configVersion: string
  sourceFingerprint: string
  inputFingerprint: string
}

export function assetVersionSourceFingerprint(input: {
  assetVersionId: string
  versionNumber: number
  checksum?: string | null
}): string {
  return input.checksum?.trim() || `asset-version:${input.assetVersionId}:${input.versionNumber}`
}

export function buildPreparedAssetReadinessIdentity(
  input: Omit<PreparedAssetReadinessIdentity, 'contractVersion' | 'inputFingerprint'>
): PreparedAssetReadinessIdentity {
  const versioned = {
    contractVersion: PREPARED_ASSET_READINESS_CONTRACT_VERSION,
    ...input,
  }
  return {
    ...versioned,
    inputFingerprint: identityHash(versioned),
  }
}

function identityHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}
