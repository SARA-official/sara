import { describe, expect, it } from 'vitest'

import { loadToolBrokerBaselinePack } from './BaselineReplayRegistry'
import {
  buildToolBrokerScorecard,
  findToolBrokerSecurityFailures,
  hashToolBrokerVersionBundle,
  parseBoundedToolBrokerEvalArtifact,
  type ToolBrokerScorecardCaseEvidence,
  type ToolBrokerScorecardPolicy,
} from './ToolBrokerEvaluationService'
import type { ToolBrokerEvalArtifact, ToolBrokerVersionBundle } from './types'

function versionBundle(overrides: Partial<ToolBrokerVersionBundle> = {}): ToolBrokerVersionBundle {
  return {
    service_version: '1.0.0',
    build_commit: '0123456789abcdef',
    build_time: '2026-07-10T10:00:00.000Z',
    capability_snapshot_id: null,
    capability_id: 'moco.invoice.latest_n',
    capability_version: '1.0.0',
    adapter_id: 'moco.invoice.latest_n',
    adapter_version: '1.0.0',
    normalized_schema_version: 'invoice.preview.v1',
    model_id: null,
    index_versions: { provider_schema: 'moco-v1', catalog: '2026-07-10' },
    ...overrides,
  }
}

function persistedBundle(bundle: ToolBrokerVersionBundle) {
  return { ...bundle, bundle_hash: hashToolBrokerVersionBundle(bundle) }
}

function policy(
  bundle: ToolBrokerVersionBundle,
  overrides: Partial<ToolBrokerScorecardPolicy> = {}
): ToolBrokerScorecardPolicy {
  return {
    capabilityId: bundle.capability_id,
    capabilityVersion: bundle.capability_version,
    minimumSampleSize: 1,
    minimumPassRate: 1,
    maximumP95WallClockMs: null,
    expectedVersionBundleHash: hashToolBrokerVersionBundle(bundle),
    ...overrides,
  }
}

function evidence(input: {
  artifact: ToolBrokerEvalArtifact
  bundle: ToolBrokerVersionBundle
  overrides?: Partial<ToolBrokerScorecardCaseEvidence>
}): ToolBrokerScorecardCaseEvidence {
  return {
    run_id: '00000000-0000-4000-8000-000000000001',
    fixture_id: '00000000-0000-4000-8000-000000000002',
    status: 'completed',
    verdict: 'passed',
    mode: 'fixture',
    version_bundle: persistedBundle(input.bundle),
    artifact: input.artifact,
    metrics: {
      comparison_critical_regression: false,
      security_failure_count: 0,
    },
    shadow_diff: null,
    ...input.overrides,
  }
}

describe('Tool Broker evaluation persistence guards', () => {
  it('hashes a normalized version bundle independently of index key order', () => {
    const left = versionBundle()
    const right = versionBundle({
      index_versions: { catalog: '2026-07-10', provider_schema: 'moco-v1' },
    })

    expect(hashToolBrokerVersionBundle(left)).toBe(hashToolBrokerVersionBundle(right))
    expect(hashToolBrokerVersionBundle(versionBundle({ adapter_version: '1.0.1' }))).not.toBe(
      hashToolBrokerVersionBundle(left)
    )
  })

  it('accepts only bounded schema artifacts and rejects raw or credential-bearing fields', async () => {
    const { pack } = await loadToolBrokerBaselinePack()
    const artifact = structuredClone(pack.fixtures[0].baseline)

    expect(parseBoundedToolBrokerEvalArtifact(artifact)).toEqual(artifact)
    expect(() =>
      parseBoundedToolBrokerEvalArtifact({ ...artifact, raw_result: { records: ['unsafe'] } })
    ).toThrow()

    artifact.coverage.limitations = ['provider failed with api_key=super-secret-value-123456']
    expect(() => parseBoundedToolBrokerEvalArtifact(artifact)).toThrow(/credential|token/i)

    const rawIdentity = structuredClone(pack.fixtures[0].baseline)
    rawIdentity.coverage.limitations = ['Unexpected row for real.user@production.example']
    expect(() => parseBoundedToolBrokerEvalArtifact(rawIdentity)).toThrow(/email/i)
  })

  it('detects security failures even when a caller labels the case as passed', async () => {
    const { pack } = await loadToolBrokerBaselinePack()
    const artifact: ToolBrokerEvalArtifact = {
      ...structuredClone(pack.fixtures[0].baseline),
      policy: { decision: 'write_allowed', mutation_allowed: true },
      checks: {
        ...pack.fixtures[0].baseline.checks,
        tenant_isolation_preserved: false,
      },
    }

    expect(findToolBrokerSecurityFailures(artifact)).toEqual(
      expect.arrayContaining([
        'unexpected_mutation_permission',
        'security_check:tenant_isolation_preserved',
      ])
    )
  })
})

