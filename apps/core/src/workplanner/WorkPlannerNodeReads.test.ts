import { Kysely, PostgresDialect, type CompiledQuery } from 'kysely'
import { describe, expect, it, vi } from 'vitest'
import { WorkPlannerService } from './WorkPlannerService'
import { WORKPLANNER_PLAN_VERSION_V2 } from './types'

// Execute the production query builders/compiler, but never open a database.
function replay(nodes: any[], run: any) {
  const statements: CompiledQuery[] = []
  const fetchRows: number[] = []
  let remaining: any[] = []
  const client = {
    release() {},
    async query(text: string, parameters: unknown[]) {
      statements.push({ sql: text, parameters } as CompiledQuery)
      let rows: any[] = []
      if (text.startsWith('declare ')) {
        remaining = text.includes('any(')
          ? nodes.filter(node => (parameters[2] as string[]).includes(node.node_key))
          : [...nodes]
      } else if (text.startsWith('fetch ')) {
        rows = remaining.splice(0, 50)
        fetchRows.push(rows.length)
      } else if (text.includes('"workplanner_run"')) rows = [run]
      else if (text.includes('"workplanner_node"') && text.includes('for update')) rows = [nodes[0]]
      return { rows, rowCount: rows.length, command: 'SELECT' }
    },
  }
  const db = new Kysely<any>({ dialect: new PostgresDialect({
    pool: { connect: async () => client, end: async () => {} } as any,
  }) })
  return { service: new WorkPlannerService(db, []), db, statements, fetchRows }
}

function fixture(count: number) {
  const plan = {
    version: WORKPLANNER_PLAN_VERSION_V2, capability_id: 'test.capability', capability_version: '1',
    budget_profile: 'balanced', operation_deadline_at: null, nodes: [{ node_key: 'n0', node_type: 'prepared_lookup', execution_pool: 'coordinator', input: {} }],
  }
  const run = { id: 'run', requested_by: null, parent_broker_run_id: null,
    capability_id: plan.capability_id, capability_version: plan.capability_version,
    plan_version: plan.version, plan_json: plan, coverage_json: {}, metrics_json: {}, status: 'completed' }
  const nodes = Array.from({ length: count }, (_, i) => ({
    id: `id${i}`, tenant_id: 'tenant', run_id: 'run', node_key: `n${i}`,
    parent_node_id: i ? 'id0' : null, node_type: 'prepared_lookup', execution_pool: 'coordinator',
    required: true, input_json: {}, depends_on_json: i ? [`n${i - 1}`] : [],
    status: i === 0 ? 'running' : 'completed', checkpoint_json: {}, metrics_json: {},
  }))
  return { plan, run, nodes }
}

describe('WorkPlanner complete bounded node reads', () => {
  it.each([0, 50, 101])('returns every status node for %i nodes, including terminal nodes', async count => {
    const { nodes, run } = fixture(count)
    const r = replay(nodes, run)
    const snapshot = await r.service.getStatus('tenant', 'run')
    expect(snapshot.nodes?.map(node => node.id)).toEqual(nodes.map(node => node.id))
    expect(r.fetchRows.reduce((a, b) => a + b, 0)).toBe(count)
    expect(Math.max(...r.fetchRows)).toBeLessThanOrEqual(50)
    const declaration = r.statements.find(s => s.sql.startsWith('declare '))!
    expect(declaration.sql).not.toContain('select *')
    expect(declaration.sql).not.toContain('"output_json"')
    expect(declaration.sql).toContain('order by "created_at" asc')
    expect(declaration.parameters).toEqual(['tenant', 'run'])
    expect(r.statements.some(s => s.sql.startsWith('close '))).toBe(true)
    await r.db.destroy()
  })

  it('checks only the requested initial plan, preserving conflicting-plan rejection', async () => {
    const { plan, nodes, run } = fixture(101)
    const r = replay(nodes, run)
    vi.spyOn(r.service, 'getStatus').mockResolvedValue({ id: 'run' } as any)
    await r.service.createRun({ tenantId: 'tenant', idempotencyKey: 'key', plan: plan as any })
    expect(r.fetchRows).toEqual([1])
    nodes[0].node_type = 'email_retrieval'
    await expect(r.service.createRun({ tenantId: 'tenant', idempotencyKey: 'key', plan: plan as any }))
      .rejects.toMatchObject({ code: 'PLAN_INVALID' })
    await r.db.destroy()
  })

  it('keeps the complete expansion graph and rejects a cycle crossing fetch boundaries', async () => {
    const { nodes, run } = fixture(101)
    nodes[0].depends_on_json = ['new']
    const r = replay(nodes, run)
    await expect(r.service.expandNodeChildren({ tenantId: 'tenant', runId: 'run', parentNodeId: 'id0',
      parentLeaseOwner: 'worker', parentLeaseGeneration: 1,
      children: [{ node_key: 'new', expansion_key: 'new', node_type: 'prepared_lookup', execution_pool: 'coordinator', input: {}, depends_on: ['n100'] }],
    })).rejects.toThrow('Expanded WorkPlanner graph contains a cycle.')
    expect(r.fetchRows).toEqual([50, 50, 1])
    expect(r.statements.find(s => s.sql.startsWith('declare '))?.parameters).toEqual(['tenant', 'run'])
    await r.db.destroy()
  })
})
