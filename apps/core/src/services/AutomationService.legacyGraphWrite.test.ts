import { beforeEach, describe, expect, it, vi } from 'vitest'

const { events, firstRows, saveGraph, compileGraph, enqueueWorkflowRun } = vi.hoisted(() => ({
  events: [] as string[],
  firstRows: {} as Record<string, unknown[]>,
  saveGraph: vi.fn(),
  compileGraph: vi.fn(),
  enqueueWorkflowRun: vi.fn(),
}))

/** A Kysely-shaped chain: `executeTakeFirst()` pops the next queued row for its table. */
function chain(table: string): unknown {
  const target = function () {}
  const proxy: unknown = new Proxy(target, {
    get(_target, prop) {
      if (prop === 'then') return undefined
      if (prop === 'execute') return async () => []
      if (prop === 'executeTakeFirst') return async () => firstRows[table]?.shift()
      return () => proxy
    },
    apply: () => proxy,
  })
  return proxy
}

vi.mock('../config/database', () => ({
  getDatabase: () => ({
    selectFrom: (table: string) => chain(table.split(' ')[0]),
    updateTable: (table: string) => chain(table),
    insertInto: (table: string) => chain(table),
    deleteFrom: (table: string) => chain(table),
    transaction: () => ({
      execute: async (callback: (trx: unknown) => Promise<unknown>) => {
        events.push('mirror-transaction')
        return callback({
          selectFrom: (table: string) => chain(table),
          updateTable: (table: string) => chain(table),
          insertInto: (table: string) => chain(table),
          deleteFrom: (table: string) => chain(table),
        })
      },
    }),
  }),
}))
vi.mock('./WorkflowBuilderService', () => ({
  workflowBuilderService: { saveGraph, compileGraph },
}))
vi.mock('./workflow/WorkflowRuntimeService', () => ({
  workflowRuntimeService: { enqueueWorkflowRun },
}))

import { AutomationService } from './AutomationService'
import type { WorkflowGraphOwnershipSnapshot } from './workflow/legacyAutomationGraph'

const AUTOMATION_ID = 'automation-1'

function details(actions: Array<Record<string, unknown>>) {
  return {
    id: AUTOMATION_ID,
    tenant_id: 'tenant-1',
    name: 'Weekly',
    write_protected: false,
    trigger: {
      trigger_type: 'manual',
      event_key: null,
      schedule_cron: null,
      schedule_timezone: null,
      source_provider: null,
    },
    filters: [],
    aggregation: null,
    actions,
    destinations: [],
    guards: [],
    recent_runs: [],
  }
}

const SUPPORTED = [{ action_type: 'system', system_action_key: 'timeline_query', inputs: {} }]
const LEGACY_OWNED: WorkflowGraphOwnershipSnapshot = {
  graph: { graph_version: 3 },
  compiled: { compiled_version: 3, compiler_meta: { source: 'legacy_import' } },
}
const BUILDER_OWNED: WorkflowGraphOwnershipSnapshot = {
  graph: { graph_version: 7 },
  compiled: { compiled_version: 7, compiler_meta: { source: 'visual_builder' } },
}

function serviceWith(snapshot: WorkflowGraphOwnershipSnapshot, actions = SUPPORTED) {
  const service = new AutomationService()
  vi.spyOn(service, 'getById').mockResolvedValue(details(actions) as never)
  vi.spyOn(
    service as unknown as { readGraphOwnership: () => Promise<WorkflowGraphOwnershipSnapshot> },
    'readGraphOwnership'
  ).mockImplementation(async () => {
    events.push('ownership-read')
    return snapshot
  })
  return service
}

describe('AutomationService legacy graph writes', () => {
  beforeEach(() => {
    events.length = 0
    for (const key of Object.keys(firstRows)) delete firstRows[key]
    saveGraph.mockReset().mockImplementation(async () => {
      events.push('saveGraph')
      return { graph_version: 4, graph_hash: 'h4', warnings: [] }
    })
    compileGraph.mockReset().mockImplementation(async () => {
      events.push('compileGraph')
      return {}
    })
    enqueueWorkflowRun.mockReset().mockResolvedValue({ run: { id: 'run-1' } })
  })

  it('a rename decides before the mirror transaction and never re-derives the graph', async () => {
    const service = serviceWith(BUILDER_OWNED)

    await service.update('tenant-1', AUTOMATION_ID, 'user-1', { name: 'Renamed' })

    expect(events).toEqual(['ownership-read', 'mirror-transaction'])
    expect(saveGraph).not.toHaveBeenCalled()
    expect(compileGraph).not.toHaveBeenCalled()
  })

  it('a step change against a builder-owned graph is refused before any mirror row is written', async () => {
    const service = serviceWith(BUILDER_OWNED)

    await expect(
      service.update('tenant-1', AUTOMATION_ID, 'user-1', { actions: SUPPORTED as never })
    ).rejects.toMatchObject({ code: 'WORKFLOW_GRAPH_STALE_WRITE', statusCode: 409 })
    expect(events).toEqual(['ownership-read'])
  })

  it('a step change that keeps an unsupported existing action is refused before any mirror row is written', async () => {
    const service = serviceWith(LEGACY_OWNED, [
      { action_type: 'system', system_action_key: 'agent.delegate', inputs: {} },
    ])

    await expect(
      service.update('tenant-1', AUTOMATION_ID, 'user-1', {
        trigger: { trigger_type: 'manual' } as never,
      })
    ).rejects.toMatchObject({ code: 'WORKFLOW_ACTION_UNSUPPORTED', statusCode: 422 })
    expect(events).toEqual(['ownership-read'])
    expect(saveGraph).not.toHaveBeenCalled()
  })

  it('re-derives a legacy-owned graph with the observed version and compiles exactly what it saved', async () => {
    const service = serviceWith(LEGACY_OWNED)

    await service.update('tenant-1', AUTOMATION_ID, 'user-1', { actions: SUPPORTED as never })

    expect(events).toEqual(['ownership-read', 'mirror-transaction', 'saveGraph', 'compileGraph'])
    expect(saveGraph).toHaveBeenCalledWith(
      expect.objectContaining({ expectedGraphVersion: 3, source: 'legacy_import' })
    )
    expect(compileGraph).toHaveBeenCalledWith(
      expect.objectContaining({ expectedGraphVersion: 4, source: 'legacy_import' })
    )
  })

  it('runNow compiles a saved but never compiled graph instead of refusing it as builder-owned', async () => {
    const service = serviceWith({ graph: { graph_version: 2 }, compiled: null })
    firstRows.automation = [{ id: AUTOMATION_ID }]
    firstRows.automation_compiled = [undefined, { automation_id: AUTOMATION_ID }]

    await service.runNow('tenant-1', AUTOMATION_ID, 'user-1')

    expect(saveGraph).not.toHaveBeenCalled()
    expect(compileGraph).toHaveBeenCalledWith(
      expect.objectContaining({ automationId: AUTOMATION_ID, expectedGraphVersion: 2 })
    )
    expect(enqueueWorkflowRun).toHaveBeenCalledTimes(1)
  })
})
