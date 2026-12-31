import { beforeEach, describe, expect, it, vi } from 'vitest'

const { execute, insertedRows } = vi.hoisted(() => ({
  execute: vi.fn(),
  insertedRows: [] as Array<{ table: string; row: Record<string, unknown> }>,
}))

vi.mock('../../config/database', () => ({
  getDatabase: () => ({
    insertInto: (table: string) => ({
      values: (row: Record<string, unknown>) => ({
        execute: async () => {
          insertedRows.push({ table, row })
          return []
        },
      }),
    }),
  }),
}))
vi.mock('../../coreengine', () => ({ coreEngine: { execute } }))
vi.mock('../../queues', () => ({ getWorkflowRunQueue: vi.fn() }))
vi.mock('../AutomationService', () => ({ automationService: {} }))
vi.mock('../ProposalService', () => ({ proposalService: {} }))

import { WorkflowRuntimeService, findUnsupportedCompiledNodes } from './WorkflowRuntimeService'

type TraversalResult = {
  step: number
  outputCount: number
  terminalStatus: 'success' | 'failed' | 'blocked'
  terminalError: Record<string, unknown> | null
}

/** trigger -> tool A -> <middle> -> tool B -> stop */
function compiledNodes(middleType: string): Record<string, unknown> {
  return {
    n1: { type: 'trigger.manual', config: {}, next: 'n2' },
    n2: { type: 'tool.call', config: { tool_key: 'tool_a', payload: {} }, next: 'n3' },
    n3: { type: middleType, config: {}, next: 'n4' },
    n4: { type: 'tool.call', config: { tool_key: 'tool_b', payload: {} }, next: 'n5' },
    n5: { type: 'stop', config: {} },
  }
}

function traverse(
  service: WorkflowRuntimeService,
  nodes: Record<string, unknown>
): Promise<TraversalResult> {
  return (
    service as unknown as {
      traverse: (input: Record<string, unknown>) => Promise<TraversalResult>
    }
  ).traverse({
    tenantId: 'tenant-1',
    userId: 'user-1',
    runId: 'run-1',
    traceId: 'trace-1',
    hatId: null,
    compiledNodes: nodes,
    startNodeId: 'n1',
    state: { vars: {}, last_result: null },
    stepOffset: 0,
    outputCount: 0,
  })
}

function executedToolKeys(): string[] {
  return execute.mock.calls.map(
    ([command]) => (command as { raw_intent: { intent: string } }).raw_intent.intent
  )
}

describe('WorkflowRuntimeService traversal of unsupported nodes', () => {
  beforeEach(() => {
    execute.mockReset()
    execute.mockResolvedValue({
      status: 'success',
      action_log_id: null,
      execution: { status: 'executed', mutation_count: 0 },
      errors: [],
    })
    insertedRows.length = 0
  })

  it('runs a supported chain end to end', async () => {
    const result = await traverse(new WorkflowRuntimeService(), compiledNodes('filter.conditions'))
    expect(result.terminalStatus).toBe('success')
    expect(executedToolKeys()).toEqual(['tool_a', 'tool_b'])
  })

  it('refuses the run before any node executes -- tool A never runs', async () => {
    const result = await traverse(new WorkflowRuntimeService(), compiledNodes('verify.basic'))

    expect(execute).not.toHaveBeenCalled()
    expect(insertedRows).toEqual([])
    expect(result.terminalStatus).toBe('failed')
    expect(result.step).toBe(0)
    expect(result.terminalError).toMatchObject({
      code: 'WORKFLOW_NODE_UNSUPPORTED',
      unsupported_nodes: [{ node_id: 'n3', node_type: 'verify.basic' }],
    })
  })

  it('still fails the node in the loop when the pre-run scan is bypassed (defence in depth)', async () => {
    const service = new WorkflowRuntimeService()
    vi.spyOn(
      service as unknown as { findUnsupportedNodesBeforeRun: () => unknown[] },
      'findUnsupportedNodesBeforeRun'
    ).mockReturnValue([])

    const result = await traverse(service, compiledNodes('agent.delegate'))

    expect(executedToolKeys()).toEqual(['tool_a'])
    expect(result.terminalStatus).toBe('failed')
    expect(result.terminalError).toMatchObject({
      code: 'WORKFLOW_NODE_UNSUPPORTED',
      node_id: 'n3',
    })
    const runItem = insertedRows.find(
      (entry) => entry.table === 'automation_run_item' && entry.row.entity_id === 'n3'
    )
    expect(runItem?.row.status).toBe('failed')
  })

  it('scans every compiled node, including ones off the current path', () => {
    expect(
      findUnsupportedCompiledNodes({
        ...compiledNodes('filter.conditions'),
        orphan: { type: 'learn.candidate', config: {} },
      })
    ).toEqual([{ node_id: 'orphan', node_type: 'learn.candidate' }])
  })
})
