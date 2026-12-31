import { describe, expect, it } from 'vitest'

import {
  PREPARED_ASSET_READINESS_CONTRACT_VERSION,
  assetVersionSourceFingerprint,
  buildPreparedAssetReadinessIdentity,
} from './AssetVersionSourceIdentity'
import { buildPreparedAssetReadinessIdentity as preparedReadinessIdentityReExport } from './prepared-work/PreparedAssetReadinessService'

describe('AssetVersionSourceIdentity', () => {
  it('preserves checksum and fallback source fingerprints', () => {
    expect(
      assetVersionSourceFingerprint({
        assetVersionId: 'version-1',
        versionNumber: 3,
        checksum: ' checksum-1 ',
      })
    ).toBe('checksum-1')
    expect(assetVersionSourceFingerprint({ assetVersionId: 'version-1', versionNumber: 3 })).toBe(
      'asset-version:version-1:3'
    )
  })

  it('builds a deterministic versioned readiness identity', () => {
    const input = {
      tenantId: 'tenant-1',
      assetId: 'asset-1',
      assetVersionId: 'version-1',
      assetVersionNumber: 3,
      requirement: 'segments' as const,
      variant: 'segments',
      algorithmVersion: 'segment.v1',
      configVersion: 'config.v1',
      sourceFingerprint: 'source-1',
    }
    const first = buildPreparedAssetReadinessIdentity(input)
    const second = buildPreparedAssetReadinessIdentity(input)

    expect(first.contractVersion).toBe(PREPARED_ASSET_READINESS_CONTRACT_VERSION)
    expect(first.inputFingerprint).toBe(
      '27b5fcad221081137ca7b8e4958692db0675c2753527a8e0c1562c50b17ba7a1'
    )
    expect(second).toEqual(first)
    expect(preparedReadinessIdentityReExport).toBe(buildPreparedAssetReadinessIdentity)
  })
})
