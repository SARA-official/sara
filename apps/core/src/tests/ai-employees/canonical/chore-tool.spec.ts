import { describe, expect, it, vi } from 'vitest'
import { executeCanonicalAgentChoreTool } from '../../../ai-employees/canonical/tools/executor/choreTools'

describe('Canonical agent runtime chore tool', () => {
  it('returns a structured unavailable error when ai_chore is missing', async () => {
    const insertInto = vi.fn(() => {
      throw new Error('insertInto should not be called when ai_chore is unavailable')
    })
    const db = {
      executeQuery: vi.fn().mockResolvedValue({ rows: [{ available: false }] }),
      insertInto,
    }

    const result = await executeCanonicalAgentChoreTool({
      db,
      input: {
        tenantId: 'tenant-id',
        agentId: 'agent-id',
        toolName: 'employee_hidden_work_create',
        payload: {},
      },
      parsed: {
        data: {
          title: 'Background work',
          description: 'Do the work later.',
        },
      },
    } as any)

    expect(result).toBeTruthy()
    expect(JSON.parse(result as string)).toMatchObject({
      error_code: 'UPSTREAM_UNAVAILABLE',
      runtime_retryable: false,
      planner_retryable: true,
      detected: {
        missing_relation: 'public.ai_chore',
        migration: '20260420_ai_chore_v1',
      },
    })
    expect(insertInto).not.toHaveBeenCalled()
  })
})
