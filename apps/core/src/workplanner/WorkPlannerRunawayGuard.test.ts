import { describe, expect, it } from 'vitest'

import {
  WorkPlannerService,
  overlayWorkPlannerExecutionPolicy,
  stampWorkPlannerOwningBrokerRunProgress,
} from './WorkPlannerService'
import { WORKPLANNER_PLAN_VERSION_V2, type WorkPlannerDynamicChildNodePlan } from './types'

interface RecordedStatement {
  kind: 'select' | 'insert' | 'update'
  table: string
  values?: Record<string, unknown>
  set?: Record<string, unknown>
}

/**
 * A chainable stand-in for the Kysely builders `expandNodeChildren` uses. The
 * terminal method decides which fixture comes back: `execute()` yields the node
 * graph, `executeTakeFirst()` yields the single row the caller asked for in the
 * order the method asks for them.
 */
function createExpansionFakeDb(input: {
  run: Record<string, unknown>
  parent: Record<string, unknown>
  existingNodes: Array<Record<string, unknown>>
}) {
  const statements: RecordedStatement[] = []
  const singleRowQueue: Array<Record<string, unknown> | undefined> = []

  function builder(record: RecordedStatement, single: () => unknown, many: () => unknown): any {
    const handler: ProxyHandler<Record<string, never>> = {
      get(_target, property: string) {
        if (property === 'execute') return async () => many()
        if (property === 'executeTakeFirst') return async () => single()
        if (property === 'executeTakeFirstOrThrow') return async () => single()
        if (property === 'then') return undefined
        return (...args: unknown[]) => {
          if (property === 'set') record.set = args[0] as Record<string, unknown>
          if (property === 'values') record.values = args[0] as Record<string, unknown>
          return proxy
        }
      },
    }
    const proxy: any = new Proxy({}, handler)
    return proxy
  }

  let nodeSelectCount = 0
  const db: any = {
    transaction: () => ({
      execute: async (run: (trx: any) => Promise<unknown>) => run(db),
    }),
    selectFrom(table: string) {
      const record: RecordedStatement = { kind: 'select', table }
      statements.push(record)
      if (table === 'workplanner_run') {
        return builder(
          record,
          () => input.run,
          () => [input.run]
        )
      }
      nodeSelectCount += 1
      const isParentLookup = nodeSelectCount === 1
      return builder(
        record,
        () => (isParentLookup ? input.parent : singleRowQueue.shift()),
        () => input.existingNodes
      )
    },
    insertInto(table: string) {
      const record: RecordedStatement = { kind: 'insert', table }
      statements.push(record)
      return builder(
        record,
        () => ({
          ...input.parent,
          ...(record.values ?? {}),
          id: `inserted-${String((record.values ?? {}).node_key ?? 'node')}`,
          depends_on_json: [],
          checkpoint_json: {},
          error_json: null,
        }),
        () => []
      )
    },
    updateTable(table: string) {
      const record: RecordedStatement = { kind: 'update', table }
      statements.push(record)
      return builder(
        record,
        () => ({ id: 'updated' }),
        () => []
      )
    },
  }

  return { db, statements }
}

function evidenceRun(coverageGoal: string, extraCoverage: Record<string, unknown> = {}) {
  return {
    id: 'run-1',
    plan_version: WORKPLANNER_PLAN_VERSION_V2,
    capability_id: 'workspace.evidence-research',
    // No dynamic_dependency_barrier_node_key: the barrier is exercised by the
    // existing suite; this one is about the budget.
    plan_json: { metadata: {} },
    coverage_json: {
      execution_policy: { effective_coverage_goal: coverageGoal, ...extraCoverage },
    },
  }
}

function parentNode() {
  return {
    id: 'parent-1',
    node_key: 'source_partition',
    status: 'running',
    parent_node_id: null,
    lease_generation: 1,
    lease_owner: 'worker-1',
  }
}

function child(nodeKey: string): WorkPlannerDynamicChildNodePlan {
  return {
    expansion_key: `expansion/${nodeKey}`,
    node_key: nodeKey,
    node_type: 'candidate_discovery',
    execution_pool: 'database',
    input: { operation: 'evidence_research.candidate_discovery' },
  }
}

function existingNode(nodeKey: string, parentNodeId: string | null) {
  return {
    id: `existing-${nodeKey}`,
    parent_node_id: parentNodeId,
    node_key: nodeKey,
    depends_on_json: [],
    input_json: {},
  }
}

const expansionInput = {
  tenantId: 'tenant-1',
  runId: 'run-1',
  parentNodeId: 'parent-1',
  parentLeaseOwner: 'worker-1',
  parentLeaseGeneration: 1,
}

