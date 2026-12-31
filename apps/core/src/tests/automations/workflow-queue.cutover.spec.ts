import { Kysely, DummyDriver, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import { AutomationService } from '../../services/AutomationService'
import * as runtime from '../../config/runtimeEnvironment'
import { describe, expect, it, vi } from 'vitest'
import fs from 'node:fs/promises'
import path from 'node:path'

// The tick owns dispatch. Neither the workflow worker nor task writers run in this fixture.
vi.mock('../../services/workflow/WorkflowRuntimeService', () => ({
  workflowRuntimeService: { failStalledAgentRuns: async () => 0 },
  SCHEDULED_SLOT_NOT_CURRENT: 'SCHEDULED_SLOT_NOT_CURRENT',
}))
vi.mock('../../services/TaskService', () => ({ taskService: {} }))
vi.mock('../../services/ProposalService', () => ({ proposalService: {} }))

describe('Workflow queue cutover guard', () => {
  it('registers queue.workflow.run in queue factory and worker runtime', async () => {
    const queuesFile = path.resolve(process.cwd(), 'src/queues/index.ts')
    const workersFiles = [
      path.resolve(process.cwd(), 'src/workers/index.ts'),
      path.resolve(process.cwd(), 'src/workers/factories/coreWorkers.ts'),
      path.resolve(process.cwd(), 'src/workers/workerJobContext.ts'),
    ]

    const [queuesSource, ...workerSources] = await Promise.all([
      fs.readFile(queuesFile, 'utf8'),
      ...workersFiles.map((file) => fs.readFile(file, 'utf8')),
    ])
    const workersSource = workerSources.join('\n')

    expect(queuesSource).toContain('queue.workflow.run')
    expect(queuesSource).toContain('getWorkflowRunQueue')
    expect(workersSource).toContain('createWorkflowRuntimeWorker')
    expect(workersSource).toContain('new Worker<WorkflowRunJobData>(')
    expect(workersSource).toContain("'queue.workflow.run'")
    expect(workersSource).toContain('workflowRuntimeService.processQueuedRun')
  })

  it('routes compiled workflow run requests to enqueue path', async () => {
    const filePath = path.resolve(process.cwd(), 'src/services/WorkflowBuilderService.ts')
    const source = await fs.readFile(filePath, 'utf8')

    expect(source).toContain('workflowRuntimeService.enqueueWorkflowRun')
    expect(source).not.toContain('return workflowRuntimeService.runWorkflow(input)')
  })

  it('does not mirror compiled workflow graph into legacy automation_* tables', async () => {
    const filePath = path.resolve(process.cwd(), 'src/services/WorkflowBuilderService.ts')
    const source = await fs.readFile(filePath, 'utf8')

    expect(source).toContain('Legacy mirror tables (automation_trigger/filter/guard/action)')
    expect(source).not.toContain(".deleteFrom('automation_trigger')")
    expect(source).not.toContain(".deleteFrom('automation_filter')")
    expect(source).not.toContain(".deleteFrom('automation_guard')")
    expect(source).not.toContain(".deleteFrom('automation_action')")
  })

  it('derives schedule dispatch from compiled trigger nodes', async () => {
    const filePath = path.resolve(process.cwd(), 'src/services/AutomationService.ts')
    const source = await fs.readFile(filePath, 'utf8')

    expect(source).toContain('extractCompiledScheduleTrigger')
    expect(source).toContain(".leftJoin('automation_compiled as compiled'")
    expect(source).not.toContain(".where('trigger.trigger_type', '=', 'schedule')")
  })

  it('uses per-step workflow idempotency keys for executable nodes', async () => {
    const filePath = path.resolve(process.cwd(), 'src/services/workflow/WorkflowRuntimeService.ts')
    const source = await fs.readFile(filePath, 'utf8')

    expect(source).toContain('`workflow:${input.runId}:${step}:${currentNodeId}`')
  })

  it('dispatches scheduled automation runs from heartbeat tick', async () => {
    const filePath = path.resolve(process.cwd(), 'src/heartbeat/tickJob.ts')
    const source = await fs.readFile(filePath, 'utf8')

    expect(source).toContain("lane: 'automation.schedule_dispatch'")
    expect(source).toContain('automationService.runDueScheduledAutomations')
  })

  it('does not run automation schedule dispatch from API process timer', async () => {
    const filePath = path.resolve(process.cwd(), 'src/server.ts')
    const source = await fs.readFile(filePath, 'utf8')

    expect(source).not.toContain('runDueScheduledAutomations')
    expect(source).not.toContain('[AutomationScheduler] Tick')
  })
})

it('skips a full Vienna day, advances the slot, and dispatches at midnight or without a limit', async () => {
  const driver = new DummyDriver()
  const evening = new Date('2026-12-15T23:00:00+01:00')
  const midnight = new Date('2026-12-16T00:00:00+01:00')
  const metadata: { routine_daily_limit?: number } = { routine_daily_limit: 2 }
  const schedule = { id: 'routine', trigger_id: 'trigger', tenant_id: 'tenant', created_by: 'owner',
    cadence: { kind: 'hourly' }, next_run_at: evening, graph_json: { metadata } }
  const queries: import('kysely').CompiledQuery[] = []
  driver.acquireConnection = async () => ({
    executeQuery: async (query: import('kysely').CompiledQuery) => {
      queries.push(query)
      if (query.sql.includes('from "automation" as "a"')) return { rows: [schedule] }
      if (query.sql.includes('count(*) as runs')) {
        const now = query.parameters.at(-1) as Date
        return { rows: [{ runs: now < midnight ? '2' : '0' }] }
      }
      if (query.sql.startsWith('update "automation_trigger"')) schedule.next_run_at = query.parameters[0] as Date
      return { rows: [] }
    },
  }) as never
  const db = new Kysely<import('../../config/database').Database>({ dialect: {
    createDriver: () => driver, createAdapter: () => new PostgresAdapter(),
    createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  vi.useFakeTimers({ toFake: ['Date'] })
  try {
    vi.spyOn(runtime, 'getCapturedRuntimeEnvironment').mockReturnValue('dev')
    const service = new AutomationService(db)
    vi.spyOn(service, 'routineProfile').mockResolvedValue({ timezone: 'Europe/Vienna' })
    const run = vi.spyOn(service, 'runNow').mockResolvedValue({} as never)
    vi.setSystemTime(evening)
    expect(await service.runDueScheduledAutomations()).toMatchObject({ skipped: 1, triggered: 0 })
    expect(run).not.toHaveBeenCalled()
    const count = queries.find(q => q.sql.includes('count(*) as runs'))!
    expect(count.sql).toContain("run_kind = 'main'")
    expect(count.sql).toContain("at time zone 'Europe/Vienna'")
    expect(count.sql).toContain("inputs_snapshot->>'trigger' = 'manual'")
    expect(count.sql).not.toContain('status')
    expect(queries.find(q => q.sql.startsWith('insert into "automation_run"'))?.parameters)
      .toContainEqual({ cycle_status: 'übersprungen', message: 'Das Tageslimit von 2 Läufen ist erreicht.' })
    expect(schedule.next_run_at).toEqual(midnight)
    vi.setSystemTime(midnight)
    expect(await service.runDueScheduledAutomations()).toMatchObject({ triggered: 1 })
    delete metadata.routine_daily_limit
    vi.setSystemTime(schedule.next_run_at)
    expect(await service.runDueScheduledAutomations()).toMatchObject({ triggered: 1 })
    expect(queries.filter(q => q.sql.includes('count(*) as runs'))).toHaveLength(2)
    expect(run).toHaveBeenCalledTimes(2)
  } finally {
    vi.restoreAllMocks()
    vi.useRealTimers()
    await db.destroy()
  }
})
