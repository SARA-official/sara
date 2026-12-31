import { describe, expect, it } from 'vitest'
import {
  canonicalAgentChatAdapter,
  canonicalAgentChoreAdapter,
} from '../../../ai-employees/canonical/sources'
import { canonicalAgentTaskAdapter } from '../../../ai-employees/canonical/sources/task/adapter'
import type { CanonicalAgentExecutorInput } from '../../../ai-employees/canonical/tools/executor'

const unsupportedToolInput: CanonicalAgentExecutorInput = {
  tenantId: '00000000-0000-4000-8000-000000000001',
  agentId: '00000000-0000-4000-8000-000000000002',
  userId: null,
  toolName: 'not_a_real_tool' as CanonicalAgentExecutorInput['toolName'],
  payload: {},
}

describe('Canonical agent runtime source-specific tool error envelopes', () => {
  it('keeps Chat adapter executor errors in the legacy shape', async () => {
    const result = JSON.parse(
      await canonicalAgentChatAdapter.executeTool(unsupportedToolInput)
    ) as Record<string, unknown>

    expect(result).toMatchObject({
      error_code: 'SCHEMA_VALIDATION_FAILED',
      message: 'Unsupported tool not_a_real_tool',
      planner_retryable: true,
    })
    expect(result.schema).toBeUndefined()
    expect(result.retryable_by_agent).toBeUndefined()
  })

  it('upgrades Task and Chore adapter executor errors into actionable envelopes', async () => {
    const taskResult = JSON.parse(
      await canonicalAgentTaskAdapter.executeTool(unsupportedToolInput)
    ) as Record<string, unknown>
    const choreResult = JSON.parse(
      await canonicalAgentChoreAdapter.executeTool(unsupportedToolInput)
    ) as Record<string, unknown>

    for (const result of [taskResult, choreResult]) {
      expect(result).toMatchObject({
        schema: 'canonical_agent_tool_error.v1',
        error_code: 'SCHEMA_VALIDATION_FAILED',
        message: 'Unsupported tool not_a_real_tool',
        retryable_by_agent: true,
        corrective_action: 'Fix the tool payload so it matches the schema, then retry the tool.',
        planner_retryable: true,
      })
    }
  })
})
