import { describe, expect, it } from 'vitest'
import { CapabilityBuildPlannerService } from './CapabilityBuildPlannerService'

describe('CapabilityBuildPlannerService', () => {
  it('builds representative read-only discovery before side-effect review', () => {
    const planner = new CapabilityBuildPlannerService()

    const plan = planner.buildPlanFromDemand({
      demand: {
        id: 'demand-1',
        raw_request:
          'Build a read-only tool which finds all newsletters in emails and is able to unsubscribe from them.',
        normalized_intent: 'find newsletters and unsubscribe',
        detected_objects: ['email'],
        missing_capabilities: ['bulk_candidate_scanner'],
        risk_assessment: { side_effect_level: 'external_write' },
      },
    })

    expect(plan.strategy).toBe('decomposed_read_then_side_effect')
    expect(plan.steps).toHaveLength(2)
    expect(plan.steps[0]?.role).toBe('discover')
    expect(plan.steps[0]?.capability_slug.endsWith('-discover')).toBe(true)
    expect(plan.steps[0]?.spec.side_effect_level).toBe('read_only')
    expect(plan.steps[0]?.spec.execution_policy.lifecycle_role).toBe('read_discovery')
    expect(plan.steps[0]?.spec.execution_policy.build_group_id).toBe('demand-1')
    expect(plan.steps[0]?.spec.execution_policy.capability_template).toBe(
      'email_newsletter_discovery_v1'
    )
    expect(plan.steps[0]?.spec.required_data_sources).toContain('email_message')

    const firstTest = plan.steps[0]?.spec.test_plan[0]
    expect(firstTest?.input).toMatchObject({
      raw_request:
        'Build a read-only tool which finds all newsletters in emails and is able to unsubscribe from them.',
    })
    expect((firstTest?.input as { items?: unknown[] }).items).toHaveLength(4)
    expect(firstTest?.assertions).toMatchObject({
      min_candidate_count: 2,
      max_candidate_count: 2,
      min_confidence: 0.75,
      candidate_array_key: 'newsletter_candidates',
      unique_candidate_key: 'sender_key',
      expected_unique_candidate_values: ['newsletter@acme.example', 'updates@design.example'],
      rejected_unique_candidate_values: ['security@example.test'],
      required_data_keys: ['newsletter_candidates', 'candidate_count', 'candidate_ids'],
    })

    expect(plan.steps[1]?.role).toBe('side_effect_action')
    expect(plan.steps[1]?.capability_slug.endsWith('-side-effect')).toBe(true)
    expect(plan.steps[1]?.spec.side_effect_level).toBe('external_write')
    expect(plan.steps[1]?.spec.autonomy_level).toBe('dry_run_only')
    expect(plan.steps[1]?.spec.execution_policy.lifecycle_role).toBe('side_effect_action')
    expect(plan.steps[1]?.spec.promotion_policy.requires_lifecycle_role).toBe('read_discovery')
    expect(plan.steps[1]?.spec.promotion_policy.allowed_levels).toEqual([])
  })

  it('creates representative generic scanner tests for non-templated demands', () => {
    const planner = new CapabilityBuildPlannerService()

    const plan = planner.buildPlanFromDemand({
      demand: {
        id: 'demand-2',
        raw_request: 'Find contract deadlines across uploaded documents.',
        normalized_intent: 'find contract deadlines',
        detected_objects: ['document'],
        missing_capabilities: ['document_deadline_scanner'],
        risk_assessment: { side_effect_level: 'read_only' },
      },
    })

    const test = plan.steps[0]?.spec.test_plan[0]
    expect(plan.strategy).toBe('single_readonly')
    expect(plan.steps[0]?.capability_slug.endsWith('-readonly')).toBe(true)
    expect(plan.steps[0]?.spec.execution_policy.capability_template).toBe('generic_item_scanner_v1')
    expect((test?.input as { items?: unknown[] }).items).toHaveLength(2)
    expect(test?.assertions).toMatchObject({
      min_candidate_count: 1,
      min_confidence: 0.45,
      expected_candidate_ids: ['representative-positive-1'],
      rejected_candidate_ids: ['representative-negative-1'],
      required_data_keys: ['candidates', 'candidate_count', 'candidate_ids'],
    })
  })
})
