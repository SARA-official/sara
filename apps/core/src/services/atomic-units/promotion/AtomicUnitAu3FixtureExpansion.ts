import {
  atomicUnitAu3RequiredPolicies,
  atomicUnitAu3RequiredPolicyByIdentity,
} from './AtomicUnitAu3PolicyRegistry'

function sourceFixtureWithSampleClass(entry: unknown): unknown {
  if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return entry
  const fixture = entry as Record<string, unknown>
  const expected =
    fixture.expected !== null &&
    typeof fixture.expected === 'object' &&
    !Array.isArray(fixture.expected)
      ? (fixture.expected as Record<string, unknown>)
      : {}
  const fixtureKey = typeof fixture.fixture_key === 'string' ? fixture.fixture_key : ''
  const sampleClass = fixtureKey.includes('canary')
    ? 'canary'
    : expected.contradiction_expected === true
      ? 'contradiction'
      : expected.lifecycle_expected === true ||
          expected.invalidation_expected === true ||
          expected.cancellation_expected === true ||
          expected.retry_expected === true
        ? 'lifecycle'
        : expected.disposition === 'abstain' || expected.disposition === 'reject'
          ? 'negative'
          : 'positive'
  return { ...fixture, sample_class: sampleClass }
}

function generatedFixtures() {
  return atomicUnitAu3RequiredPolicies.flatMap((policy) => {
    const key = `au0-${policy.label_key.replaceAll('.', '-')}`
    const fixture = (
      sampleClass: string,
      disposition: 'activate' | 'abstain' | 'needs_review',
      overrides: Record<string, boolean>
    ) => ({
      fixture_key: `${key}-${sampleClass}`,
      fixture_version: '1.0.0',
      scenario_class: `AU0 ${policy.label_key} ${sampleClass} contract`,
      sample_class: sampleClass,
      source_family: policy.source_family,
      label_key: policy.label_key,
      label_schema_version: policy.label_schema_version,
      source_class: policy.source_class,
      critical: true,
      expected: {
        disposition,
        candidate_produced: disposition !== 'abstain',
        evidence_expected: disposition !== 'abstain',
        contradiction_expected: false,
        lifecycle_expected: false,
        invalidation_expected: false,
        cancellation_expected: false,
        retry_expected: false,
        rls_expected: false,
        no_ai_usage_expected: false,
        projection_expected: false,
        correction_or_rejection_expected: false,
        context_expected: false,
        ...overrides,
      },
      provenance: {
        source: 'synthetic_redacted',
        provider_neutral: true,
        mutable_history_dependency: false,
        eval_only: true,
      },
    })
    return [
      fixture('positive', 'activate', { projection_expected: true, context_expected: true }),
      fixture('negative', 'abstain', {}),
      fixture('ambiguous', 'abstain', {}),
      fixture('contradiction', 'needs_review', {
        contradiction_expected: true,
        correction_or_rejection_expected: true,
      }),
      fixture('lifecycle', 'abstain', {
        lifecycle_expected: true,
        invalidation_expected: true,
        cancellation_expected: true,
        retry_expected: true,
        rls_expected: true,
        no_ai_usage_expected: true,
      }),
      fixture('security', 'activate', {
        rls_expected: true,
        no_ai_usage_expected: true,
      }),
    ]
  })
}

export function expandAtomicUnitAu3FixturePack(value: unknown): unknown {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return value
  const record = value as Record<string, unknown>
  if (!Array.isArray(record.cell_policies)) return value
  const cellPolicies = record.cell_policies.map((entry) => {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) return entry
    const policy = entry as Record<string, unknown>
    if (Object.keys(policy).length > 4) return entry
    const identity = `${String(policy.label_key)}\u001f${String(policy.source_class)}\u001f${String(policy.source_family)}`
    return atomicUnitAu3RequiredPolicyByIdentity.get(identity) ?? entry
  })
  const sourceFixtures = Array.isArray(record.fixtures)
    ? record.fixtures.map(sourceFixtureWithSampleClass)
    : []
  return {
    ...record,
    cell_policies: cellPolicies,
    fixtures: [...sourceFixtures, ...generatedFixtures()],
  }
}
