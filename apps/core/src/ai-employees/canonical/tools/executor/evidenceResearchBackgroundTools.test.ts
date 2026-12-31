import { describe, expect, it } from 'vitest'

import { executeCanonicalAgentEvidenceResearchTool } from './evidenceResearchTools'

describe('evidence_research_start compatibility boundary', () => {
  it('fails closed when no current dispatch-bound Research child runtime is present', async () => {
    const output = await executeCanonicalAgentEvidenceResearchTool({
      input: {
        tenantId: 'tenant-1',
        userId: 'user-1',
        agentId: 'agent-1',
        toolName: 'evidence_research_start' as any,
        payload: {},
        runtime: {
          sessionId: 'session-1',
          runId: 'session-run-1',
          chatThreadId: 'thread-1',
          chatTurnId: 'turn-1',
          sourceMessageId: 'message-1',
        },
      },
      parsed: { data: { question: 'Find all evidence.' } },
      db: {} as any,
    })

    expect(JSON.parse(output!)).toMatchObject({
      detected: {
        broker_error_code: 'INVALID_EXECUTION_CONTEXT',
        safe_details: { failed_dimension: 'child_run_lease' },
      },
      runtime_retryable: false,
      planner_retryable: true,
    })
  })

  it('does not fall back when an opted-in child lacks an authoritative dispatch row', async () => {
    const query: any = {
      innerJoin: () => query,
      select: () => query,
      where: () => query,
      executeTakeFirst: async () => undefined,
    }
    const output = await executeCanonicalAgentEvidenceResearchTool({
      input: {
        tenantId: '11111111-1111-4111-8111-111111111111',
        userId: null,
        agentId: '22222222-2222-4222-8222-222222222222',
        toolName: 'evidence_research_start' as any,
        payload: {},
        runtime: {
          sessionId: '77777777-7777-4777-8777-777777777777',
          runId: '88888888-8888-4888-8888-888888888888',
          runLeaseOwner: 'worker-1',
          runLeaseGeneration: 1,
        },
      },
      parsed: { data: { question: 'Find all evidence.' } },
      db: { selectFrom: () => query } as any,
    })

    expect(JSON.parse(output!)).toMatchObject({
      detected: {
        broker_error_code: 'INVALID_EXECUTION_CONTEXT',
        safe_details: { failed_dimension: 'dispatch_lineage' },
      },
      runtime_retryable: false,
      planner_retryable: true,
    })
  })
})
