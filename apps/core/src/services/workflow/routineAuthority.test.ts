import { expect, it, vi } from 'vitest'
import { runWithDatabaseTenantContext } from '../DatabaseTenantContext'
import { createRecordingKysely } from '../../tests/recording-kysely'
import { AutomationService, automationService } from '../AutomationService'
import { compileWorkflowNodes } from './graphCompiler'
import { WorkflowBuilderService, isBuiltInMailWorkflow } from '../WorkflowBuilderService'
import { RoutineService } from './RoutineService'

vi.mock('../../config/database', () => ({ getDatabase: () => ({}) }))
vi.mock('../NotificationService', () => ({}))
vi.mock('../ProposalService', () => ({}))
vi.mock('../TaskService', () => ({}))
vi.mock('../logging/TelemetryService', () => ({}))
vi.mock('../hat-context', () => ({}))
vi.mock('../ProposalGovernanceService', () => ({ PROPOSAL_TYPES: [], PROPOSAL_FEATURE_KEYS: [] }))
vi.mock('./WorkflowRuntimeService', () => ({
  SCHEDULED_SLOT_NOT_CURRENT: 'SCHEDULED_SLOT_NOT_CURRENT',
  workflowRuntimeService: {
    enqueueWorkflowRun: async ({ userId }: { userId: string }) => ({ queued: true, userId }),
    failStalledAgentRuns: async () => 0,
  },
}))

const actor = { tenantId: 'workspace', automationId: 'routine', userId: 'member' }
function setup(signer: string | null, maker = 'author', scheduled = true) {
  const row = { id: actor.automationId, created_by: maker, signoff_user_id: signer,
    dry_run_only: true, enable_writes: false, filters: [], destinations: [], actions: [], scheduled, trigger_type: scheduled ? 'schedule' : 'event', write_protected: false }
  const fixture = createRecordingKysely(i => {
    const { sql } = fixture.queries[i]!
    if (sql.includes('from "automation"')) return [row]
    if (sql.includes('from "automation_compiled"')) return [{ automation_id: row.id }]
    return []
  })
  const builder = new WorkflowBuilderService(fixture.db)
  vi.spyOn(automationService, 'getById').mockResolvedValue(row as never)
  const service = new AutomationService(fixture.db)
  vi.spyOn(service, 'getById').mockResolvedValue({ ...row, trigger: { trigger_type: row.trigger_type } } as never)
  return { builder, service, ...fixture }
}

it('checks workspace membership even when the creator nominates another signer', async () => {
  const { db, queries } = setup('author')
  await expect(new RoutineService().save('workspace', 'member', { signoff_user_id: 'author' }, undefined, db))
    .rejects.toMatchObject({ statusCode: 404 })
  expect(queries[0]?.sql).toContain('user_roles')
  expect(queries[0]?.parameters).toEqual(['author', 'workspace'])
})

it('uses the creator for both the holiday profile and the scheduled dispatch', async () => {
  const row = { id: 'routine', tenant_id: 'workspace', created_by: 'member', signoff_user_id: 'author',
    updated_by: 'other', cadence: { kind: 'hourly' }, next_run_at: new Date(Date.now() - 1000) }
  const fixture = createRecordingKysely(i => i === 0 ? [row] : [])
  const service = new AutomationService(fixture.db)
  const profile = vi.spyOn(service, 'routineProfile').mockResolvedValue({})
  const run = vi.spyOn(service, 'runNow').mockResolvedValue({ queued: true } as never)
  await service.runDueScheduledAutomations()
  expect(profile).toHaveBeenCalledWith('workspace', 'member')
  expect(run).toHaveBeenCalledWith('workspace', 'routine', 'member', undefined, 'schedule', expect.anything())
})

it.each([['author', 'author'], [null, 'author'], ['member', 'author'], ['other', 'author']])(
  'checks the schedule before every mutation or launch (signer %s, maker %s)', async (signer, maker) => {
    const { builder, service, queries } = setup(signer, maker!)
    const args = ['workspace', 'routine', 'member'] as const
    for (const action of [
      () => builder.saveGraph({ ...actor, graph: { nodes: [], edges: [] } }),
      () => builder.compileGraph(actor), () => builder.publish(actor),
      () => builder.setWriteProtect({ ...actor, enabled: false }), () => builder.run(actor),
      () => service.update(...args, { name: 'changed' }), () => service.setEnabled(...args, false),
      () => service.runNow(...args),
    ]) await expect(action()).rejects.toMatchObject({ statusCode: 404 })
    expect(queries.every(q => q.sql.startsWith('select'))).toBe(true)
  })

