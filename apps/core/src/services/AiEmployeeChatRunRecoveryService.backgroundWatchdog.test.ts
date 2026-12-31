import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DummyDriver, Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler, type CompiledQuery } from 'kysely'
import * as runtimeIdentity from '../config/runtimeEnvironment'

const queuePorts = vi.hoisted(() => ({ getAiEmployeeRunQueue: vi.fn() }))
vi.mock('../queues', () => ({ ...queuePorts,
  getAiEmployeeRunQueues: () => [queuePorts.getAiEmployeeRunQueue()],
}))
// The recovery scope calls this existing module lazily in production. Load its large registry
// graph during test collection, so the timed unit case measures the recovery decision itself.
import '../ai-employees/agentTrigger'

import {
  AiEmployeeChatRunRecoveryService,
  judgeBackgroundDependency,
  loadChatRunProviderFailure,
} from './AiEmployeeChatRunRecoveryService'
import { getAiEmployeeChatRuntimeLimits } from '../config/chatRuntimeLimits'
import { getAiEmployeeRunQueue } from '../queues'
import * as queueModule from '../queues'
import { chatTurnLifecycleService } from './chat/ChatTurnLifecycleService'
import { chatProviderFailureContent, providerFailedSemanticFields } from './chat/chatSemanticMessages'

const MINUTE = 60_000
const STALE_AFTER_MS = 5 * MINUTE
const NOW = Date.parse('2026-08-31T03:30:00.000Z')

function dependency(
  overrides: Partial<{
    run_id: string | null
    status: string | null
    last_progress_ms: number | null
    completed_at_ms: number | null
  }> = {}
) {
  return {
    run_id: 'broker-1',
    status: 'executing',
    last_progress_ms: NOW - MINUTE,
    completed_at_ms: null,
    ...overrides,
  }
}

describe('judgeBackgroundDependency', () => {
  const base = { nowMs: NOW, staleAfterMs: STALE_AFTER_MS }

  it('waits while the turn has not yet waited out the window', () => {
    expect(
      judgeBackgroundDependency({
        ...base,
        turnUpdatedAtMs: NOW - MINUTE,
        dependencies: [dependency({ last_progress_ms: NOW - 60 * MINUTE })],
      })
    ).toEqual({ action: 'wait' })
  })

  it('waits on a long run that keeps stamping progress', () => {
    // The two Evidence Research runs that produced usable answers took 3m51s
    // and 6m16s of continuous progress. Neither may be touched.
    expect(
      judgeBackgroundDependency({
        ...base,
        turnUpdatedAtMs: NOW - 20 * MINUTE,
        dependencies: [dependency({ last_progress_ms: NOW - 30_000 })],
      })
    ).toEqual({ action: 'wait' })
  })

  it('releases and cancels when a live dependency stopped stamping progress', () => {
    // The incident's exact shape: broker progress frozen at +3.9s while the
    // engine kept working for 49 minutes.
    expect(
      judgeBackgroundDependency({
        ...base,
        turnUpdatedAtMs: NOW - 49 * MINUTE,
        dependencies: [
          dependency({ run_id: 'broker-incident', last_progress_ms: NOW - 49 * MINUTE }),
        ],
      })
    ).toEqual({
      action: 'release',
      reason: 'stale_progress',
      cancel_run_ids: ['broker-incident'],
    })
  })

  it('gives the handoff sweep a fair window before releasing a terminal dependency', () => {
    const justFinished = judgeBackgroundDependency({
      ...base,
      turnUpdatedAtMs: NOW - 40 * MINUTE,
      dependencies: [
        dependency({ status: 'completed', completed_at_ms: NOW - MINUTE, last_progress_ms: null }),
      ],
    })
    expect(justFinished).toEqual({ action: 'wait' })

    const longFinished = judgeBackgroundDependency({
      ...base,
      turnUpdatedAtMs: NOW - 40 * MINUTE,
      dependencies: [
        dependency({
          status: 'failed',
          completed_at_ms: NOW - 30 * MINUTE,
          last_progress_ms: null,
        }),
      ],
    })
    expect(longFinished).toEqual({
      action: 'release',
      reason: 'terminal_dependency',
      cancel_run_ids: [],
    })
  })

  it('releases a turn parked on nothing at all', () => {
    expect(
      judgeBackgroundDependency({
        ...base,
        turnUpdatedAtMs: NOW - 6 * MINUTE,
        dependencies: [],
      })
    ).toEqual({ action: 'release', reason: 'no_dependency', cancel_run_ids: [] })
  })

  it('keeps waiting while any one dependency of several is still alive', () => {
    expect(
      judgeBackgroundDependency({
        ...base,
        turnUpdatedAtMs: NOW - 40 * MINUTE,
        dependencies: [
          dependency({ run_id: 'broker-stalled', last_progress_ms: NOW - 40 * MINUTE }),
          dependency({ run_id: 'broker-live', last_progress_ms: NOW - 10_000 }),
        ],
      })
    ).toEqual({ action: 'wait' })
  })
})