describe('R1 fan-out budget at the expansion seam', () => {
  it('retains budget refusal and disclosure for other capabilities declaring coverage', async () => {
    // Twelve nodes already exist under a `sufficient` goal: the budget is spent.
    const existingNodes = Array.from({ length: 12 }, (_, index) =>
      existingNode(`node-${index}`, index === 0 ? null : 'parent-1')
    )
    const { db, statements } = createExpansionFakeDb({
      run: { ...evidenceRun('sufficient'), capability_id: 'workspace.case-research' },
      parent: parentNode(),
      existingNodes,
    })
    const service = new WorkPlannerService(db, [])

    const result = await service.expandNodeChildren({
      ...expansionInput,
      children: [child('frontier-a'), child('frontier-b')],
    })

    expect(result.inserted_node_count).toBe(0)
    // Named back to the caller so a governor waiting on its children excludes
    // them. A refused child was never inserted and can never become terminal,
    // so counting it as pending would hang the run the budget exists to bound.
    expect(result.refused_node_keys).toEqual(['frontier-a', 'frontier-b'])
    expect(
      statements.some((entry) => entry.kind === 'insert' && entry.table === 'workplanner_node')
    ).toBe(false)

    const events = statements.filter(
      (entry) => entry.kind === 'insert' && entry.table === 'workplanner_event'
    )
    const exhaustion = events.find(
      (entry) => entry.values?.event_type === 'workplanner.run.fanout_budget_exhausted'
    )
    expect(exhaustion).toBeDefined()
    expect(exhaustion?.values?.category).toBe('semantic_progress')

    // The disclosure is written where the terminal coverage builder preserves
    // it, so an honest partial survives to the row an operator reads.
    const coverageUpdate = statements.find(
      (entry) =>
        entry.kind === 'update' && entry.table === 'workplanner_run' && entry.set?.coverage_json
    )
    expect(coverageUpdate).toBeDefined()
  })

  it('admits Evidence Research beyond 60 nodes and deep continuations despite historical budget flags', async () => {
    const existingNodes = [parentNode(), ...Array.from({ length: 65 }, (_, index) => ({
      ...existingNode(`node-${index}`, index === 0 ? 'parent-1' : `existing-node-${index - 1}`),
    }))]
    const parent = { ...parentNode(), id: 'existing-node-64', node_key: 'node-64', parent_node_id: 'existing-node-63' }
    const { db, statements } = createExpansionFakeDb({
      run: evidenceRun('exhaustive', { fanout_budget_exhausted: true,
        fanout_budget_max_nodes: 60, fanout_budget_max_depth: 60 }),
      parent,
      existingNodes,
    })
    const service = new WorkPlannerService(db, [])

    const result = await service.expandNodeChildren({
      ...expansionInput,
      parentNodeId: parent.id,
      children: [child('frontier-a'), child('frontier-b')],
    })

    expect(result.inserted_node_count).toBe(2)
    expect(
      statements.some(
        (entry) =>
          entry.kind === 'insert' &&
          entry.values?.event_type === 'workplanner.run.fanout_budget_exhausted'
      )
    ).toBe(false)
  })

  it('leaves a run that declares no coverage goal completely unbudgeted', async () => {
    const existingNodes = Array.from({ length: 400 }, (_, index) =>
      existingNode(`node-${index}`, index === 0 ? null : 'parent-1')
    )
    const { db } = createExpansionFakeDb({
      run: {
        id: 'run-1',
        plan_version: WORKPLANNER_PLAN_VERSION_V2,
        capability_id: 'workspace.case-research',
        plan_json: { metadata: {} },
        coverage_json: {},
      },
      parent: parentNode(),
      existingNodes,
    })
    const service = new WorkPlannerService(db, [])

    const result = await service.expandNodeChildren({
      ...expansionInput,
      children: [child('deep-a'), child('deep-b')],
    })

    expect(result.inserted_node_count).toBe(2)
  })
})