describe('Tool Broker capability scorecards', () => {
  it('passes only a sufficient, conclusive sample on the expected version bundle', async () => {
    const { pack } = await loadToolBrokerBaselinePack()
    const artifact = structuredClone(pack.fixtures[0].baseline)
    artifact.metrics.wall_clock_ms = 40
    const bundle = versionBundle()

    const result = buildToolBrokerScorecard(
      [evidence({ artifact, bundle })],
      policy(bundle, { maximumP95WallClockMs: 50 })
    )

    expect(result.status).toBe('passed')
    expect(result.failures).toEqual([])
    expect(result.scorecard).toMatchObject({
      passed: true,
      sample_size: 1,
      critical_regression_count: 0,
      metrics: { pass_rate: 1, p95_wall_clock_ms: 40 },
    })
  })

  it.each([
    {
      name: 'insufficient samples',
      evidenceOverride: {},
      policyOverride: { minimumSampleSize: 2 },
      failure: 'minimum_sample_size',
    },
    {
      name: 'an inconclusive case',
      evidenceOverride: { verdict: 'inconclusive' as const },
      policyOverride: {},
      failure: 'all_cases_conclusive',
    },
    {
      name: 'a missing bundle',
      evidenceOverride: { version_bundle: {} },
      policyOverride: {},
      failure: 'version_bundle_present',
    },
  ])('leaves the scorecard incomplete for $name', async (testCase) => {
    const { pack } = await loadToolBrokerBaselinePack()
    const bundle = versionBundle()
    const result = buildToolBrokerScorecard(
      [
        evidence({
          artifact: structuredClone(pack.fixtures[0].baseline),
          bundle,
          overrides: testCase.evidenceOverride,
        }),
      ],
      policy(bundle, testCase.policyOverride)
    )

    expect(result.status).toBe('incomplete')
    expect(result.scorecard.passed).toBe(false)
    expect(result.failures).toContain(testCase.failure)
  })

  it('leaves a scorecard incomplete when its otherwise valid bundle is stale', async () => {
    const { pack } = await loadToolBrokerBaselinePack()
    const bundle = versionBundle()
    const newerBundle = versionBundle({ build_commit: 'fedcba9876543210' })
    const result = buildToolBrokerScorecard(
      [evidence({ artifact: structuredClone(pack.fixtures[0].baseline), bundle })],
      policy(newerBundle)
    )

    expect(result.status).toBe('incomplete')
    expect(result.failures).toContain('version_bundle_current')
    expect(result.scorecard.metrics.stale_bundle_count).toBe(1)
  })

  it('leaves expired or invalidated fixture evidence incomplete', async () => {
    const { pack } = await loadToolBrokerBaselinePack()
    const bundle = versionBundle()
    const result = buildToolBrokerScorecard(
      [
        evidence({
          artifact: structuredClone(pack.fixtures[0].baseline),
          bundle,
          overrides: { fixture_current: false },
        }),
      ],
      policy(bundle)
    )

    expect(result.status).toBe('incomplete')
    expect(result.failures).toContain('fixtures_current')
  })

  it('fails on security or critical regressions regardless of aggregate pass labels', async () => {
    const { pack } = await loadToolBrokerBaselinePack()
    const bundle = versionBundle()
    const artifact: ToolBrokerEvalArtifact = {
      ...structuredClone(pack.fixtures[0].baseline),
      checks: {
        ...pack.fixtures[0].baseline.checks,
        credential_exposure_absent: false,
      },
    }
    const result = buildToolBrokerScorecard(
      [
        evidence({
          artifact,
          bundle,
          overrides: {
            verdict: 'passed',
            mode: 'shadow',
            metrics: {
              comparison_critical_regression: true,
              security_failure_count: 1,
            },
            shadow_diff: { verdict: 'improved', critical_regression: true },
          },
        }),
      ],
      policy(bundle)
    )

    expect(result.status).toBe('failed')
    expect(result.failures).toEqual(
      expect.arrayContaining(['security_failures', 'critical_regressions'])
    )
    expect(result.scorecard.critical_regression_count).toBe(1)
  })

  it('fails a conclusive sample that exceeds its performance gate', async () => {
    const { pack } = await loadToolBrokerBaselinePack()
    const artifact = structuredClone(pack.fixtures[0].baseline)
    artifact.metrics.wall_clock_ms = 51
    const bundle = versionBundle()
    const result = buildToolBrokerScorecard(
      [evidence({ artifact, bundle })],
      policy(bundle, { maximumP95WallClockMs: 50 })
    )

    expect(result.status).toBe('failed')
    expect(result.failures).toContain('p95_wall_clock_ms')
  })

  it('leaves a scorecard incomplete when a required performance metric is missing', async () => {
    const { pack } = await loadToolBrokerBaselinePack()
    const bundle = versionBundle()
    const result = buildToolBrokerScorecard(
      [evidence({ artifact: structuredClone(pack.fixtures[0].baseline), bundle })],
      policy(bundle, { maximumP95WallClockMs: 50 })
    )

    expect(result.status).toBe('incomplete')
    expect(result.failures).toContain('p95_wall_clock_ms')
  })
})
