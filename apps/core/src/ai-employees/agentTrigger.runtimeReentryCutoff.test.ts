import {
  type CompiledQuery,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  getDatabaseTenantContext,
  runWithDatabaseTenantContext,
} from '../services/DatabaseTenantContext'

const mocks = vi.hoisted(() => ({
  cutoff: '2026-09-29T08:20:00Z' as string | undefined,
  getDatabase: vi.fn(),
  resolveReadiness: vi.fn(),
  recoverSteps: vi.fn(),
  processWaits: vi.fn(),
  processResults: vi.fn(),
  processMailboxDeliveries: vi.fn(),
  queueAdd: vi.fn(),
  inserts: vi.fn(),
}))

vi.mock('../config/env', async importOriginal => ({
  ...await importOriginal<typeof import('../config/env')>(),
  env: {
    get SARA_BACKGROUND_PROCESSING_CUTOFF_UTC() {
      return mocks.cutoff
    },
  },
}))
vi.mock('../config/database', () => ({ getDatabase: mocks.getDatabase }))
vi.mock('../queues', () => ({
  getAiEmployeeRunQueue: () => ({ getJob: vi.fn().mockResolvedValue(null), add: mocks.queueAdd }),
  resolveAiEmployeeRunQueueForJob: async () => ({ getJob: vi.fn().mockResolvedValue(null), add: mocks.queueAdd }),
}))
vi.mock('./registry', () => ({
  listRunnableAgentLoopVersions: () => [{ id: 'canonical' }],
  resolveRunnableAgentLoopVersionId: () => 'canonical',
}))
vi.mock('./canonical/runtime/schemaReadiness', () => ({
  resolveAgentRuntimeSchemaReadiness: mocks.resolveReadiness,
}))
vi.mock('./canonical/runtime/stepRecovery', () => ({
  recoverInterruptedAgentRunSteps: mocks.recoverSteps,
}))
vi.mock('./canonical/runtime/WaitRequestRuntime', () => ({
  processDueAgentSessionWaits: mocks.processWaits,
}))
vi.mock('./canonical/subprocess/resultDelivery', () => ({
  processDueSubprocessResultDeliveries: mocks.processResults,
}))
vi.mock('../coreengine/mailboxPersistencePorts', () => ({
  processDueMailboxDeliveries: mocks.processMailboxDeliveries,
}))
vi.mock('./canonical/runtime/runtimeEventDualWrite', () => ({
  createRuntimeEventDualWriteFanout: vi.fn(),
}))
vi.mock('./canonical/runtime/emitRuntimeEvent', () => ({
  createRuntimeEventFanoutErrorReporter: vi.fn(),
  recoverChatRuntimeBookkeeping: vi.fn().mockResolvedValue({ errors: 0 }),
}))

import {
  loadDueSessions,
  processAiEmployeeRuntimeReentry,
  runtimeReentryCutoffSkipReason,
} from './agentTrigger'

const cutoffEpoch = Date.parse('2026-09-29T08:20:00Z')

function database(tasks: any[]) {
  const db: any = {
    selectFrom(table: string) {
      const query: any = new Proxy(
        {},
        {
          get: (_target, key) => {
            if (key === 'execute') return async () => (table === 'task' ? tasks : [])
            if (key === 'executeTakeFirst') return async () => undefined
            if (key === 'then') return undefined
            return () => query
          },
        }
      )
      return query
    },
    insertInto() {
      mocks.inserts()
      throw new Error('cutoff source must not create a trigger')
    },
  }
  return db
}

const RESEARCH_TENANT_ID = '20000000-0000-4000-8000-000000000001'
const RESEARCH_SESSION_ID = '40000000-0000-4000-8000-000000000001'
const RESEARCH_DISPATCH_ID = '50000000-0000-4000-8000-000000000001'

