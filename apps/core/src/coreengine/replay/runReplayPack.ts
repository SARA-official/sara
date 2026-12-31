import { readFileSync } from 'fs'
import { join } from 'path'
import { compareReplayArtifacts, type ReplayArtifact, type ReplayMode } from './replayHarness'

interface ReplayFixture {
  label: string
  mode: ReplayMode
  baseline: ReplayArtifact
  candidate?: ReplayArtifact
}

function loadFixtures(filePath: string): ReplayFixture[] {
  const content = readFileSync(filePath, 'utf8')
  const parsed = JSON.parse(content)
  if (!Array.isArray(parsed)) {
    throw new Error('Replay fixture pack must be a JSON array')
  }
  return parsed as ReplayFixture[]
}

export function runReplayPack(fixtures: ReplayFixture[]) {
  const failures: Array<{ label: string; reasons: string[] }> = []

  for (const fixture of fixtures) {
    const candidate = fixture.candidate ?? fixture.baseline
    const result = compareReplayArtifacts(fixture.baseline, candidate, fixture.mode)
    if (!result.ok) {
      failures.push({
        label: fixture.label,
        reasons: result.reasons,
      })
    }
  }

  return {
    total: fixtures.length,
    failures,
  }
}

const invokedAsReplayScript = (() => {
  const script = process.argv[1] || ''
  return /runReplayPack(\.ts|\.js)?$/.test(script)
})()

if (require.main === module && invokedAsReplayScript) {
  const defaultPath = join(__dirname, 'fixtures', 'regression-pack.v1.json')
  const inputPath = process.argv[2] || defaultPath
  const fixtures = loadFixtures(inputPath)
  const summary = runReplayPack(fixtures)

  const metricTenantId = process.env.REPLAY_METRIC_TENANT_ID?.trim()
  if (metricTenantId && summary.failures.length > 0) {
    import('../metrics/runtimeMetrics')
      .then(({ incrementCoreRuntimeMetric }) =>
        incrementCoreRuntimeMetric({
          tenantId: metricTenantId,
          key: 'replay_drift_failures',
          value: summary.failures.length,
        })
      )
      .catch(() => undefined)
  }

  if (summary.failures.length > 0) {
    console.error(
      JSON.stringify(
        {
          status: 'failed',
          total: summary.total,
          failures: summary.failures,
        },
        null,
        2
      )
    )
    process.exit(1)
  }

  console.log(
    JSON.stringify(
      {
        status: 'ok',
        total: summary.total,
      },
      null,
      2
    )
  )
}