it.each([['author', 'member', true], ['member', 'member', true], [null, 'member', true], [null, 'author', false]] as const)(
  'keeps delegated signoff, self-signed, own scheduled and shared event workflows usable (%s, %s, %s)', async (signer, maker, scheduled) => {
    const { builder, service, queries } = setup(signer, maker, scheduled)
    await builder.setWriteProtect({ ...actor, enabled: true })
    expect(queries.some(q => q.sql.startsWith('update "automation"'))).toBe(true)
    await expect(builder.run({ ...actor, trigger: scheduled ? 'manual' : 'event' })).resolves.toMatchObject({ queued: true, userId: 'member' })
    await expect(service.runNow('workspace', 'routine', 'member')).resolves.toMatchObject({ queued: true, userId: 'member' })
  })

it('binds a foreign edit to the stored graph and compiled version even if the creator compiles it', async () => {
  let graph: unknown
  const fixture = createRecordingKysely(i => {
    const { sql, parameters } = fixture.queries[i]!
    if (sql.includes('from "automation"')) return [{ id: 'routine', created_by: 'author', updated_by: 'author',
      signoff_user_id: null, scheduled: false, write_protected: false }]
    if (sql.includes('INSERT INTO automation_graph')) {
      graph = JSON.parse(String(parameters[1]))
      return [{ graph_version: 1, graph_hash: 'test' }]
    }
    if (sql.includes('from "automation_graph"') && graph) return [{ graph_json: graph, graph_version: 1, graph_hash: 'test' }]
    if (sql.includes('from "tool_catalog"')) return [{ tool_key: 'workspace.latest_prepared_brief', risk_level: 'read' }]
    return []
  })
  const builder = new WorkflowBuilderService(fixture.db)
  await builder.saveGraph({ ...actor, graph: {
    metadata: { shared_instructions: false },
    nodes: [{ id: 'event', type: 'trigger.event', data: { event_key: 'task.status_changed' } },
      { id: 'tool', type: 'tool.call', data: { tool_key: 'workspace.latest_prepared_brief' } }],
    edges: [{ id: 'edge', source: 'event', target: 'tool' }],
  } })
  await builder.compileGraph({ ...actor, userId: 'author', expectedGraphVersion: 1 })
  const insert = fixture.queries.find(q => q.sql.startsWith('insert into "automation_compiled"'))
  expect(insert?.parameters).toContainEqual(expect.objectContaining({ shared_instructions: true }))
})

it.each(['ensureHatSentMailOnboardingV1Template', 'ensureHatSentContactIntelligenceV1Template'] as const)(
  'recognizes the fixed steps of %s, never a modified copy', async method => {
    const { db } = createRecordingKysely(() => [])
    const builder = new WorkflowBuilderService(db)
    vi.spyOn(automationService, 'create').mockResolvedValue({ id: 'template' } as never)
    const save = vi.spyOn(builder, 'saveGraph').mockResolvedValue({ graph_version: 1, graph_hash: 'test', warnings: [] })
    vi.spyOn(builder, 'compileGraph').mockResolvedValue({} as never)
    vi.spyOn(builder, 'publish').mockResolvedValue({} as never)
    await builder[method](actor)
    const { graph } = save.mock.calls[0]![0]
    const nodes = compileWorkflowNodes(graph.nodes, graph.edges)
    expect(isBuiltInMailWorkflow(nodes, 'n_1')).toBe(true)
    expect(isBuiltInMailWorkflow(nodes, 'n_2')).toBe(false)
    nodes.n_2!.config.payload = { stage: 'context', hat_id: 'changed' }
    expect(isBuiltInMailWorkflow(nodes, 'n_1')).toBe(false)
  })

function writesOnly(query: { sql: string }) {
  return !/^\s*(select\b|with ranked as\b)/i.test(query.sql)
}

