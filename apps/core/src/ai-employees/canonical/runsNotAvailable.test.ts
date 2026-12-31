import { afterEach, describe, expect, it, vi } from 'vitest'

const note = vi.hoisted(() => vi.fn())
const turn = vi.hoisted(() => vi.fn(async () => ({ runId: 'run', status: 'completed' })))
// A database that answers every query with no rows: no external employee, no blocked order.
vi.mock('../../config/database', async (original) => {
  const { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } = await import('kysely')
  const db = new Kysely({ dialect: {
    createAdapter: () => new PostgresAdapter(), createDriver: () => new DummyDriver(),
    createIntrospector: (kysely) => new PostgresIntrospector(kysely), createQueryCompiler: () => new PostgresQueryCompiler(),
  } })
  return { ...(await original<typeof import('../../config/database')>()), getDatabase: () => db }
})
vi.mock('./runsNotAvailableNote', () => ({ leaveRunsNotAvailableNote: note }))
vi.mock('./runtime/coordinator', () => ({ runCanonicalTurn: turn }))
vi.mock('../../services/CompanySetupService', () => ({ companySetupService: { notifyIfTerminalAfterAgentRun: vi.fn() } }))

import { canonicalAgentLoopStrategy } from '.'

const run = () => canonicalAgentLoopStrategy.execute({
  tenantId: 't', agentId: 'a', taskId: 'task', sessionType: 'task', sourceType: 'task', sourceEntityType: 'task',
  versionId: 'canonical', source: 'manual', requestedByUserId: null, triggerId: null, reason: 'manual_run',
  overrideVersionId: null,
})

describe('Task runs', () => {
  afterEach(() => { vi.unstubAllEnvs(); vi.clearAllMocks() })

  it('refuses without throwing in a FOSS installation', async () => {
    vi.stubEnv('SARA_DEPLOYMENT_MODE', 'foss')
    await expect(run()).resolves.toMatchObject({ notStarted: 'runs_not_available', runId: '' })
    expect(turn).not.toHaveBeenCalled()
    expect(note).toHaveBeenCalledTimes(1)
  })

  it('runs unchanged elsewhere', async () => {
    vi.stubEnv('SARA_DEPLOYMENT_MODE', 'saas')
    await expect(run()).resolves.toMatchObject({ runId: 'run' })
    expect(turn).toHaveBeenCalledTimes(1)
    expect(note).not.toHaveBeenCalled()
  })
})