describe('R2 progress honesty', () => {
  it('stamps the owning broker run, fenced on a live run and the parent link', async () => {
    const statements: RecordedStatement[] = []
    const conditions: unknown[][] = []
    const db: any = {
      updateTable(table: string) {
        const record: RecordedStatement = { kind: 'update', table }
        statements.push(record)
        const proxy: any = new Proxy(
          {},
          {
            get(_target, property: string) {
              if (property === 'execute') return async () => []
              if (property === 'then') return undefined
              return (...args: unknown[]) => {
                if (property === 'set') record.set = args[0] as Record<string, unknown>
                if (property === 'where') conditions.push(args)
                return proxy
              }
            },
          }
        )
        return proxy
      },
    }

    const at = new Date('2026-08-31T03:28:14.000Z')
    await stampWorkPlannerOwningBrokerRunProgress(db, {
      tenantId: 'tenant-1',
      runId: 'run-1',
      at,
    })

    expect(statements).toHaveLength(1)
    expect(statements[0]?.table).toBe('tool_broker_run')
    expect(statements[0]?.set).toEqual({ semantic_progress_at: at })
    expect(conditions).toContainEqual(['tenant_id', '=', 'tenant-1'])
    // A finished broker run stays finished.
    expect(conditions).toContainEqual(['completed_at', 'is', null])
    // The owner is resolved through workplanner_run.parent_broker_run_id, so a
    // planner run with no broker owner matches nothing.
    expect(conditions.some((entry) => entry[0] === 'id' && typeof entry[2] === 'function')).toBe(
      true
    )
  })

  it('advances the broker stamp when a node completes', async () => {
    const updated: RecordedStatement[] = []
    const db: any = {
      transaction: () => ({ execute: async (run: (trx: any) => Promise<unknown>) => run(db) }),
      insertInto() {
        const proxy: any = new Proxy(
          {},
          {
            get(_target, property: string) {
              if (property === 'execute') return async () => []
              if (property === 'executeTakeFirst') return async () => ({ id: 'event-1' })
              if (property === 'then') return undefined
              return () => proxy
            },
          }
        )
        return proxy
      },
      updateTable(table: string) {
        const record: RecordedStatement = { kind: 'update', table }
        updated.push(record)
        const proxy: any = new Proxy(
          {},
          {
            get(_target, property: string) {
              if (property === 'execute') return async () => []
              if (property === 'then') return undefined
              return (...args: unknown[]) => {
                if (property === 'set') record.set = args[0] as Record<string, unknown>
                return proxy
              }
            },
          }
        )
        return proxy
      },
    }

    const service = new WorkPlannerService(db, [])
    // `completeClaimedNode` reaches this through appendEvent; calling the same
    // private seam directly keeps the assertion on the behaviour that matters:
    // one semantic-progress event, two clocks moved.
    await (service as any).appendEvent({
      tenantId: 'tenant-1',
      runId: 'run-1',
      nodeId: 'node-1',
      category: 'semantic_progress',
      eventType: 'workplanner.node.completed',
      status: 'completed',
    })

    const plannerStamp = updated.find(
      (entry) => entry.table === 'workplanner_run' && entry.set?.semantic_progress_at
    )
    const brokerStamp = updated.find(
      (entry) => entry.table === 'tool_broker_run' && entry.set?.semantic_progress_at
    )
    expect(plannerStamp).toBeDefined()
    expect(brokerStamp).toBeDefined()
    expect(brokerStamp?.set?.semantic_progress_at).toEqual(plannerStamp?.set?.semantic_progress_at)
  })

  it('leaves both clocks alone for a liveness event', async () => {
    const updated: string[] = []
    const db: any = {
      insertInto() {
        const proxy: any = new Proxy(
          {},
          {
            get(_target, property: string) {
              if (property === 'executeTakeFirst') return async () => ({ id: 'event-1' })
              if (property === 'execute') return async () => []
              if (property === 'then') return undefined
              return () => proxy
            },
          }
        )
        return proxy
      },
      updateTable(table: string) {
        updated.push(table)
        const proxy: any = new Proxy(
          {},
          {
            get(_target, property: string) {
              if (property === 'execute') return async () => []
              if (property === 'then') return undefined
              return () => proxy
            },
          }
        )
        return proxy
      },
    }

    const service = new WorkPlannerService(db, [])
    await (service as any).appendEvent({
      tenantId: 'tenant-1',
      runId: 'run-1',
      category: 'liveness',
      eventType: 'workplanner.node.dispatched',
      status: 'dispatched',
    })

    expect(updated).toEqual([])
  })
})

describe('R1 disclosure reaches the nodes that still run', () => {
  it('overlays the exhaustion marker alongside the coverage goal', () => {
    expect(
      overlayWorkPlannerExecutionPolicy({
        capabilityId: 'workspace.evidence-research',
        nodeInput: { operation: 'evidence_research.final_pack' },
        runCoverage: {
          execution_policy: {
            effective_coverage_goal: 'sufficient',
            fanout_budget_exhausted: true,
            fanout_budget_disclosure: 'Research breadth was capped.',
          },
        },
      })
    ).toEqual({
      operation: 'evidence_research.final_pack',
      coverage_goal: 'sufficient',
      fanout_budget_exhausted: true,
      fanout_budget_disclosure: 'Research breadth was capped.',
    })
  })

  it('leaves an unbudgeted run input untouched', () => {
    const nodeInput = { operation: 'evidence_dossier_create.retrieve' }
    expect(
      overlayWorkPlannerExecutionPolicy({
        capabilityId: 'workspace.case-research',
        nodeInput,
        runCoverage: { execution_policy: { fanout_budget_exhausted: true } },
      })
    ).toBe(nodeInput)
  })
})
