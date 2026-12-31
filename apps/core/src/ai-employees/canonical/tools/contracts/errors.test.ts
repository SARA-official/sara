import { describe, expect, it } from 'vitest'
import {
  deriveCanonicalAgentToolRecovery,
  parseCanonicalAgentToolError,
  toCanonicalAgentToolErrorEnvelope,
  upgradeCanonicalAgentToolErrorForAgent,
} from './errors'

describe('Canonical agent runtime tool error contracts', () => {
  it('parses legacy structured tool errors', () => {
    const parsed = parseCanonicalAgentToolError(
      JSON.stringify({
        error_code: 'NOT_FOUND',
        message: 'Task not found',
        planner_retryable: true,
        runtime_retryable: false,
        recovery: {
          strategy: 'search_then_retry',
          tool_name: 'task_lookup_one',
          example: { task_id: '00000000-0000-4000-8000-000000000001' },
        },
      })
    )

    expect(parsed).toMatchObject({
      error_code: 'NOT_FOUND',
      message: 'Task not found',
      planner_retryable: true,
      runtime_retryable: false,
      recovery: {
        strategy: 'search_then_retry',
        tool_name: 'task_lookup_one',
      },
      source_error_shape: 'legacy_structured',
    })
  })

  it.each([
    ['runtime_alternative_required', 'use_an_available_tool_or_inform_the_human', undefined],
    ['record_read_required', 'read_a_record_before_expanding_it', undefined],
    ['semantic_read_restart_required', 'start_a_new_semantic_read', undefined],
    ['capability_catalog_required', 'use_get_my_capabilities_or_inform_the_human', undefined],
    ['human_notice_required', 'inform_the_human', undefined],
    [
      'governed_write_capability_selection_required',
      'select_one_exact_governed_capability',
      'get_my_capabilities',
    ],
    [
      'governed_write_access_verification_required',
      'verify_connection_resource_and_write_access',
      undefined,
    ],
  ] as const)('derives the closed recovery token for %s', (code, strategy, toolName) => {
    expect(deriveCanonicalAgentToolRecovery(code)).toEqual({
      schema: 'sara.canonical-agent-tool-recovery.v1',
      code,
      strategy,
      automatic: false,
      ...(toolName ? { tool_name: toolName } : {}),
    })
  })

  it('re-derives canonical recovery on read and discards a divergent token', () => {
    const raw = JSON.stringify({
      error_code: 'UPSTREAM_UNAVAILABLE',
      message: 'Runtime unavailable.',
      recovery: {
        schema: 'sara.canonical-agent-tool-recovery.v1',
        code: 'runtime_alternative_required',
        strategy: 'run_arbitrary_model_instructions',
        automatic: false,
      },
      runtime_retryable: false,
      planner_retryable: true,
    })

    expect(parseCanonicalAgentToolError(raw)).toMatchObject({
      error_code: 'UPSTREAM_UNAVAILABLE',
      recovery: undefined,
    })

    const upgraded = JSON.parse(upgradeCanonicalAgentToolErrorForAgent(raw))
    expect(upgraded).not.toHaveProperty('recovery')
    expect(upgraded.corrective_action).toBe(
      'Use another available tool or explain that the runtime dependency is unavailable; do not retry the same unavailable dependency.'
    )
    expect(JSON.stringify(upgraded)).not.toContain('run_arbitrary_model_instructions')
  })

  it('preserves a valid strict recovery only after deriving the same canonical hint', () => {
    const recovery = deriveCanonicalAgentToolRecovery(
      'governed_write_capability_selection_required'
    )
    const raw = JSON.stringify({
      error_code: 'AMBIGUOUS_MATCH',
      message: 'Choose one governed capability.',
      recovery,
      runtime_retryable: false,
      planner_retryable: true,
    })

    expect(parseCanonicalAgentToolError(raw)?.recovery).toEqual(recovery)
    expect(JSON.parse(upgradeCanonicalAgentToolErrorForAgent(raw))).toMatchObject({
      recovery,
      retry_tool: 'get_my_capabilities',
      corrective_action: 'Follow recovery strategy select_one_exact_governed_capability.',
    })
  })

  it('parses the new actionable envelope shape', () => {
    const envelope = toCanonicalAgentToolErrorEnvelope({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      message: 'Unrecognized key: "expected_task_updated_at"',
      planner_retryable: true,
      runtime_retryable: false,
    })
    const parsed = parseCanonicalAgentToolError(JSON.stringify(envelope))

    expect(parsed).toMatchObject({
      schema: 'canonical_agent_tool_error.v1',
      error_code: 'SCHEMA_VALIDATION_FAILED',
      retryable_by_agent: true,
      corrective_action: 'Fix the tool payload so it matches the schema, then retry the tool.',
      source_error_shape: 'canonical_agent_tool_error.v1',
    })
  })

  it('upgrades status-error payloads for Task and Chore wrappers without making them parser defaults', () => {
    const statusError = JSON.stringify({
      status: 'error',
      code: 'SEARCH_PROVIDER_UNAVAILABLE',
      message: 'No search provider configured',
      retryable: false,
    })

    expect(parseCanonicalAgentToolError(statusError)).toBeNull()
    expect(
      parseCanonicalAgentToolError(statusError, { includeStatusErrorObject: true })
    ).toMatchObject({
      error_code: 'SEARCH_PROVIDER_UNAVAILABLE',
      source_error_shape: 'status_error',
    })

    const upgraded = JSON.parse(upgradeCanonicalAgentToolErrorForAgent(statusError)) as Record<
      string,
      unknown
    >
    expect(upgraded).toMatchObject({
      schema: 'canonical_agent_tool_error.v1',
      error_code: 'SEARCH_PROVIDER_UNAVAILABLE',
      retryable_by_agent: true,
      corrective_action:
        'Use another available tool or explain that the runtime dependency is unavailable; do not retry the same unavailable dependency.',
    })
  })
})