describe('completion recovery discovery scope', () => {
  afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs() })
  it('uses the existing Demo owner gate when configured to allow all tenants', async () => {
    const owner = '00000000-0000-4000-8000-000000000001'
    vi.spyOn(runtimeIdentity, 'getCapturedRuntimeEnvironment').mockReturnValue('demo')
    vi.stubEnv('HEARTBEAT_ALLOW_ALL_TENANTS', 'true')
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_IDS', owner)
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED', 'true')
    const queries: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({ executeQuery: async (query: CompiledQuery) => {
      queries.push(query); return { rows: [] }
    }, streamQuery: async function* () { yield { rows: [] } } }) as never
    const db = new Kysely<any>({ dialect: { createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
      createIntrospector: instance => new PostgresIntrospector(instance), createQueryCompiler: () => new PostgresQueryCompiler() } })
    await new AiEmployeeChatRunRecoveryService(db).recoverTerminalPresentationCompletions()
    expect(queries).toHaveLength(1)
    expect(queries[0]!.sql).toContain('"cause"."tenant_id" in')
    expect(queries[0]!.parameters).toContain(owner)
    await db.destroy()
  })
  it('fails closed before discovery when the configured existing tenant gate denies work', async () => {
    vi.stubEnv('HEARTBEAT_ALLOW_ALL_TENANTS', 'false')
    vi.stubEnv('HEARTBEAT_TENANT_ALLOWLIST', '')
    const db = { selectFrom: vi.fn() }
    await new AiEmployeeChatRunRecoveryService(db as never).recoverTerminalPresentationCompletions()
    expect(db.selectFrom).not.toHaveBeenCalled()
  })
})

describe('retained exact-run provider failure', () => {
  it.each([
    {
      status: 400, code: 'PROVIDER_HTTP_ERROR', runError: { message: 'Provider rejected tools.3.input_schema' },
      reason: 'tool_schema_rejected', de: 'ein Werkzeug von SARA ein ungültiges Format hat', en: 'a SARA tool has an invalid format',
    },
    {
      status: 400, code: 'PROVIDER_HTTP_ERROR', runError: { message: 'Provider rejected tools.list_records' },
      reason: 'tool_schema_rejected', de: 'ein Werkzeug von SARA ein ungültiges Format hat', en: 'a SARA tool has an invalid format',
    },
    {
      status: 400, code: 'PROVIDER_HTTP_ERROR', runError: { message: 'Invalid request' },
      reason: 'request_rejected', de: 'hat die Anfrage als fehlerhaft abgelehnt', en: 'rejected the request as invalid',
    },
    {
      status: null, code: 'PROVIDER_TRANSPORT_NOT_STARTED',
      runError: { code: 'AI_PROVIDER_BUDGET_COVERAGE_REQUIRED', budgetCoverageReason: 'price_unavailable' },
      reason: 'price_unavailable', de: 'kein Preis hinterlegt', en: 'no price is configured',
    },
    {
      status: null, code: 'PROVIDER_TRANSPORT_NOT_STARTED', runError: { code: 'AI_PROVIDER_BUDGET_COVERAGE_REQUIRED' },
      reason: 'budget_unavailable', de: 'kein nutzbares KI-Budget', en: 'no usable workspace AI budget',
    },
    {
      status: 408, code: 'PROVIDER_HTTP_ERROR', runError: null,
      reason: 'timeout', de: 'nicht rechtzeitig geantwortet', en: 'did not respond in time',
    },
  ])('retains the exact model and $reason in both languages', async ({ status, code, runError, reason, de, en }) => {
    const queries: CompiledQuery[] = []
    const driver = new DummyDriver()
    driver.acquireConnection = async () => ({
      executeQuery: async (query: CompiledQuery) => {
        queries.push(query)
        return {
          rows: [{
            resolved_provider: 'deepseek',
            resolved_model: 'test-chat-model',
            actor_user_id: '00000000-0000-4000-8000-000000000002',
            credential_id: '00000000-0000-4000-8000-000000000003',
            workload: 'chat.main',
            terminal_status: 'failed',
            http_status: status,
            error_code: code,
            run_error_json: runError,
          }],
        }
      },
      streamQuery: async function* () { yield { rows: [] } },
    }) as never
    const db = new Kysely<any>({
      dialect: {
        createAdapter: () => new PostgresAdapter(),
        createDriver: () => driver,
        createIntrospector: (instance) => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      },
    })

    const retained = await loadChatRunProviderFailure(
      db as never,
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000004'
    )

    expect(retained?.failure).toEqual({ provider: 'DeepSeek', model: 'test-chat-model', reason })
    const failure = retained!.failure
    for (const [locale, cause, resend] of [['de', de, 'noch einmal'], ['en', en, 'send the question again']]) {
      const saved = chatProviderFailureContent(failure, locale)
      expect(saved.startsWith('test-chat-model ')).toBe(true)
      expect(saved).toContain(cause)
      expect(saved.includes(resend)).toBe(reason === 'timeout')
      expect(saved).not.toContain('tools.')
    }
    expect(providerFailedSemanticFields(failure)).toMatchObject({
      message_key: 'chat.notice.providerFailed',
      message_params: { provider: 'test-chat-model', reason, retainedProviderCause: true },
    })
    expect(retained?.observation).toMatchObject({
      tenantId: '00000000-0000-4000-8000-000000000001',
      actorUserId: '00000000-0000-4000-8000-000000000002',
      provider: 'deepseek',
    })
    expect(queries[0]!.sql).toContain('inner join "agent_session_run" as "run"')
    expect(queries[0]!.sql).toContain('"run"."tenant_id" = "attempt"."tenant_id"')
    expect(queries[0]!.sql).toContain('"run"."id" = $1')
    expect(queries[0]!.parameters).toContain('00000000-0000-4000-8000-000000000001')
    expect(queries[0]!.parameters).toContain('00000000-0000-4000-8000-000000000004')
    await db.destroy()
  })
})

