import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

import { describe, expect, it } from 'vitest'
import {
  PREPARED_ASSET_ALGORITHM_VERSIONS,
  PREPARED_ASSET_CONFIG_VERSIONS,
  PREPARED_ASSET_READINESS_CONTRACT_VERSION,
  assetVersionSourceFingerprint,
  buildPreparedAssetReadinessIdentity,
  requirementForAssetJobType,
  shouldEnqueuePreparedAssetWork,
} from './PreparedAssetReadinessService'

describe('PreparedAssetReadinessService contract', () => {
  it('uses immutable version identity and checksum-first source fingerprints', () => {
    expect(
      assetVersionSourceFingerprint({
        assetVersionId: 'version-1',
        versionNumber: 3,
        checksum: ' sha256-source ',
      })
    ).toBe('sha256-source')
    expect(
      assetVersionSourceFingerprint({
        assetVersionId: 'version-1',
        versionNumber: 3,
        checksum: null,
      })
    ).toBe('asset-version:version-1:3')
    expect(PREPARED_ASSET_READINESS_CONTRACT_VERSION).toBe('prepared-asset-readiness.v1')
  })

  it('distinguishes native and OCR variants and only enqueues non-fixed-point states', () => {
    expect(requirementForAssetJobType('text_extract')).toBe('native_text')
    expect(requirementForAssetJobType('ocr')).toBe('ocr')
    expect(PREPARED_ASSET_ALGORITHM_VERSIONS.segments).toBe('asset_text.segment.v2')
    expect(PREPARED_ASSET_CONFIG_VERSIONS.segments).toContain('overlap-2000')
    expect(shouldEnqueuePreparedAssetWork({ state: 'ready_reusable' })).toBe(false)
    expect(shouldEnqueuePreparedAssetWork({ state: 'in_progress' })).toBe(false)
    expect(shouldEnqueuePreparedAssetWork({ state: 'blocked_unsupported' })).toBe(false)
    expect(shouldEnqueuePreparedAssetWork({ state: 'missing' })).toBe(true)
    expect(shouldEnqueuePreparedAssetWork({ state: 'stale' })).toBe(true)
    expect(shouldEnqueuePreparedAssetWork({ state: 'failed_retryable' })).toBe(true)
    expect(PREPARED_ASSET_CONFIG_VERSIONS.embedding).toContain('unconfigured')
    expect(PREPARED_ASSET_CONFIG_VERSIONS.visual).toContain('unconfigured')
  })

  it('invalidates the fixed point when source, algorithm, or config versions change', () => {
    const base = {
      tenantId: 'tenant-1',
      assetId: 'asset-1',
      assetVersionId: 'version-1',
      assetVersionNumber: 1,
      requirement: 'native_text' as const,
      variant: 'native',
      algorithmVersion: PREPARED_ASSET_ALGORITHM_VERSIONS.native_text,
      configVersion: PREPARED_ASSET_CONFIG_VERSIONS.native_text,
      sourceFingerprint: 'source-v1',
    }
    const current = buildPreparedAssetReadinessIdentity(base)

    expect(
      buildPreparedAssetReadinessIdentity({
        ...base,
        algorithmVersion: 'asset_text.v2',
      }).inputFingerprint
    ).not.toBe(current.inputFingerprint)
    expect(
      buildPreparedAssetReadinessIdentity({
        ...base,
        configVersion: 'asset_text.native.default.v2',
      }).inputFingerprint
    ).not.toBe(current.inputFingerprint)
    expect(
      buildPreparedAssetReadinessIdentity({
        ...base,
        sourceFingerprint: 'source-v2',
      }).inputFingerprint
    ).not.toBe(current.inputFingerprint)
  })

  it('is the structural authority at producer, claimant, verifier, and writer boundaries', () => {
    const root = resolve(__dirname, '../..')
    const sources = [
      'services/AssetService.ts',
      'services/AssetTextBackfillService.ts',
      'services/prepared-work/PreparedAssetWorkBridgeService.ts',
      'services/prepared-work/PreparedRequirementOutputProbeService.ts',
      'workplanner/AssetExtractionWorkPlannerNodeExecutor.ts',
      'ai-employees/canonical/tools/executor/sourceDetailTools.ts',
    ].map((path) => readFileSync(resolve(root, path), 'utf8'))

    for (const source of sources) {
      expect(source).toContain('PreparedAssetReadinessService')
    }
    const heartbeatSources = [
      'heartbeat/lanes/assetExtractLane.ts',
      'heartbeat/executors/assetExtractExecutor.ts',
    ].map((path) => readFileSync(resolve(root, path), 'utf8'))
    expect(heartbeatSources[0]).toContain('PreparedAssetWorkBridgeService')
    expect(heartbeatSources[1]).toContain('assertCanPersist: (executor)')
    const recovery = readFileSync(resolve(root, 'services/AssetObjectRecoveryService.ts'), 'utf8')
    expect(recovery).toContain('NON_TEXT_ASSET_RECOVERY_JOB_TYPES')
    expect(recovery).not.toContain("'text_extract',\n  'ocr'")
    expect(sources[0]).toContain('asset-text-write:')
    expect(sources[2]).toContain('lockForPersistence')
  })
})
