import type {
  CapabilityArtifactEvidence,
  CapabilityRunSummary,
  CapabilityTestResult,
} from './api/capabilities'

export function recordFromValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

export function testActualOutput(test?: CapabilityTestResult | null): unknown {
  if (!test) return null
  return (
    test.actual_output ?? {
      error: test.error,
      logs_ref: test.logs_ref,
    }
  )
}

export function realDataSourceFromTest(
  test?: CapabilityTestResult | null
): Record<string, unknown> {
  const output = recordFromValue(testActualOutput(test))
  const metadata = recordFromValue(output.metadata)
  return recordFromValue(metadata.real_data_source)
}

export function testIsRealDataExecution(test?: CapabilityTestResult | null): boolean {
  if (!test) return false
  const source = realDataSourceFromTest(test)
  return (
    test.test_type === 'golden_case' ||
    source.source === 'tenant_email_message' ||
    source.synthetic_fixture === false
  )
}

export function evidenceKindLabel(test?: CapabilityTestResult | null): string {
  if (!test) return 'No execution'
  if (test.test_type === 'side_effect_test') return 'Side-effect dry run'
  return testIsRealDataExecution(test) ? 'Real data execution' : 'Representative fixture'
}

function timestamp(value?: string | null): number {
  if (!value) return 0
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? 0 : date.getTime()
}

function newestFirst<T extends { created_at: string }>(items: T[]): T[] {
  return [...items].sort((a, b) => timestamp(b.created_at) - timestamp(a.created_at))
}

function matchesRunScope(
  item: { capability_version_id: string; attempt_id: string | null },
  summary?: CapabilityRunSummary | null
): boolean {
  if (!summary) return true
  if (
    summary.capability_version_id &&
    item.capability_version_id !== summary.capability_version_id
  ) {
    return false
  }
  return !summary.attempt_id || item.attempt_id === summary.attempt_id
}

export function selectGeneratedCodeTest(
  tests: CapabilityTestResult[],
  summary?: CapabilityRunSummary | null
): CapabilityTestResult | null {
  const scoped = newestFirst(
    tests.filter((test) => test.test_type !== 'side_effect_test' && matchesRunScope(test, summary))
  )
  return scoped.find(testIsRealDataExecution) ?? scoped[0] ?? null
}

export function selectArtifactForRun(
  artifacts: CapabilityArtifactEvidence[],
  summary?: CapabilityRunSummary | null
): CapabilityArtifactEvidence | null {
  const sorted = newestFirst(artifacts)
  if (!summary) return sorted[0] ?? null

  const exactAttempt = sorted.find(
    (artifact) =>
      artifact.capability_version_id === summary.capability_version_id &&
      (!summary.attempt_id || artifact.attempt_id === summary.attempt_id)
  )
  if (exactAttempt) return exactAttempt

  const sameVersion = sorted.find(
    (artifact) => artifact.capability_version_id === summary.capability_version_id
  )
  return sameVersion ?? sorted[0] ?? null
}
