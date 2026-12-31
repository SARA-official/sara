import { beforeEach, describe, expect, it, vi } from 'vitest'

const { firstRows, inserted, transactions } = vi.hoisted(() => ({
  firstRows: {} as Record<string, unknown[]>,
  inserted: [] as string[],
  transactions: { count: 0 },
}))

/** A Kysely-shaped chain: `execute()` lists nothing, `executeTakeFirst()` pops a queued row. */
function chain(table: string, onExecute?: () => void): unknown {
  const target = function () {}
  const proxy: unknown = new Proxy(target, {
    get(_target, prop) {
      if (prop === 'then') return undefined
      if (prop === 'execute')
        return async () => {
          onExecute?.()
          return []
        }
      if (prop === 'executeTakeFirst') return async () => firstRows[table]?.shift()
      return () => proxy
    },
    apply: () => proxy,
  })
  return proxy
}

function fakeDb() {
  return {
    selectFrom: (table: string) => chain(table),
    updateTable: (table: string) => chain(table),
    insertInto: (table: string) => chain(table, () => inserted.push(table)),
  }
}

vi.mock('../config/database', () => ({
  getDatabase: () => ({
    ...fakeDb(),
    transaction: () => ({
      execute: async (callback: (trx: unknown) => Promise<unknown>) => {
        transactions.count += 1
        return callback(fakeDb())
      },
    }),
  }),
}))
vi.mock('./AutomationService', () => ({ automationService: {} }))
vi.mock('./workflow/WorkflowRuntimeService', () => ({ workflowRuntimeService: {} }))

import { WorkflowBuilderService } from './WorkflowBuilderService'

const GRAPH = {
  nodes: [
    { id: 'n1', type: 'trigger.manual', data: {} },
    { id: 'n2', type: 'stop', data: {} },
  ],
  edges: [{ id: 'e1', source: 'n1', target: 'n2' }],
  metadata: {},
}

function serviceWithStoredGraph(graphVersion: number) {
  const service = new WorkflowBuilderService()
  vi.spyOn(
    service as unknown as { assertWorkflowWritable: () => Promise<void> },
    'assertWorkflowWritable'
  ).mockResolvedValue()
  vi.spyOn(service, 'getGraph').mockResolvedValue({
    graph: GRAPH,
    graph_hash: 'hash',
    graph_version: graphVersion,
    source: 'stored',
  })
  return service
}

describe('WorkflowBuilderService node registry', () => {
  it('does not offer action nodes the workflow runtime cannot execute', async () => {
    const types = (await new WorkflowBuilderService().getNodeRegistry('tenant-1')).map(
      (definition) => definition.type_key
    )

    for (const unsupported of ['verify.basic', 'learn.candidate', 'agent.delegate']) {
      expect(types).not.toContain(unsupported)
    }
    for (const supported of ['trigger.manual', 'tool.call', 'ai.decide_to_proposal', 'stop']) {
      expect(types).toContain(supported)
    }
  })
})

describe('WorkflowBuilderService.compileGraph expected version', () => {
  beforeEach(() => {
    for (const key of Object.keys(firstRows)) delete firstRows[key]
    inserted.length = 0
    transactions.count = 0
  })

  it('compiles when the stored graph is still the expected version', async () => {
    firstRows.automation_graph = [{ graph_version: 5, graph_hash: 'hash' }]

    const result = await serviceWithStoredGraph(5).compileGraph({
      tenantId: 'tenant-1',
      automationId: 'automation-1',
      userId: 'user-1',
      expectedGraphVersion: 5,
    })

    expect(result.graph_version).toBe(5)
    expect(inserted).toContain('automation_compiled')
  })

  it('refuses to compile a graph saved after the version the caller expects', async () => {
    await expect(
      serviceWithStoredGraph(5).compileGraph({
        tenantId: 'tenant-1',
        automationId: 'automation-1',
        userId: 'user-1',
        expectedGraphVersion: 4,
      })
    ).rejects.toMatchObject({ code: 'WORKFLOW_GRAPH_STALE_WRITE', currentGraphVersion: 5 })
    expect(transactions.count).toBe(0)
  })

  it('refuses to record a compile when the graph changed after it was read', async () => {
    firstRows.automation_graph = [{ graph_version: 6, graph_hash: 'newer' }]

    await expect(
      serviceWithStoredGraph(5).compileGraph({
        tenantId: 'tenant-1',
        automationId: 'automation-1',
        userId: 'user-1',
      })
    ).rejects.toMatchObject({ code: 'WORKFLOW_GRAPH_STALE_WRITE', currentGraphVersion: 6 })
    expect(inserted).not.toContain('automation_compiled')
  })
})
