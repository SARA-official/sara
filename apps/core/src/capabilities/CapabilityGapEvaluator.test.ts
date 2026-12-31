import { describe, expect, test } from 'vitest'
import { capabilityGapEvaluator } from './CapabilityGapEvaluator'

const baseInput = {
  tenant_id: 'tenant-1',
  user_id: 'user-1',
  mode: 'talk' as const,
  active_tools: [],
  tool_router_result: { candidates: [], accepted: [] },
}

describe('CapabilityGapEvaluator', () => {
  test('starts capability build for high-volume side-effecting workflow', () => {
    const result = capabilityGapEvaluator.evaluate({
      ...baseInput,
      user_message: 'Unsubscribe me from all newsletters and verify they stop arriving.',
    })

    expect(result.should_start_capability_run).toBe(true)
    expect(result.recommended_run_type).toBe('capability_build')
    expect(result.requires_verification).toBe(true)
    expect(result.missing_capabilities).toContain('bulk_candidate_scanner')
    expect(result.side_effect_level).toBe('external_write')
  })

  test('does not start build for simple supported task creation', () => {
    const result = capabilityGapEvaluator.evaluate({
      ...baseInput,
      user_message: 'Create a task to call Alex tomorrow.',
    })

    expect(result.should_start_capability_run).toBe(false)
    expect(result.can_execute_with_existing_tools).toBe(true)
  })

  test('starts build for complex read-only reusable extraction', () => {
    const result = capabilityGapEvaluator.evaluate({
      ...baseInput,
      user_message: 'Find all invoices from 2025 and group them by company and project.',
    })

    expect(result.should_start_capability_run).toBe(true)
    expect(result.side_effect_level).toBe('read_only')
    expect(result.detected_objects).toContain('invoice')
  })
})