function researchDatabase(parentRunStartedAt: Date | null) {
  const executions: Array<{
    sql: string
    tenantId: string | null
    isPlatformAdmin: boolean
    tenantRole: string | null
    rows: Record<string, unknown>[]
  }> = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () =>
    ({
      executeQuery: async (query: CompiledQuery) => {
        const context = getDatabaseTenantContext()
        const sessionQuery = query.sql.includes('from "agent_session" as "session"')
        const parentQuery =
          query.sql.includes('from "agent_subprocess_dispatch" as "dispatch"') && !sessionQuery
        const rows: Record<string, unknown>[] = sessionQuery
          ? [
              {
                id: RESEARCH_SESSION_ID,
                tenant_id: RESEARCH_TENANT_ID,
                session_type: 'research',
                source_entity_type: 'agent_subprocess_dispatch',
                source_entity_id: RESEARCH_DISPATCH_ID,
                assigned_agent_id: '30000000-0000-4000-8000-000000000001',
                agent_loop_version: 'canonical',
                status: 'active',
                updated_at: new Date(cutoffEpoch + 2),
                next_recheck_at: new Date(cutoffEpoch + 2),
                session_version: 1,
                active_run_id: null,
                // The dispatch join in the platform-context query is hidden by tenant RLS.
                source_human_activity_at: null,
              },
            ]
          : parentQuery &&
              context?.tenantId === RESEARCH_TENANT_ID &&
              context.tenantRole === 'worker' &&
              context.isPlatformAdmin === false &&
              parentRunStartedAt
            ? [{ started_at: parentRunStartedAt }]
            : []
        executions.push({
          sql: query.sql,
          tenantId: context?.tenantId ?? null,
          isPlatformAdmin: context?.isPlatformAdmin ?? false,
          tenantRole: context?.tenantRole ?? null,
          rows: rows.map((row) => ({ ...row })),
        })
        return { rows }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streaming is not used by runtime reentry')
      },
    }) as never
  const db = new Kysely<Record<string, never>>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, executions }
}

function configureRuntimeMocks() {
  mocks.resolveReadiness.mockResolvedValue({
    activationEnabled: true,
    schemaReady: true,
    ready: true,
    reason: 'ready',
    missingRequirements: [],
  })
  mocks.recoverSteps.mockResolvedValue({
    scannedRuns: 0,
    recoveredSteps: 0,
    blockedRuns: [],
    asksRaised: 0,
    outcomes: [],
  })
  mocks.processWaits.mockResolvedValue({
    scanned: 0,
    timersResolved: 0,
    dependenciesResolved: 0,
    expired: 0,
    sessionsWoken: 0,
  })
  mocks.processResults.mockResolvedValue({
    scanned: 0,
    leased: 0,
    delivered: 0,
    deliveryBlocked: 0,
    retried: 0,
    deferred: 0,
    waitsResolved: 0,
    sessionsWoken: 0,
    eventsPersisted: 0,
    errors: 0,
  })
  mocks.processMailboxDeliveries.mockResolvedValue({
    scanned: 0,
    leased: 0,
    delivered: 0,
    deliveryBlocked: 0,
    retried: 0,
    errors: 0,
  })
}