interface FakeTurnRow {
  tenant_id: string
  turn_id: string
  thread_id: string
  agent_session_id: string | null
  active_run_id: string | null
  turn_updated_at: Date
  broker_run_id: string | null
  broker_status: string | null
  broker_semantic_progress_at: Date | null
  broker_started_at: Date | null
  broker_created_at: Date | null
  broker_completed_at: Date | null
}

function fakeDb(rows: FakeTurnRow[]) {
  const proxy: any = new Proxy(
    {},
    {
      get(_target, property: string) {
        if (property === 'execute') return async () => rows
        if (property === 'executeTakeFirst') return async () => undefined
        if (property === 'then') return undefined
        return () => proxy
      },
    }
  )
  return { selectFrom: () => proxy } as any
}

function stalledRow(overrides: Partial<FakeTurnRow> = {}): FakeTurnRow {
  return {
    tenant_id: 'tenant-1',
    turn_id: 'turn-1',
    thread_id: 'thread-1',
    agent_session_id: 'session-1',
    active_run_id: 'agent-run-1',
    turn_updated_at: new Date(NOW - 49 * MINUTE),
    broker_run_id: 'broker-1',
    broker_status: 'executing',
    broker_semantic_progress_at: new Date(NOW - 49 * MINUTE),
    broker_started_at: new Date(NOW - 49 * MINUTE),
    broker_created_at: new Date(NOW - 49 * MINUTE),
    broker_completed_at: null,
    ...overrides,
  }
}

