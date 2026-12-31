import { describe, expect, it } from 'vitest'
import {
  maxCapabilityAttemptsForSideEffectLevel,
  repairCapabilityTestPlan,
  shouldRetryCapabilityAttempt,
} from './CapabilityAttemptLoopService'
import type { CapabilityBuildContext } from './types'

describe('CapabilityAttemptLoopService policy helpers', () => {
  it('uses bounded attempt limits by side-effect risk', () => {
    expect(maxCapabilityAttemptsForSideEffectLevel('read_only')).toBe(8)
    expect(maxCapabilityAttemptsForSideEffectLevel('none')).toBe(8)
    expect(maxCapabilityAttemptsForSideEffectLevel('external_write')).toBe(3)
    expect(maxCapabilityAttemptsForSideEffectLevel('external_send')).toBe(3)
    expect(maxCapabilityAttemptsForSideEffectLevel('delete')).toBe(3)
    expect(maxCapabilityAttemptsForSideEffectLevel('draft_only')).toBe(5)
  })

  it('retries only failed attempts within the configured cap', () => {
    expect(shouldRetryCapabilityAttempt({ passed: false, attemptNumber: 1, maxAttempts: 5 })).toBe(
      true
    )
    expect(shouldRetryCapabilityAttempt({ passed: false, attemptNumber: 5, maxAttempts: 5 })).toBe(
      false
    )
    expect(shouldRetryCapabilityAttempt({ passed: true, attemptNumber: 1, maxAttempts: 5 })).toBe(
      false
    )
  })

  it('repairs missing generic representative inputs before the next attempt', () => {
    const repaired = repairCapabilityTestPlan({
      context: {
        spec: {
          execution_policy: { capability_template: 'generic_item_scanner_v1' },
          test_plan: [],
        },
      } as unknown as CapabilityBuildContext,
      testPlan: [
        {
          input: {
            raw_request: 'Find contract deadlines across uploaded documents.',
            items: [],
          },
          assertions: {
            require_non_empty_items: true,
          },
        },
      ],
      repairContext: {
        task_evidence_issues: ['representative_test_items_missing', 'generic_placeholder_output'],
      },
      rawRequest: 'Find contract deadlines across uploaded documents.',
    })

    const first = repaired[0] as {
      input: { items: unknown[] }
      assertions: Record<string, unknown>
    }
    expect(first.input.items).toHaveLength(2)
    expect(first.assertions).toMatchObject({
      min_candidate_count: 1,
      expected_candidate_ids: ['representative-positive-1'],
      rejected_candidate_ids: ['representative-negative-1'],
      required_data_keys: ['candidates', 'candidate_count', 'candidate_ids'],
    })
  })

  it('repairs missing newsletter representative inputs with sender-level assertions', () => {
    const repaired = repairCapabilityTestPlan({
      context: {
        spec: {
          execution_policy: { capability_template: 'email_newsletter_discovery_v1' },
          test_plan: [],
        },
      } as unknown as CapabilityBuildContext,
      testPlan: [
        {
          input: {
            raw_request: 'Find newsletter emails.',
            items: [],
          },
          assertions: {
            require_non_empty_items: true,
          },
        },
      ],
      repairContext: {
        task_evidence_issues: ['representative_test_items_missing', 'no_email_items_supplied'],
      },
      rawRequest: 'Find newsletter emails.',
    })

    const first = repaired[0] as {
      input: { items: unknown[] }
      assertions: Record<string, unknown>
    }
    expect(first.input.items).toHaveLength(4)
    expect(first.assertions).toMatchObject({
      min_candidate_count: 2,
      max_candidate_count: 2,
      candidate_array_key: 'newsletter_candidates',
      unique_candidate_key: 'sender_key',
      expected_unique_candidate_values: ['newsletter@acme.example', 'updates@design.example'],
      rejected_unique_candidate_values: ['security@example.test'],
    })
  })
})
