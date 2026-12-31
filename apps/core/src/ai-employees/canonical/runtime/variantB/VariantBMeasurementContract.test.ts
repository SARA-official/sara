import { describe, expect, it } from 'vitest'
import { loadVariantBFixture, loadVariantBModule, requiredMetricsRun } from './variantBTestSupport'

const fixture = loadVariantBFixture('variant-b-ab-measurement-contract-20261220.json')

function runsForArm(arm: 'A' | 'B' | 'C', account: 'test' | 'owner' = 'test', count = 3) {
  return Array.from({ length: count }, (_, index) =>
    requiredMetricsRun(fixture, {
      id: `${arm}-${account}-b5-${index + 1}`,
      arm,
      prompt_case: 'b5-image',
      account,
      e2e_ms: 100 + index * 20,
      main_calls: 5 + index,
      output_tokens: 10 + index * 10,
    }),
  )
}

function validExperiment() {
  return [...runsForArm('A'), ...runsForArm('B'), ...runsForArm('C')]
}

describe('Variant B A/B/C measurement contract (RED on f7d)', () => {
  it('fixes arms, prompt cases, required metrics and the offline-vs-live classification', async () => {
    const module = await loadVariantBModule('measurementContract')
    expect(module.VARIANT_B_ARMS).toEqual(fixture.arms)
    expect(module.VARIANT_B_REQUIRED_METRICS).toEqual(expect.arrayContaining(fixture.required_metrics))
    for (const [metric, classification] of Object.entries<string>(fixture.metric_classification)) {
      expect(module.classifyVariantBMetric(metric)).toBe(classification)
    }
    // Offline tests never claim a live latency or completeness target.
    expect(fixture.claims).toEqual({ fifteen_seconds: false, hundred_percent: false })
  })

  it('computes median and p90 per arm, prompt case and account, with owner runs kept separate', async () => {
    const module = await loadVariantBModule('measurementContract')
    const testRuns = runsForArm('A', 'test')
    const ownerRuns = runsForArm('A', 'owner').map((run, index) => ({
      ...run,
      id: `A-owner-high-${index + 1}`,
      metrics: {
        ...run.metrics,
        e2e_ms: 900 + index * 100,
        main_calls: 9,
        output_tokens: 90,
      },
    }))

    const summary = module.summarizeVariantBRuns([...testRuns, ...ownerRuns])
    expect(Array.isArray(summary.groups)).toBe(true)
    const testGroup = summary.groups.find(
      (group: any) => group.arm === 'A' && group.prompt_case === 'b5-image' && group.account === 'test',
    )
    const ownerGroup = summary.groups.find(
      (group: any) => group.arm === 'A' && group.prompt_case === 'b5-image' && group.account === 'owner',
    )
    expect(testGroup).toBeDefined()
    expect(ownerGroup).toBeDefined()
    expect(testGroup.runs ?? testGroup.run_count ?? testGroup.n).toBe(3)
    expect(ownerGroup.runs ?? ownerGroup.run_count ?? ownerGroup.n).toBe(3)
    expect(testGroup.metrics.e2e_ms).toMatchObject({ median: 120, p90: 140 })
    expect(testGroup.metrics.main_calls).toMatchObject({ median: 6, p90: 7 })
    expect(testGroup.metrics.output_tokens).toMatchObject({ median: 20, p90: 30 })
    expect(ownerGroup.metrics.e2e_ms).toMatchObject({ median: 1000, p90: 1100 })
    expect(ownerGroup.metrics.main_calls).toMatchObject({ median: 9, p90: 9 })
  })

  it('requires 3-5 runs per arm/prompt/account cell and every required metric', async () => {
    const module = await loadVariantBModule('measurementContract')

    const valid = module.validateVariantBExperiment(validExperiment())
    expect(valid.ok).toBe(true)
    expect(valid.errors ?? []).toEqual([])

    const tooFew = validExperiment().filter((run) => run.id !== 'A-test-b5-3')
    const tooFewResult = module.validateVariantBExperiment(tooFew)
    expect(tooFewResult.ok).toBe(false)
    expect(tooFewResult.errors.join(' ')).toMatch(/3|5|run/i)

    const tooMany = [
      ...validExperiment(),
      ...runsForArm('A', 'test', 3).map((run, index) => ({
        ...run,
        id: `A-test-extra-${index + 1}`,
      })),
    ]
    const tooManyResult = module.validateVariantBExperiment(tooMany)
    expect(tooManyResult.ok).toBe(false)
    expect(tooManyResult.errors.join(' ')).toMatch(/3|5|run/i)

    const missingMetric = validExperiment()
    delete (missingMetric[0]!.metrics as Record<string, unknown>).output_tokens
    const missingResult = module.validateVariantBExperiment(missingMetric)
    expect(missingResult.ok).toBe(false)
    expect(missingResult.errors.join(' ')).toMatch(/output_tokens|missing|required/i)

    const missingArm = validExperiment().filter((run) => run.arm !== 'C')
    const missingArmResult = module.validateVariantBExperiment(missingArm)
    expect(missingArmResult.ok).toBe(false)
  })
})