describe('releaseStaleBackgroundDependencies', () => {
  const limits = {
    ...getAiEmployeeChatRuntimeLimits({}),
    backgroundDependencyStaleMs: STALE_AFTER_MS,
  }

  it.each([
    { brokerStatus: 'executing', otherCancellation: false },
    { brokerStatus: 'cancel_requested', otherCancellation: false },
    { brokerStatus: 'executing', otherCancellation: true },
  ])(
    'keeps Research liveness with its planner across lease gaps: %j',
    async ({ brokerStatus, otherCancellation }) => {
      const queries: CompiledQuery[] = []
      const driver = new DummyDriver()
      driver.acquireConnection = async () => ({
        executeQuery: async (query: CompiledQuery) => {
          queries.push(query)
          return { rows: query.sql.includes('"workplanner_run"')
            ? [{ parent_broker_run_id: 'broker-1' }]
            : [stalledRow({ broker_status: brokerStatus }),
              ...(otherCancellation ? [stalledRow({ broker_run_id: 'broker-2',
                broker_status: 'cancel_requested' })] : [])] }
        },
        streamQuery: async function* () { yield { rows: [] } },
      }) as never
      const db = new Kysely<any>({ dialect: {
        createAdapter: () => new PostgresAdapter(), createDriver: () => driver,
        createIntrospector: instance => new PostgresIntrospector(instance),
        createQueryCompiler: () => new PostgresQueryCompiler(),
      } })
      const cancel = vi.fn(async () => undefined)
      const service = new AiEmployeeChatRunRecoveryService(db, cancel)
      const finalize = vi.spyOn(service, 'finalizeChatRun').mockResolvedValue(true)
      try {
        const outcome = await service.releaseStaleBackgroundDependencies({ limits, now: new Date(NOW) })
        const plannerQuery = queries.find(query => query.sql.includes('"workplanner_run"'))
        if (brokerStatus === 'cancel_requested') {
          expect(cancel).toHaveBeenCalledWith({ tenantId: 'tenant-1', brokerRunId: 'broker-1' })
          expect(finalize).toHaveBeenCalledOnce()
          expect(outcome.cancel_requested).toBe(0)
          expect(plannerQuery).toBeUndefined()
        } else {
          if (otherCancellation) {
            expect(cancel).toHaveBeenCalledOnce()
            expect(cancel).toHaveBeenCalledWith({ tenantId: 'tenant-1', brokerRunId: 'broker-2' })
          } else expect(cancel).not.toHaveBeenCalled()
          expect(finalize).not.toHaveBeenCalled()
          expect(outcome.released).toBe(0)
          // A durable nonterminal DAG still belongs to WorkPlanner after a hard stop:
          // heartbeat recovery must not require an unexpired node lease or invocation.
          expect(plannerQuery?.sql).not.toContain('"workplanner_node"')
          expect(plannerQuery?.sql).toContain('"planner"."tenant_id" = $1')
          expect(plannerQuery?.sql).toContain('"planner"."parent_broker_run_id" in ($2)')
          expect(plannerQuery?.sql).toContain('"planner"."cancel_requested_at" is null')
          expect(plannerQuery?.parameters).toEqual([
            'tenant-1', 'broker-1', 'workspace.evidence-research',
            'queued', 'planning', 'running', 'waiting_for_background', 'waiting_for_user',
          ])
        }
      } finally { await db.destroy() }
    }
  )

  it('releases a stalled turn exactly once and asks the dependency to cancel', async () => {
    const cancelled: string[] = []
    const service = new AiEmployeeChatRunRecoveryService(fakeDb([stalledRow()]), async (input) => {
      cancelled.push(input.brokerRunId)
    })
    const finalize = vi.spyOn(service, 'finalizeChatRun').mockResolvedValue(true)

    const outcome = await service.releaseStaleBackgroundDependencies({
      limits,
      now: new Date(NOW),
    })

    expect(outcome.scanned).toBe(1)
    expect(outcome.released).toBe(1)
    expect(outcome.cancel_requested).toBe(1)
    expect(outcome.errors).toBe(0)
    expect(cancelled).toEqual(['broker-1'])
    expect(finalize).toHaveBeenCalledTimes(1)
    expect(finalize).toHaveBeenCalledWith({
      tenantId: 'tenant-1',
      threadId: 'thread-1',
      // The #717 wording, reused rather than reinvented: "no reliable work
      // progress was detected for too long. The chat has been released."
      reason: 'stale_progress_timeout',
      turnId: 'turn-1',
      sessionId: 'session-1',
      runId: 'agent-run-1',
    })
  })

  it('collapses several dependency rows of one turn into a single release', async () => {
    const cancelled: string[] = []
    const service = new AiEmployeeChatRunRecoveryService(
      fakeDb([
        stalledRow({ broker_run_id: 'broker-1' }),
        stalledRow({ broker_run_id: 'broker-2' }),
      ]),
      async (input) => {
        cancelled.push(input.brokerRunId)
      }
    )
    const finalize = vi.spyOn(service, 'finalizeChatRun').mockResolvedValue(true)

    const outcome = await service.releaseStaleBackgroundDependencies({
      limits,
      now: new Date(NOW),
    })

    expect(outcome.scanned).toBe(1)
    expect(finalize).toHaveBeenCalledTimes(1)
    expect(cancelled).toEqual(['broker-1', 'broker-2'])
  })

  it('writes nothing for a turn whose dependency is still making progress', async () => {
    const cancelled: string[] = []
    const service = new AiEmployeeChatRunRecoveryService(
      fakeDb([
        stalledRow({
          broker_semantic_progress_at: new Date(NOW - 30_000),
        }),
      ]),
      async (input) => {
        cancelled.push(input.brokerRunId)
      }
    )
    const finalize = vi.spyOn(service, 'finalizeChatRun').mockResolvedValue(true)

    const outcome = await service.releaseStaleBackgroundDependencies({
      limits,
      now: new Date(NOW),
    })

    expect(outcome.released).toBe(0)
    expect(finalize).not.toHaveBeenCalled()
    expect(cancelled).toEqual([])
  })

  it('counts a turn another path already finalized as not released', async () => {
    // finalizeChatRun goes through ChatTurnLifecycleService.finalizeFailure,
    // which takes FOR UPDATE on the turn and returns `already_finalized` when a
    // final_message_id appeared in the meantime. A second sweep writes nothing.
    const cancelled: string[] = []
    const service = new AiEmployeeChatRunRecoveryService(fakeDb([stalledRow()]), async (input) => {
      cancelled.push(input.brokerRunId)
    })
    const finalize = vi.spyOn(service, 'finalizeChatRun').mockResolvedValue(false)

    const outcome = await service.releaseStaleBackgroundDependencies({
      limits,
      now: new Date(NOW),
    })

    expect(finalize).toHaveBeenCalledTimes(1)
    expect(outcome.released).toBe(0)
    expect(outcome.errors).toBe(0)
  })

  it('releases the real 2026-07-25 parked shape without cancelling anything', async () => {
    // Both turns still parked on this database: dependency `failed`, its
    // completed_at backdated to a bulk terminalization on 2026-08-29, the turn
    // itself untouched since 2026-07-25. Nothing is left to cancel -- the
    // dependency is already terminal -- so the turn is simply released.
    const cancelled: string[] = []
    const service = new AiEmployeeChatRunRecoveryService(
      fakeDb([
        stalledRow({
          turn_updated_at: new Date(Date.parse('2026-07-25T00:04:08.188Z')),
          broker_status: 'failed',
          broker_semantic_progress_at: new Date(Date.parse('2026-07-25T00:04:08.022Z')),
          broker_completed_at: new Date(Date.parse('2026-08-29T00:38:17.547Z')),
        }),
      ]),
      async (input) => {
        cancelled.push(input.brokerRunId)
      }
    )
    const finalize = vi.spyOn(service, 'finalizeChatRun').mockResolvedValue(true)

    const outcome = await service.releaseStaleBackgroundDependencies({
      limits,
      now: new Date(NOW),
    })

    expect(outcome.released).toBe(1)
    expect(outcome.cancel_requested).toBe(0)
    expect(cancelled).toEqual([])
    expect(finalize).toHaveBeenCalledTimes(1)
  })

  it('still cancels a run already in cancel_requested but does not count it twice', async () => {
    // `cancel_requested` is non-terminal, so the turn is still stranded and must
    // be released. `ToolBrokerRunService.requestCancellation` returns early
    // without error on such a run, so counting the resolved call would report a
    // cancellation this sweep never issued. The call is still made: the planner
    // DAG underneath a cancel_requested broker run can still be alive.
    const cancelled: string[] = []
    const service = new AiEmployeeChatRunRecoveryService(
      fakeDb([stalledRow({ broker_status: 'cancel_requested' })]),
      async (input) => {
        cancelled.push(input.brokerRunId)
      }
    )
    const finalize = vi.spyOn(service, 'finalizeChatRun').mockResolvedValue(true)

    const outcome = await service.releaseStaleBackgroundDependencies({
      limits,
      now: new Date(NOW),
    })

    expect(cancelled).toEqual(['broker-1'])
    expect(outcome.cancel_requested).toBe(0)
    expect(outcome.released).toBe(1)
    expect(finalize).toHaveBeenCalledTimes(1)
  })

  it('does not narrow the scan to one tenant unless asked', async () => {
    // A parked turn is stranded in whichever tenant it lives in. Narrowing to
    // the tenant whose job triggered the sweep would protect only busy tenants:
    // the two really parked turns belong to a tenant idle since 2026-08-21.
    const conditions: unknown[][] = []
    const rows = [stalledRow()]
    const proxy: any = new Proxy(
      {},
      {
        get(_target, property: string) {
          if (property === 'execute') return async () => rows
          if (property === 'then') return undefined
          return (...args: unknown[]) => {
            if (property === 'where') conditions.push(args)
            return proxy
          }
        },
      }
    )
    const service = new AiEmployeeChatRunRecoveryService(
      { selectFrom: () => proxy } as any,
      async () => undefined
    )
    vi.spyOn(service, 'finalizeChatRun').mockResolvedValue(true)

    await service.releaseStaleBackgroundDependencies({ limits, now: new Date(NOW) })
    expect(conditions.some((entry) => entry[0] === 'turn.tenant_id')).toBe(false)

    conditions.length = 0
    await service.releaseStaleBackgroundDependencies({
      limits,
      now: new Date(NOW),
      tenantId: 'tenant-1',
    })
    expect(conditions).toContainEqual(['turn.tenant_id', '=', 'tenant-1'])
  })
})