it.each([
  ['admin', 'author', true],
  ['admin', null, true],
  ['user', 'member', true],
  ['user', 'member', false],
] as const)('lets a scoped %s stop a routine signed by %s (scheduled %s) without altering it', async (tenantRole, signer, scheduled) => {
  await runWithDatabaseTenantContext({ tenantId: actor.tenantId, userId: actor.userId, tenantRole }, async () => {
    const { service, builder, queries } = setup(signer, 'author', scheduled)
    const args = ['workspace', 'routine', 'member'] as const
    await service.setEnabled(...args, false)
    await builder.publish({ ...actor, is_enabled: false })
    await builder.publish({ ...actor, is_enabled: false, dry_run_only: true, enable_writes: false })
    const writes = queries.filter(writesOnly)
    expect(writes).toHaveLength(3)
    for (const write of writes) {
      expect(write.sql).toMatch(/^update "automation" set /)
      expect(write.sql).toContain('"tenant_id" =')
      expect(write.sql).not.toMatch(/dry_run_only|enable_writes|signoff_user_id|created_by/)
      expect(write.parameters).toContain(false)
    }
    for (const change of [
      () => service.setEnabled(...args, true), () => service.update(...args, { name: 'changed' }),
      () => service.runNow(...args), () => builder.run(actor), () => builder.compileGraph(actor),
      () => builder.saveGraph({ ...actor, graph: { nodes: [], edges: [] } }),
      () => builder.publish({ ...actor, is_enabled: true }),
      () => builder.publish({ ...actor, is_enabled: false, enable_writes: true }),
      () => builder.publish({ ...actor, is_enabled: false, dry_run_only: false }),
    ]) await expect(change()).rejects.toMatchObject({ statusCode: 404 })
    expect(queries.filter(writesOnly)).toHaveLength(3)
  })
})

it.each([
  ['workspace', 'member', 'user', 'author'],
  ['workspace', 'other', 'admin', 'member'],
  ['other', 'member', 'admin', 'member'],
  ['workspace', 'member', 'platform_admin', 'author'],
])('does not infer stop authority from another scope or role (%s, %s, %s, %s)', async (tenantId, userId, tenantRole, signer) => {
  const { service, builder, queries } = setup(signer)
  await runWithDatabaseTenantContext({ tenantId, userId, tenantRole }, async () => {
    await expect(service.setEnabled('workspace', 'routine', 'member', false)).rejects.toMatchObject({ statusCode: 404 })
    await expect(builder.publish({ ...actor, is_enabled: false })).rejects.toMatchObject({ statusCode: 404 })
  })
  expect(queries.every(q => q.sql.startsWith('select'))).toBe(true)
})

it.each(['list', 'publish', 'form'] as const)('keeps a departed creator’s schedule manageable through %s', async path => {
  const next = new Date('2027-01-03T08:00:00Z')
  const row = { id: 'routine', tenant_id: 'workspace', created_by: 'departed', signoff_user_id: 'departed',
    scheduled: true, is_enabled: true, write_protected: false }
  const fixture = createRecordingKysely(i => {
    const { sql } = fixture.queries[i]!
    if (sql.includes('from "automation_trigger"') && !sql.includes('from "automation"')) {
      return [{ automation_id: row.id, trigger_type: 'schedule', cadence: { kind: 'hourly' }, next_run_at: next }]
    }
    if (sql.includes('from "automation"') && !sql.includes('and "created_by" =')) return [row]
    if (sql.startsWith('update "automation"')) row.is_enabled = false
    return []
  })
  const { db, queries } = fixture
  const service = new AutomationService(db)
  await runWithDatabaseTenantContext({ tenantId: 'workspace', userId: 'member', tenantRole: 'admin' }, async () => {
    if (path === 'list') {
      await expect(service.list('workspace', undefined, 'member')).resolves.toMatchObject([
        { id: row.id, is_enabled: true, can_disable: true, trigger: { next_run_at: next } },
      ])
      await expect(service.routineProfile('workspace', 'departed')).rejects.toMatchObject({ statusCode: 403 })
      return
    }
    if (path === 'publish') {
      await new WorkflowBuilderService(db).publish({ ...actor, is_enabled: false })
    } else {
      await new RoutineService().save('workspace', 'member', { is_enabled: false }, row.id, db, { ownerForm: true })
    }
    expect(row.is_enabled).toBe(false)
    expect(queries.filter(writesOnly)).toHaveLength(1)
  })
})