describe('AI employee runtime reentry cutoff', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.cutoff = '2026-09-29T08:20:00Z'
    configureRuntimeMocks()
  })

  it('counts a pre-cutoff task source as skipped and admits a post-cutoff human change', async () => {
    const task = {
      id: '10000000-0000-4000-8000-000000000001',
      tenant_id: '20000000-0000-4000-8000-000000000001',
      assigned_agent_id: '30000000-0000-4000-8000-000000000001',
      agent_loop_version: 'canonical',
      status: 'in_progress',
      control_state: 'active',
      updated_at: new Date('2026-01-01T00:00:00Z'),
      latest_human_activity_at: new Date('2026-01-01T00:00:00Z'),
    }
    mocks.getDatabase.mockReturnValue(database([task]))

    const result = await processAiEmployeeRuntimeReentry({ limit: 50 })

    expect(result.skipped).toBe(1)
    expect(result.dispatched).toBe(0)
    expect(result.results[0]?.skippedReason).toBe('before_processing_cutoff')
    expect(mocks.inserts).not.toHaveBeenCalled()
    expect(mocks.queueAdd).not.toHaveBeenCalled()
    expect(
      runtimeReentryCutoffSkipReason(new Date(cutoffEpoch + 1), {
        configured: true,
        epochMs: cutoffEpoch,
      })
    ).toBeNull()
  })

  it('skips equal or unavailable activity and preserves behavior when unset', () => {
    const configured = { configured: true as const, epochMs: cutoffEpoch }
    expect(runtimeReentryCutoffSkipReason(new Date(cutoffEpoch), configured)).toBe(
      'before_processing_cutoff'
    )
    expect(runtimeReentryCutoffSkipReason(null, configured)).toBe('before_processing_cutoff')
    expect(runtimeReentryCutoffSkipReason('invalid', configured)).toBe('before_processing_cutoff')
    expect(runtimeReentryCutoffSkipReason(null, { configured: false })).toBeNull()
  })

  it('resolves a platform-hidden Research source under that child tenant and admits its exact post-cutoff parent', async () => {
    const parentRunStartedAt = new Date(cutoffEpoch + 1)
    const { db, executions } = researchDatabase(parentRunStartedAt)
    const rows = await runWithDatabaseTenantContext(
      {
        tenantId: null,
        userId: null,
        tenantRole: 'platform_worker',
        isPlatformAdmin: true,
      },
      () => loadDueSessions(db as never, { limit: 50 }, { configured: true, epochMs: cutoffEpoch })
    )

    const platformQuery = executions.find((execution) =>
      execution.sql.includes('from "agent_session" as "session"')
    )
    const tenantQuery = executions.find((execution) =>
      execution.sql.includes('from "agent_subprocess_dispatch" as "dispatch"')
    )
    expect(platformQuery?.tenantId).toBeNull()
    expect(platformQuery?.isPlatformAdmin).toBe(true)
    expect(platformQuery?.rows[0]?.source_human_activity_at).toBeNull()
    expect(
      runtimeReentryCutoffSkipReason(platformQuery?.rows[0]?.source_human_activity_at as null, {
        configured: true,
        epochMs: cutoffEpoch,
      })
    ).toBe('before_processing_cutoff')
    expect(tenantQuery?.tenantId).toBe(RESEARCH_TENANT_ID)
    expect(tenantQuery?.tenantRole).toBe('worker')
    expect(tenantQuery?.isPlatformAdmin).toBe(false)
    expect(tenantQuery?.sql).toContain('"parent_run"."tenant_id" = "dispatch"."tenant_id"')
    expect(tenantQuery?.sql).toContain('"parent_run"."id" = "dispatch"."parent_run_id"')
    expect(tenantQuery?.sql).toContain('"parent_run"."session_id" = "dispatch"."parent_session_id"')
    expect(tenantQuery?.sql).toContain('"dispatch"."tenant_id" = $1')
    expect(tenantQuery?.sql).toContain('"dispatch"."id" = $2')
    expect(tenantQuery?.sql).toContain('"dispatch"."child_session_id" = $3')
    expect(rows[0]?.source_human_activity_at).toEqual(parentRunStartedAt)
    expect(
      runtimeReentryCutoffSkipReason(rows[0]?.source_human_activity_at, {
        configured: true,
        epochMs: cutoffEpoch,
      })
    ).toBeNull()
    await db.destroy()
  })

  it('fails closed and does not queue a Research child when tenant-scoped lineage is missing', async () => {
    const { db, executions } = researchDatabase(null)
    mocks.getDatabase.mockReturnValue(db)

    const result = await runWithDatabaseTenantContext(
      {
        tenantId: null,
        userId: null,
        tenantRole: 'platform_worker',
        isPlatformAdmin: true,
      },
      () => processAiEmployeeRuntimeReentry({ limit: 50 })
    )

    expect(result.skipped).toBe(1)
    expect(result.dispatched).toBe(0)
    expect(result.results[0]?.skippedReason).toBe('before_processing_cutoff')
    expect(mocks.queueAdd).not.toHaveBeenCalled()
    expect(mocks.inserts).not.toHaveBeenCalled()
    expect(
      executions.some(
        (execution) =>
          execution.sql.includes('from "agent_subprocess_dispatch" as "dispatch"') &&
          execution.tenantId === RESEARCH_TENANT_ID &&
          execution.tenantRole === 'worker' &&
          !execution.isPlatformAdmin
      )
    ).toBe(true)
    await db.destroy()
  })
})