describe('backgroundDependencyStaleMs', () => {
  it('defaults to five minutes and is env-overridable', () => {
    expect(getAiEmployeeChatRuntimeLimits({}).backgroundDependencyStaleMs).toBe(5 * MINUTE)
    expect(
      getAiEmployeeChatRuntimeLimits({
        SARA_CHAT_BACKGROUND_DEPENDENCY_STALE_MINUTES: '12',
      }).backgroundDependencyStaleMs
    ).toBe(12 * MINUTE)
    expect(
      getAiEmployeeChatRuntimeLimits({
        SARA_CHAT_BACKGROUND_DEPENDENCY_STALE_MINUTES: 'nonsense',
      }).backgroundDependencyStaleMs
    ).toBe(5 * MINUTE)
  })
})

function chatReplayWatchdogFixture(input: {
  queueState: string
  stalledCounter: number
  lockPresent: boolean
  activeJob?: boolean
  eligible?: boolean
  steps?: Array<{ status: string }>
  mismatchedJobBinding?: boolean
  sessionPointerMismatch?: boolean
  assistantReply?: boolean
  providerDeadlineMs?: number
  providerOutcome?: boolean
  completedWriteRefusal?: boolean
  refusalLeaseMismatch?: boolean
}) {
  const nowMs = Date.now()
  const tenantId = 'tenant-replay'
  const threadId = 'thread-replay'
  const turnId = 'turn-replay'
  const sessionId = 'session-replay'
  const runId = 'run-replay'
  const queueJobId = `ai_employee_chat_turn_${turnId}`
  const refusal = input.completedWriteRefusal ? { completed_write_refusal: {
    schema: 'sara.chat.completed-write-refusal.v1', runId, turnId, sessionId,
    replacementRunId: 'replacement', leaseOwner: 'expired-owner', leaseGeneration: 7,
    refusedAt: new Date(nowMs - 1_000).toISOString(),
  } } : null
  const session = {
    id: sessionId,
    active_run_id: input.sessionPointerMismatch ? 'other-run' : runId,
    decision_state: null,
  }
  const turn = {
    turn_id: turnId,
    queue_job_id: queueJobId,
  }
  const run = {
    error_json: refusal, lease_owner: input.refusalLeaseMismatch ? 'new-owner' : 'expired-owner', lease_generation: 7,
    id: runId,
    stop_reason: null,
    decision_state_after: null,
    finished_at: null,
  }
  const steps = input.steps ?? []
  const eligible =
    input.eligible !== false &&
    steps.length === 0 &&
    !input.sessionPointerMismatch &&
    !input.assistantReply
  const job: any = {
    id: queueJobId,
    data: {
      tenant_id: tenantId,
      session_type: 'chat',
      chat_thread_id: threadId,
      chat_turn_id: turnId,
      agent_session_id: sessionId,
    },
    opts: { attempts: 1 },
    stalledCounter: input.stalledCounter,
    processedOn: nowMs - 3 * MINUTE,
    timestamp: nowMs - 10 * MINUTE,
    getState: vi.fn(async () => input.queueState),
    remove: vi.fn(async () => undefined),
  }
  const orphanRows = input.activeJob
    ? []
    : [
        {
          error_json: refusal, lease_owner: input.refusalLeaseMismatch ? 'new-owner' : 'expired-owner', lease_generation: 7,
          tenant_id: tenantId,
          source_entity_id: threadId,
          session_id: sessionId,
          active_run_id: runId,
          turn_id: turnId,
          started_at: new Date(nowMs - 3 * MINUTE),
          finished_at: null,
          stop_reason: null,
          decision_state_after: null,
        },
      ]
  const tableRows = (table: string) => {
    if (table === 'agent_session') return [session]
    if (table === 'agent_session as s') return orphanRows
    if (table === 'agent_session_step')
      return steps.filter((step) => step.status === 'running' || step.status === 'unknown')
    if (table === 'agent_session_ask') return []
    if (table === 'chat_turn as turn') return eligible ? [turn] : []
    if (table === 'agent_session_run') return [run]
    if (table === 'agent_session_pending_event') return []
    if (table === 'ai_provider_attempt as attempt') return input.providerDeadlineMs &&
      input.providerDeadlineMs > Date.now() && !input.providerOutcome ? [{ id: 'provider-attempt' }] : []
    return []
  }
  const db: any = {
    selectFrom(table: string) {
      const builder: any = new Proxy(
        {},
        {
          get(_target, property: string) {
            if (property === 'execute') return async () => tableRows(table)
            if (property === 'executeTakeFirst') return async () => tableRows(table)[0]
            if (property === 'then') return undefined
            if (property === 'innerJoin') {
              return (_joinedTable: string, on: (join: any) => unknown) => {
                if (typeof on === 'function') {
                  const join = { onRef: () => join, on: () => join }
                  on(join)
                }
                return builder
              }
            }
            return () => builder
          },
        }
      )
      return builder
    },
  }
  const queue: any = {
    getJobs: vi.fn(async (states: string[]) =>
      states.includes('active') ? (input.activeJob ? [job] : []) : input.activeJob ? [] : [job]
    ),
    // Enumerate the canonical job first, then simulate its freshly re-read binding changing.
    // Otherwise the query double's ignored WHERE clauses fabricate a matching session for
    // 'other-thread', and the test never exercises the production queue-binding comparison.
    getJob: vi.fn(async (id: string) => {
      if (id !== queueJobId) return undefined
      return input.mismatchedJobBinding
        ? { ...job, data: { ...job.data, chat_thread_id: 'other-thread' } }
        : job
    }),
    client: Promise.resolve({ exists: vi.fn(async () => (input.lockPresent ? 1 : 0)) }),
    toKey: vi.fn((key: string) => `queue:${key}`),
  }
  const limits = {
    ...getAiEmployeeChatRuntimeLimits({}),
    jobHardMs: 15 * MINUTE,
    noProgressAbortMs: 2 * MINUTE,
    queueWaitMaxMs: 2 * MINUTE,
  }

  return { db, queue, job, limits }
}

