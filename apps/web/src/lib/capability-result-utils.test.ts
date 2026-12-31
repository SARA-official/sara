import { describe, expect, it } from 'vitest'
import type { CapabilityRunSummary, CapabilityTestResult } from './api/capabilities'
import { evidenceKindLabel, selectGeneratedCodeTest } from './capability-result-utils'

const summary: CapabilityRunSummary = {
  capability_id: 'capability-1',
  capability_version_id: 'version-1',
  attempt_id: 'attempt-1',
  capability_name: 'Capability',
  capability_slug: 'capability',
  runtime_type: 'python_sandbox',
  risk_level: 'low',
  side_effect_level: 'read_only',
  autonomy_level: 'analyze_only',
  tests_passed: 1,
  tests_failed: 0,
  evaluator_score: 1,
  promotion_status: 'candidate',
  last_failure_reason: null,
  next_action: null,
}

function testResult(input: Partial<CapabilityTestResult>): CapabilityTestResult {
  return {
    id: input.id ?? 'test-id',
    tenant_id: 'tenant-1',
    capability_id: 'capability-1',
    capability_version_id: input.capability_version_id ?? 'version-1',
    attempt_id: input.attempt_id ?? 'attempt-1',
    test_type: input.test_type ?? 'sandbox_execution',
    test_input: input.test_input ?? {},
    expected_output: input.expected_output ?? { status: 'ok' },
    actual_output: input.actual_output ?? { status: 'ok', data: {} },
    passed: input.passed ?? true,
    score: input.score ?? 1,
    error: input.error ?? null,
    logs_ref: input.logs_ref ?? null,
    duration_ms: input.duration_ms ?? 5,
    cost_estimate_microcents: input.cost_estimate_microcents ?? 0,
    created_at: input.created_at ?? '2026-05-14T10:00:00.000Z',
  }
}

describe('capability result selection', () => {
  it('prefers latest real-data generated-code execution over representative fixture tests', () => {
    const representative = testResult({
      id: 'representative',
      test_type: 'sandbox_execution',
      actual_output: { status: 'ok', data: { candidate_count: 1 } },
      created_at: '2026-05-14T10:02:00.000Z',
    })
    const realData = testResult({
      id: 'real-data',
      test_type: 'golden_case',
      actual_output: {
        status: 'ok',
        data: { candidate_count: 2 },
        metadata: {
          real_data_source: {
            source: 'tenant_email_message',
            synthetic_fixture: false,
          },
        },
      },
      created_at: '2026-05-14T10:01:00.000Z',
    })

    const selected = selectGeneratedCodeTest([representative, realData], summary)

    expect(selected?.id).toBe('real-data')
    expect(evidenceKindLabel(selected)).toBe('Real data execution')
  })

  it('falls back to representative fixture when no real-data test exists', () => {
    const sideEffect = testResult({
      id: 'side-effect',
      test_type: 'side_effect_test',
      created_at: '2026-05-14T10:04:00.000Z',
    })
    const representative = testResult({
      id: 'representative',
      test_type: 'sandbox_execution',
      created_at: '2026-05-14T10:03:00.000Z',
    })

    const selected = selectGeneratedCodeTest([sideEffect, representative], summary)

    expect(selected?.id).toBe('representative')
    expect(evidenceKindLabel(selected)).toBe('Representative fixture')
  })
})
