import { describe, expect, it, vi } from 'vitest'

import {
  QualityLifecycleError,
  QualityLifecycleService,
  QualityLifecycleReferenceCodec,
  type QualityLifecycleSource,
  type QualityLifecycleSourceData,
} from './QualityLifecycleService'

const tenantId = 'tenant-quality-a'
const capabilityId = 'case.research'
const capabilityVersion = '2.0.0'

function gate(input: {
  key: string
  passed?: boolean
  critical?: boolean
  threshold?: number | boolean | null
}) {
  return {
    key: input.key,
    label: input.key.replaceAll('_', ' '),
    passed: input.passed ?? true,
    critical: input.critical ?? false,
    observed: input.passed ?? true,
    threshold: input.threshold ?? true,
  }
}

function qualityGates(input: { criticalFailure?: boolean; incomplete?: boolean } = {}) {
  return [
    gate({ key: 'minimum_sample_size', threshold: 40, passed: !input.incomplete }),
    gate({ key: 'representative_suite_present' }),
    gate({ key: 'representative.load.lifecycle_integrity' }),
    gate({ key: 'representative.performance.p95_wall_clock_ms' }),
    gate({ key: 'representative.calibration.ranking_only', threshold: true }),
    gate({ key: 'representative.coverage.complete' }),
    gate({
      key: 'security_failures',
      passed: !input.criticalFailure,
      critical: true,
      threshold: 0,
    }),
  ]
}

function sourceData(
  input: {
    scorecard?: QualityLifecycleSourceData['scorecard']
    artifacts?: QualityLifecycleSourceData['artifacts']
    emergencyDisabled?: boolean
    executionAllowed?: boolean
  } = {}
): QualityLifecycleSourceData {
  return {
    capability: {
      id: capabilityId,
      label: 'Case research',
      version: capabilityVersion,
      exactVersionLabel: 'Case research, version 2.0.0',
      purpose: 'Build evidence-grounded case dossiers.',
    },
    providerLabel: 'SARA',
    rollout: {
      stage: 'canary',
      stageLabel: 'Canary',
      executionAllowed: input.executionAllowed ?? true,
      emergencyDisabled: input.emergencyDisabled ?? false,
      decisionId: 'decision-1',
      reason: 'Canonical rollout decision',
    },
    scorecard:
      input.scorecard === undefined
        ? {
            id: 'scorecard-1',
            status: 'passed',
            sampleSize: 40,
            criticalRegressionCount: 0,
            createdAt: '2026-07-15T08:30:00.000Z',
            gates: qualityGates(),
          }
        : input.scorecard,
    artifacts: input.artifacts ?? [
      { id: 'artifact-representative', kind: 'representative_suite' },
      { id: 'artifact-reproduction', kind: 'scorecard_reproduction' },
    ],
    sourceLimited: false,
    artifactDownloadUrl: null,
  }
}

function service(data: QualityLifecycleSourceData | null) {
  const source: QualityLifecycleSource = { load: vi.fn(async () => data) }
  const references = new QualityLifecycleReferenceCodec('quality-lifecycle-test-secret')
  const result = new QualityLifecycleService(source, references)
  return { result, source }
}

function reference(service: QualityLifecycleService, scopedTenantId = tenantId) {
  return service.issueCapabilityReference({
    tenantId: scopedTenantId,
    capabilityId,
    capabilityVersion,
  })
}

function dimension(
  detail: Awaited<ReturnType<QualityLifecycleService['getDetail']>>,
  label: string
) {
  const value = detail.dimensions.find((candidate) => candidate.label === label)
  if (!value) throw new Error(`Expected ${label} dimension.`)
  return value
}