describe('recoverStuckChatRuns BullMQ same-turn replay fence', () => {
  // This fixture owns the active/replay decision only; its intentionally permissive turn
  // query is not an orphan-queued page and must not fabricate queued sessions forever.
  beforeEach(() => { vi.spyOn(AiEmployeeChatRunRecoveryService.prototype, 'recoverOrphanedQueuedTurns')
    .mockResolvedValue({ scanned: 0, dispatched: 0, errors: 0 }) })
  afterEach(() => { vi.restoreAllMocks() })

  it.each([true, false])('retries a durable completed-write notice before a dead provider deadline (active=%s)', async activeJob => {
    const fixture = chatReplayWatchdogFixture({ queueState: 'active', stalledCounter: 1,
      lockPresent: true, activeJob, eligible: false, completedWriteRefusal: true,
      providerDeadlineMs: Date.now() + 10 * MINUTE })
    if (!activeJob) fixture.queue.getJobs.mockResolvedValue([])
    vi.mocked(getAiEmployeeRunQueue).mockReturnValue(fixture.queue)
    const service = new AiEmployeeChatRunRecoveryService(fixture.db)
    vi.spyOn(service, 'releaseStaleBackgroundDependencies').mockResolvedValue({ scanned: 0,
      released: 0, cancel_requested: 0, errors: 0 })
    const generic = vi.spyOn(service, 'finalizeChatRun').mockResolvedValue(true)
    const deliver = vi.spyOn(chatTurnLifecycleService, 'finalizeCompletedWriteRefusal').mockResolvedValue(true)
    const result = await service.recoverStuckChatRuns(fixture.limits)
    expect(deliver).toHaveBeenCalledOnce()
    expect(deliver).toHaveBeenCalledWith({ tenantId: 'tenant-replay', threadId: 'thread-replay',
      sessionId: 'session-replay', turnId: 'turn-replay', runId: 'run-replay' })
    expect(generic).not.toHaveBeenCalled()
    expect(result.recovered_active + result.recovered_orphaned_active).toBe(1)
  })

  it('does not use a refusal marker from a different lease owner', async () => {
    const fixture = chatReplayWatchdogFixture({ queueState: 'active', stalledCounter: 1,
      lockPresent: true, activeJob: true, eligible: false, completedWriteRefusal: true,
      refusalLeaseMismatch: true, providerDeadlineMs: Date.now() + 10 * MINUTE })
    vi.mocked(getAiEmployeeRunQueue).mockReturnValue(fixture.queue)
    const service = new AiEmployeeChatRunRecoveryService(fixture.db)
    vi.spyOn(service, 'releaseStaleBackgroundDependencies').mockResolvedValue({ scanned: 0,
      released: 0, cancel_requested: 0, errors: 0 })
    const deliver = vi.spyOn(chatTurnLifecycleService, 'finalizeCompletedWriteRefusal').mockResolvedValue(true)
    const generic = vi.spyOn(service, 'finalizeChatRun').mockResolvedValue(true)
    await service.recoverStuckChatRuns(fixture.limits)
    expect(deliver).not.toHaveBeenCalled()
    expect(generic).not.toHaveBeenCalled()
  })

  it.each(['old', 'chat'])('finds a bounded replay in the exact %s input and checks its own Redis lock', async input => {
    const fixture = chatReplayWatchdogFixture({ queueState: 'waiting', stalledCounter: 1,
      lockPresent: false, activeJob: false })
    fixture.queue.getJobs.mockResolvedValue([])
    const physicalName = input === 'old' ? 'queue.demo.ai_employee.run' : 'queue.demo.ai_employee.chat'
    fixture.queue.toKey.mockImplementation((key: string) => `${physicalName}:${key}`)
    const otherQueue = { getJobs: vi.fn().mockResolvedValue([]), getJob: vi.fn().mockResolvedValue(undefined),
      client: Promise.resolve({ exists: vi.fn() }), toKey: vi.fn() }
    vi.mocked(getAiEmployeeRunQueue).mockReturnValue(otherQueue as any)
    vi.spyOn(queueModule, 'getAiEmployeeRunQueues').mockReturnValue(input === 'old'
      ? [fixture.queue, otherQueue] as any : [otherQueue, fixture.queue] as any)
    const service = new AiEmployeeChatRunRecoveryService(fixture.db)
    vi.spyOn(service, 'releaseStaleBackgroundDependencies').mockResolvedValue({ scanned: 0,
      released: 0, cancel_requested: 0, errors: 0 })
    const finalize = vi.spyOn(service, 'finalizeChatRun').mockResolvedValue(true)
    await service.recoverStuckChatRuns(fixture.limits)
    expect(finalize).not.toHaveBeenCalled()
    const redis = await fixture.queue.client
    expect(redis.exists).toHaveBeenCalledWith(`${physicalName}:${fixture.job.id}:lock`)
    expect(otherQueue.toKey).not.toHaveBeenCalled()
  })

  it.each([true, false])('preserves an unexpired in-flight provider deadline in activeJob=%s recovery', async activeJob => {
    const fixture = chatReplayWatchdogFixture({ queueState: 'active', stalledCounter: 0,
      lockPresent: true, activeJob, providerDeadlineMs: Date.now() + MINUTE })
    if (!activeJob) fixture.queue.getJobs.mockResolvedValue([])
    vi.mocked(getAiEmployeeRunQueue).mockReturnValue(fixture.queue)
    const service = new AiEmployeeChatRunRecoveryService(fixture.db)
    vi.spyOn(service, 'releaseStaleBackgroundDependencies').mockResolvedValue({ scanned: 0,
      released: 0, cancel_requested: 0, errors: 0 })
    const finalize = vi.spyOn(service, 'finalizeChatRun').mockResolvedValue(true)
    const result = await service.recoverStuckChatRuns(fixture.limits)
    expect(finalize).not.toHaveBeenCalled()
    expect(result.recovered_active + result.recovered_orphaned_active).toBe(0)
  })

  it.each([{ providerDeadlineMs: Date.now() - 1 },
    { providerDeadlineMs: Date.now() + MINUTE, providerOutcome: true }])('recovers after deadline expiry or a terminal provider outcome', async provider => {
    const fixture = chatReplayWatchdogFixture({ queueState: 'active', stalledCounter: 0,
      lockPresent: true, activeJob: true, ...provider })
    vi.mocked(getAiEmployeeRunQueue).mockReturnValue(fixture.queue)
    const service = new AiEmployeeChatRunRecoveryService(fixture.db)
    vi.spyOn(service, 'releaseStaleBackgroundDependencies').mockResolvedValue({ scanned: 0,
      released: 0, cancel_requested: 0, errors: 0 })
    const finalize = vi.spyOn(service, 'finalizeChatRun').mockResolvedValue(true)
    await service.recoverStuckChatRuns(fixture.limits)
    expect(finalize).toHaveBeenCalledOnce()
  })
  it('defers the startup sweep before the first stalled scan only for the exact lockless expired run', async () => {
    const fixture = chatReplayWatchdogFixture({
      queueState: 'active',
      stalledCounter: 0,
      lockPresent: false,
      activeJob: true,
    })
    vi.mocked(getAiEmployeeRunQueue).mockReturnValue(fixture.queue)
    const service = new AiEmployeeChatRunRecoveryService(fixture.db)
    vi.spyOn(service, 'releaseStaleBackgroundDependencies').mockResolvedValue({
      scanned: 0,
      released: 0,
      cancel_requested: 0,
      errors: 0,
    })
    const finalize = vi.spyOn(service, 'finalizeChatRun').mockResolvedValue(true)

    const result = await service.recoverStuckChatRuns(fixture.limits)

    expect(result.recovered_active).toBe(0)
    expect(finalize).not.toHaveBeenCalled()
  })

  it('preserves the existing stale timeout when the active job still has a lock', async () => {
    const fixture = chatReplayWatchdogFixture({
      queueState: 'active',
      stalledCounter: 0,
      lockPresent: true,
      activeJob: true,
    })
    vi.mocked(getAiEmployeeRunQueue).mockReturnValue(fixture.queue)
    const service = new AiEmployeeChatRunRecoveryService(fixture.db)
    vi.spyOn(service, 'releaseStaleBackgroundDependencies').mockResolvedValue({
      scanned: 0,
      released: 0,
      cancel_requested: 0,
      errors: 0,
    })
    const finalize = vi.spyOn(service, 'finalizeChatRun').mockResolvedValue(true)

    const result = await service.recoverStuckChatRuns(fixture.limits)

    expect(result.recovered_active).toBe(1)
    expect(finalize).toHaveBeenCalledWith(
      expect.objectContaining({
        reason: 'stale_progress_timeout',
        turnId: 'turn-replay',
        sessionId: 'session-replay',
        runId: 'run-replay',
      })
    )
  })

  it('does not defer a failed queue job, mismatched job, or a run with any persisted step', async () => {
    for (const fixture of [
      chatReplayWatchdogFixture({
        queueState: 'failed',
        stalledCounter: 0,
        lockPresent: false,
        activeJob: true,
      }),
      chatReplayWatchdogFixture({
        queueState: 'active',
        stalledCounter: 0,
        lockPresent: false,
        activeJob: true,
        mismatchedJobBinding: true,
      }),
      chatReplayWatchdogFixture({
        queueState: 'active',
        stalledCounter: 0,
        lockPresent: false,
        activeJob: true,
        steps: [{ status: 'completed' }],
      }),
      chatReplayWatchdogFixture({
        queueState: 'active',
        stalledCounter: 0,
        lockPresent: false,
        activeJob: true,
        sessionPointerMismatch: true,
      }),
      chatReplayWatchdogFixture({
        queueState: 'active',
        stalledCounter: 0,
        lockPresent: false,
        activeJob: true,
        assistantReply: true,
      }),
      chatReplayWatchdogFixture({
        queueState: 'waiting',
        stalledCounter: 1,
        lockPresent: true,
        activeJob: true,
      }),
    ]) {
      vi.mocked(getAiEmployeeRunQueue).mockReturnValue(fixture.queue)
      const service = new AiEmployeeChatRunRecoveryService(fixture.db)
      vi.spyOn(service, 'releaseStaleBackgroundDependencies').mockResolvedValue({
        scanned: 0,
        released: 0,
        cancel_requested: 0,
        errors: 0,
      })
      const finalize = vi.spyOn(service, 'finalizeChatRun').mockResolvedValue(true)

      await service.recoverStuckChatRuns(fixture.limits)

      expect(finalize).toHaveBeenCalledTimes(1)
    }
  })

  it('defers the one bounded stalled replay while the exact job is back in waiting', async () => {
    const fixture = chatReplayWatchdogFixture({
      queueState: 'waiting',
      stalledCounter: 1,
      lockPresent: false,
    })
    vi.mocked(getAiEmployeeRunQueue).mockReturnValue(fixture.queue)
    const service = new AiEmployeeChatRunRecoveryService(fixture.db)
    vi.spyOn(service, 'releaseStaleBackgroundDependencies').mockResolvedValue({
      scanned: 0,
      released: 0,
      cancel_requested: 0,
      errors: 0,
    })
    const finalize = vi.spyOn(service, 'finalizeChatRun').mockResolvedValue(true)

    const result = await service.recoverStuckChatRuns(fixture.limits)

    expect(result.recovered_orphaned_active).toBe(0)
    expect(result.recovered_waiting).toBe(0)
    expect(finalize).not.toHaveBeenCalled()
  })
})