describe('QualityLifecycleService', () => {
  it('blocks missing scorecard and representative evidence without using chat activity as coverage', async () => {
    const { result } = service(sourceData({ scorecard: null, artifacts: [] }))

    const detail = await result.getDetail({
      tenantId,
      capabilityReference: reference(result),
    })

    expect(detail).toMatchObject({
      schema: 'sara.review-center.quality-detail.v1',
      status: { value: 'blocked', label: 'Blocked' },
      coverage: { reviewed: 0, expected: null, abstained: 0 },
      artifactDownloadUrl: null,
    })
    expect(detail.missingEvidence.map((item) => item.label)).toEqual(
      expect.arrayContaining([
        'Exact-version scorecard',
        'Representative suite evidence',
        'Scorecard reproduction evidence',
      ])
    )
  })

  it('keeps incomplete scorecards blocked while required abstention evidence is absent', async () => {
    const blocked = service(
      sourceData({ artifacts: [{ id: 'artifact-reproduction', kind: 'scorecard_reproduction' }] })
    )
    const partial = service(
      sourceData({
        scorecard: {
          id: 'scorecard-incomplete',
          status: 'incomplete',
          sampleSize: 12,
          criticalRegressionCount: 0,
          createdAt: '2026-07-15T08:30:00.000Z',
          gates: qualityGates({ incomplete: true }),
        },
      })
    )

    await expect(
      blocked.result.getDetail({ tenantId, capabilityReference: reference(blocked.result) })
    ).resolves.toMatchObject({ status: { value: 'blocked' } })
    await expect(
      partial.result.getDetail({ tenantId, capabilityReference: reference(partial.result) })
    ).resolves.toMatchObject({
      status: { value: 'blocked' },
      missingEvidence: expect.arrayContaining([
        expect.objectContaining({ label: 'Abstention count' }),
      ]),
    })
  })

  it('fails when a canonical critical gate fails even when aggregate evidence is present', async () => {
    const { result } = service(
      sourceData({
        scorecard: {
          id: 'scorecard-critical',
          status: 'failed',
          sampleSize: 40,
          criticalRegressionCount: 1,
          createdAt: '2026-07-15T08:30:00.000Z',
          gates: qualityGates({ criticalFailure: true }),
        },
      })
    )

    const detail = await result.getDetail({ tenantId, capabilityReference: reference(result) })

    expect(detail.status.value).toBe('fail')
    expect(dimension(detail, 'Quality and safety').status.value).toBe('fail')
    expect(detail.nextAction).toContain('critical failures')
  })

  it('keeps a complete scorecard blocked until canonical abstention evidence is published', async () => {
    const { result } = service(sourceData())

    const detail = await result.getDetail({ tenantId, capabilityReference: reference(result) })

    expect(detail.status).toEqual({ value: 'blocked', label: 'Blocked' })
    expect(detail.coverage).toEqual({
      label: 'Canonical scorecard coverage',
      reviewed: 40,
      expected: 40,
      abstained: 0,
    })
    expect(dimension(detail, 'Representative evidence').status.value).toBe('pass')
    expect(dimension(detail, 'Lifecycle and performance').status.value).toBe('pass')
    expect(dimension(detail, 'Calibration and coverage')).toMatchObject({
      status: { value: 'blocked' },
      missingEvidence: expect.arrayContaining([
        expect.objectContaining({ label: 'Abstention count' }),
      ]),
    })
    expect(JSON.stringify(detail)).not.toContain('artifact-representative')
  })

  it('blocks the headline when a required lifecycle, performance, calibration, or coverage gate is absent', async () => {
    for (const [key, dimensionLabel] of [
      ['representative.load.lifecycle_integrity', 'Lifecycle and performance'],
      ['representative.performance.p95_wall_clock_ms', 'Lifecycle and performance'],
      ['representative.calibration.ranking_only', 'Calibration and coverage'],
      ['representative.coverage.complete', 'Calibration and coverage'],
    ]) {
      const { result } = service(
        sourceData({
          scorecard: {
            id: `scorecard-missing-${key}`,
            status: 'passed',
            sampleSize: 40,
            criticalRegressionCount: 0,
            createdAt: '2026-07-15T08:30:00.000Z',
            gates: qualityGates().filter((candidate) => candidate.key !== key),
          },
        })
      )

      const detail = await result.getDetail({ tenantId, capabilityReference: reference(result) })

      expect(detail.status.value).toBe('blocked')
      expect(dimension(detail, dimensionLabel).status.value).toBe('blocked')
    }
  })

  it('rejects a tenant-mismatched opaque reference before reading canonical sources', async () => {
    const { result, source } = service(sourceData())

    await expect(
      result.getDetail({
        tenantId: 'tenant-quality-b',
        capabilityReference: reference(result),
      })
    ).rejects.toMatchObject({
      code: 'QUALITY_CAPABILITY_NOT_FOUND',
      statusCode: 404,
    } satisfies Partial<QualityLifecycleError>)
    expect(source.load).not.toHaveBeenCalled()
  })

  it('treats an unknown opaque reference as not found', async () => {
    const { result } = service(sourceData())

    await expect(
      result.getDetail({ tenantId, capabilityReference: 'q1.not-a-valid-reference' })
    ).rejects.toMatchObject({
      code: 'QUALITY_CAPABILITY_NOT_FOUND',
      statusCode: 404,
    } satisfies Partial<QualityLifecycleError>)
  })

  it('keeps missing quality evidence separate from emergency-disabled rollout availability', async () => {
    const { result } = service(sourceData({ emergencyDisabled: true, executionAllowed: false }))

    const detail = await result.getDetail({ tenantId, capabilityReference: reference(result) })

    expect(detail.status.value).toBe('blocked')
    expect(dimension(detail, 'Rollout availability')).toMatchObject({
      status: { value: 'blocked' },
      metrics: expect.arrayContaining([
        { label: 'Emergency disabled', value: 'Yes' },
        { label: 'Execution availability', value: 'Unavailable' },
      ]),
    })
    expect(detail.summary).toContain('emergency-disabled')
  })
})
