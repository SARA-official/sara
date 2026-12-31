import { describe, expect, it, vi } from 'vitest'

vi.mock('../../config/env', () => ({
  env: {},
  workerQueueGateValues: [
    'ingest',
    'planner',
    'writer',
    'learner',
    'agentic',
    'workflow',
    'workplanner',
    'evidence_research',
    'ai_employee',
    'communication_rebuild',
    'heartbeat_tick',
    'connector',
    'spam',
    'gate',
    'enrich',
    'feed',
    'asset_extract',
    'activity_aggregate',
    'object_enrich',
    'prepared_advance',
    'memory_firewall',
    'artifact_render',
  ],
  heartbeatLaneGateValues: [
    'connector.fetch',
    'email.spam_scan',
    'email.gate',
    'email.enrich',
    'feed.materialize',
    'asset.extract',
    'activity.aggregate',
    'object.enrich',
    'prepared.advance',
    'memory.firewall',
    'artifact.render',
    'automation.schedule_dispatch',
    'task_tool.mutation_repair',
    'ai_employee.runtime_reentry',
    'ai_budget.reservation_expiry',
    'integration.sync_run_reaper',
  ],
  preparedAdvanceWorkLaneGateValues: [
    'prepared.chunk',
    'prepared.embedding',
    'prepared.signal',
    'prepared.retrieval_index',
    'prepared.atomic_unit',
    'prepared.refresh',
  ],
}))

const demoPm2QueueSeed = [
  'ai_employee',
  'heartbeat_tick',
  'artifact_render',
  'workplanner',
  'evidence_research',
  'connector',
  'asset_extract',
] as const

const demoPm2LaneSeed = [
  'asset.extract',
  'connector.fetch',
  'artifact.render',
  'ai_employee.runtime_reentry',
] as const

const demoPm2Seed = {
  SARA_WORKER_ENABLED_QUEUES: demoPm2QueueSeed.join(','),
  HEARTBEAT_ENABLED_LANES: demoPm2LaneSeed.join(','),
} as NodeJS.ProcessEnv

vi.mock('../../config/database', () => ({
  getDatabase: vi.fn(() => ({})),
}))

import {
  applyWorkerRuntimeEffectiveEnv,
  buildWorkerRuntimeSettingsState,
  CoreRuntimeSettingsUnresolvedError,
  loadCoreRuntimeSettingsBeforeReadiness,
  normalizeWorkerRuntimePatch,
  PlatformRuntimeSettingsService,
} from '../../services/PlatformRuntimeSettingsService'
import { env } from '../../config/env'
import { PlatformControlSettingsService } from '../../settings/PlatformControlSettingsService'

describe('PlatformRuntimeSettingsService helpers', () => {
  it('exposes the shared Core/worker database query log setting with environment-aware defaults and overrides', () => {
    const demo = buildWorkerRuntimeSettingsState({
      envSource: { NODE_ENV: 'development', SARA_RUNTIME_ENVIRONMENT: 'demo' },
    })
    const production = buildWorkerRuntimeSettingsState({
      envSource: { NODE_ENV: 'production', SARA_RUNTIME_ENVIRONMENT: 'production' },
    })
    const development = buildWorkerRuntimeSettingsState({
      envSource: { NODE_ENV: 'development', SARA_RUNTIME_ENVIRONMENT: 'dev' },
    })

    expect(demo.effective_settings.WORKER_DATABASE_QUERY_LOG_ENABLED).toBe(false)
    expect(production.effective_settings.WORKER_DATABASE_QUERY_LOG_ENABLED).toBe(false)
    expect(development.effective_settings.WORKER_DATABASE_QUERY_LOG_ENABLED).toBe(true)
    expect(demo.effective_env.WORKER_DATABASE_QUERY_LOG_ENABLED).toBe('false')
    expect(demo.fields.find(field => field.key === 'WORKER_DATABASE_QUERY_LOG_ENABLED'))
      .toMatchObject({
        label: 'Datenbank-Abfrageprotokoll (Core + Worker, außer Produktion)',
        category: 'worker',
        type: 'boolean',
        restart_target: 'core_and_worker',
        default_value: false,
      })

    expect(buildWorkerRuntimeSettingsState({
      envSource: { SARA_RUNTIME_ENVIRONMENT: 'demo', WORKER_DATABASE_QUERY_LOG_ENABLED: 'true' },
    }).effective_settings.WORKER_DATABASE_QUERY_LOG_ENABLED).toBe(true)
    expect(buildWorkerRuntimeSettingsState({
      envSource: {},
      overrides: normalizeWorkerRuntimePatch({ WORKER_DATABASE_QUERY_LOG_ENABLED: false }),
    }).effective_settings.WORKER_DATABASE_QUERY_LOG_ENABLED).toBe(false)
    expect(buildWorkerRuntimeSettingsState({
      envSource: { SARA_RUNTIME_ENVIRONMENT: 'demo' },
      overrides: normalizeWorkerRuntimePatch({ WORKER_DATABASE_QUERY_LOG_ENABLED: true }),
    }).effective_settings.WORKER_DATABASE_QUERY_LOG_ENABLED).toBe(true)
    expect(buildWorkerRuntimeSettingsState({
      envSource: { SARA_RUNTIME_ENVIRONMENT: 'demo' },
      overrides: normalizeWorkerRuntimePatch({ WORKER_DATABASE_QUERY_LOG_ENABLED: null }),
    }).effective_settings.WORKER_DATABASE_QUERY_LOG_ENABLED).toBe(false)
    expect(() => normalizeWorkerRuntimePatch({ WORKER_DATABASE_QUERY_LOG_ENABLED: 'true' }))
      .toThrow()
  })

  it('exposes and validates the saved process overview cadence through the existing settings path', () => {
    const defaults = buildWorkerRuntimeSettingsState({ envSource: {} })
    expect(defaults.effective_settings.PROCESS_OVERVIEW_REFRESH_INTERVAL_MS).toBe(240_000)
    const state = buildWorkerRuntimeSettingsState({
      envSource: { PROCESS_OVERVIEW_REFRESH_INTERVAL_MS: '180000' },
      overrides: normalizeWorkerRuntimePatch({ PROCESS_OVERVIEW_REFRESH_INTERVAL_MS: 120_000 }),
    })
    expect(state.effective_env.PROCESS_OVERVIEW_REFRESH_INTERVAL_MS).toBe('120000')
    expect(state.fields.find((field) => field.key === 'PROCESS_OVERVIEW_REFRESH_INTERVAL_MS'))
      .toMatchObject({ source: 'override', env_value: 180_000, restart_target: 'worker' })
    expect(() => normalizeWorkerRuntimePatch({ PROCESS_OVERVIEW_REFRESH_INTERVAL_MS: 0 })).toThrow()
    expect(() => normalizeWorkerRuntimePatch({ PROCESS_OVERVIEW_REFRESH_INTERVAL_MS: 300_000 })).toThrow()
  })

  it('exposes the prepared-work age setting with a seven-day default and worker override', () => {
    const baseline = buildWorkerRuntimeSettingsState({ overrides: {}, envSource: {} })
    expect(baseline.effective_settings.PREPARED_WORK_MAX_AGE_DAYS).toBe(7)
    expect(baseline.fields.find(field => field.key === 'PREPARED_WORK_MAX_AGE_DAYS'))
      .toMatchObject({ restart_target: 'worker', min: 1, max: 365 })
    const patch = normalizeWorkerRuntimePatch({ PREPARED_WORK_MAX_AGE_DAYS: 14 })
    expect(buildWorkerRuntimeSettingsState({ overrides: patch, envSource: {} })
      .effective_settings.PREPARED_WORK_MAX_AGE_DAYS).toBe(14)
    for (const value of [0, 1.5, 366])
      expect(() => normalizeWorkerRuntimePatch({ PREPARED_WORK_MAX_AGE_DAYS: value })).toThrow()
  })

  it('keeps revision 13 persisted overrides exact over the Demo PM2 seed', () => {
    const queues = [...demoPm2QueueSeed]
    const lanes = [...demoPm2LaneSeed]
    const state = buildWorkerRuntimeSettingsState({
      revision: 13,
      overrides: {
        SARA_WORKER_ENABLED_QUEUES: queues,
        HEARTBEAT_ENABLED_LANES: lanes,
      },
      envSource: demoPm2Seed,
    })

    expect(state.revision).toBe(13)
    expect(state.effective_settings.SARA_WORKER_ENABLED_QUEUES).toEqual(queues)
    expect(state.effective_settings.HEARTBEAT_ENABLED_LANES).toEqual(lanes)
    expect(state.fields.find((field) => field.key === 'SARA_WORKER_ENABLED_QUEUES')).toMatchObject({
      source: 'override',
      env_value: [...demoPm2QueueSeed],
      override_value: queues,
    })
    expect(state.fields.find((field) => field.key === 'HEARTBEAT_ENABLED_LANES')).toMatchObject({
      source: 'override',
      env_value: [...demoPm2LaneSeed],
      override_value: lanes,
    })
  })

  it('keeps revision 14 persisted overrides exact over the unchanged Demo PM2 seed', () => {
    const queues = [
      ...demoPm2QueueSeed,
      'memory_firewall',
      'prepared_advance',
      'spam',
      'gate',
      'feed',
      'enrich',
    ]
    const lanes = [
      ...demoPm2LaneSeed,
      'memory.firewall',
      'prepared.advance',
      'email.spam_scan',
      'email.gate',
      'feed.materialize',
      'email.enrich',
      'integration.sync_run_reaper',
    ]
    const state = buildWorkerRuntimeSettingsState({
      revision: 14,
      overrides: {
        SARA_WORKER_ENABLED_QUEUES: queues,
        HEARTBEAT_ENABLED_LANES: lanes,
      },
      envSource: demoPm2Seed,
    })

    expect(state.revision).toBe(14)
    expect(state.effective_settings.SARA_WORKER_ENABLED_QUEUES).toEqual(queues)
    expect(state.effective_settings.SARA_WORKER_ENABLED_QUEUES).toHaveLength(13)
    expect(state.effective_settings.HEARTBEAT_ENABLED_LANES).toEqual(lanes)
    expect(state.effective_settings.HEARTBEAT_ENABLED_LANES).toHaveLength(11)
    expect(state.effective_settings.HEARTBEAT_ENABLED_LANES).toContain(
      'ai_employee.runtime_reentry'
    )
    expect(state.fields.find((field) => field.key === 'SARA_WORKER_ENABLED_QUEUES')).toMatchObject({
      source: 'override',
      env_value: [...demoPm2QueueSeed],
      override_value: queues,
    })
    expect(state.fields.find((field) => field.key === 'HEARTBEAT_ENABLED_LANES')).toMatchObject({
      source: 'override',
      env_value: [...demoPm2LaneSeed],
      override_value: lanes,
    })
  })

  it('retries authoritative settings before readiness and returns the first resolution', async () => {
    const resolvedSettings = { revision: 12 } as ReturnType<typeof buildWorkerRuntimeSettingsState>
    const load = vi
      .fn(async () => resolvedSettings)
      .mockRejectedValueOnce(new Error('connection timeout'))
      .mockRejectedValueOnce(new Error('connection timeout'))
      .mockResolvedValueOnce(resolvedSettings)
    const sleep = vi.fn(async () => undefined)
    const onAttemptFailure = vi.fn()

    await expect(
      loadCoreRuntimeSettingsBeforeReadiness({
        load,
        maxAttempts: 3,
        retryDelayMs: 25,
        sleep,
        onAttemptFailure,
      })
    ).resolves.toBe(resolvedSettings)

    expect(load).toHaveBeenCalledTimes(3)
    expect(sleep).toHaveBeenCalledTimes(2)
    expect(sleep).toHaveBeenNthCalledWith(1, 25)
    expect(onAttemptFailure).toHaveBeenCalledTimes(2)
  })

  it('fails loudly as unresolved after the bounded attempt budget', async () => {
    const loadError = new Error('connection timeout')
    const load = vi.fn(async () => {
      throw loadError
    })
    const sleep = vi.fn(async () => undefined)

    const result = loadCoreRuntimeSettingsBeforeReadiness({
      load,
      maxAttempts: 3,
      retryDelayMs: 10,
      sleep,
    })

    await expect(result).rejects.toMatchObject({
      name: 'CoreRuntimeSettingsUnresolvedError',
      code: 'CORE_RUNTIME_SETTINGS_UNRESOLVED',
      status: 'unresolved',
      attempts: 3,
      cause: loadError,
    } satisfies Partial<CoreRuntimeSettingsUnresolvedError>)
    expect(load).toHaveBeenCalledTimes(3)
    expect(sleep).toHaveBeenCalledTimes(2)
  })

  it('keeps authoritative settings when a runtime diagnostic read fails', async () => {
    const runtimeRows = {
      core_worker: new Error('diagnostic connection timeout'),
      core_api: {
        process_name: 'sara-core-dev',
        status: 'online',
        started_at: new Date('2026-08-27T10:00:00.000Z'),
        last_seen_at: new Date('2026-08-27T10:00:30.000Z'),
        heartbeat_enabled: null,
        queues: [],
        config: {},
      },
    }
    const db = {
      selectFrom(table: string) {
        let runtimeRole: keyof typeof runtimeRows | null = null
        const query = {
          select: () => query,
          where: (column: string, _operator: string, value: unknown) => {
            if (column === 'runtime_role') runtimeRole = value as keyof typeof runtimeRows
            return query
          },
          orderBy: () => query,
          limit: () => query,
          executeTakeFirst: async () => {
            if (table === 'platform_runtime_settings') {
              return {
                value: { HEARTBEAT_ENABLED: false, HEARTBEAT_BATCH_ENRICH: 5 },
                revision: 12,
                updated_at: new Date('2026-08-27T09:59:00.000Z'),
              }
            }
            const value = runtimeRows[runtimeRole ?? 'core_worker']
            if (value instanceof Error) throw value
            return value
          },
        }
        return query
      },
    }
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      const state = await new PlatformRuntimeSettingsService(db as never).getWorkerRuntimeSettings()

      expect(state.revision).toBe(12)
      expect(state.settings).toMatchObject({
        HEARTBEAT_ENABLED: false,
        HEARTBEAT_BATCH_ENRICH: 5,
      })
      expect(state.effective_settings.HEARTBEAT_ENABLED).toBe(false)
      expect(state.runtime.worker).toBeNull()
      expect(state.runtime.core?.process_name).toBe('sara-core-dev')
      expect(state.runtime_warnings).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            code: 'runtime_observation_unavailable',
            severity: 'warning',
          }),
        ])
      )
      expect(consoleWarn).toHaveBeenCalledWith(expect.stringContaining('remain resolved'), {
        runtime_roles: ['core_worker'],
      })
    } finally {
      consoleWarn.mockRestore()
    }
  })

  it('prefers DB overrides over environment values and defaults', () => {
    const state = buildWorkerRuntimeSettingsState({
      overrides: {
        SARA_WORKER_ENABLED_QUEUES: ['heartbeat_tick'],
        HEARTBEAT_ASSET_EXTRACT_ENABLED: false,
      },
      envSource: {
        SARA_WORKER_ENABLED_QUEUES: 'heartbeat_tick,connector',
        HEARTBEAT_ENABLED_LANES: 'connector.fetch,email.gate',
        HEARTBEAT_SPAM_WORKER_CONCURRENCY: '3',
        HEARTBEAT_FEED_WORKER_CONCURRENCY: '4',
        HEARTBEAT_TENANT_ALLOWLIST: 'tenant-a, tenant-b',
        HEARTBEAT_ALLOW_ALL_TENANTS: 'false',
        HEARTBEAT_ASSET_EXTRACT_ENABLED: 'true',
        DAM_JOB_RUNNER_ENABLED: 'false',
        AI_EMPLOYEE_CHAT_FOREGROUND_SOFT_MS: '91000',
        AI_EMPLOYEE_CHAT_PROGRESS_HEARTBEAT_MS: '16000',
        AI_EMPLOYEE_CHAT_NO_PROGRESS_WARN_MS: '46000',
        AI_EMPLOYEE_CHAT_NO_PROGRESS_ABORT_MS: '121000',
        AI_EMPLOYEE_CHAT_JOB_HARD_MS: '301000',
        AI_EMPLOYEE_CHAT_QUEUE_WAIT_MAX_MS: '901000',
        EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS: '26000',
        EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_MS: '31000',
      } as NodeJS.ProcessEnv,
    })

    expect(state.effective_settings.SARA_WORKER_ENABLED_QUEUES).toEqual(['heartbeat_tick'])
    expect(state.effective_settings.HEARTBEAT_ENABLED_LANES).toEqual([
      'connector.fetch',
      'email.gate',
    ])
    expect(state.effective_settings.HEARTBEAT_ASSET_EXTRACT_ENABLED).toBe(false)
    expect(state.effective_settings.DAM_JOB_RUNNER_ENABLED).toBe(false)
    expect(state.effective_settings).not.toHaveProperty('AI_EMPLOYEE_CHAT_FOREGROUND_SOFT_MS')
    expect(state.effective_settings.AI_EMPLOYEE_CHAT_PROGRESS_HEARTBEAT_MS).toBe(16_000)
    expect(state.effective_settings.AI_EMPLOYEE_CHAT_NO_PROGRESS_WARN_MS).toBe(46_000)
    expect(state.effective_settings.AI_EMPLOYEE_CHAT_NO_PROGRESS_ABORT_MS).toBe(121_000)
    expect(state.effective_settings.AI_EMPLOYEE_CHAT_JOB_HARD_MS).toBe(301_000)
    expect(state.effective_settings.AI_EMPLOYEE_CHAT_QUEUE_WAIT_MAX_MS).toBe(901_000)
    expect(state.effective_settings.EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS).toBe(26_000)
    expect(state.effective_settings.EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_MS).toBe(31_000)
    expect(state.effective_settings.HEARTBEAT_SPAM_WORKER_CONCURRENCY).toBe(3)
    expect(state.effective_settings.HEARTBEAT_FEED_WORKER_CONCURRENCY).toBe(4)
    expect(state.effective_settings.HEARTBEAT_TENANT_ALLOWLIST).toEqual(['tenant-a', 'tenant-b'])
    expect(state.effective_settings.HEARTBEAT_ALLOW_ALL_TENANTS).toBe(false)
    expect(state.effective_settings.HEARTBEAT_BATCH_CONNECTOR).toBe(20)
    expect(state.effective_env.SARA_WORKER_ENABLED_QUEUES).toBe('heartbeat_tick')
    expect(state.effective_env.HEARTBEAT_ENABLED_LANES).toBe('connector.fetch,email.gate')
    expect(state.effective_env.HEARTBEAT_SPAM_WORKER_CONCURRENCY).toBe('3')
    expect(state.effective_env.HEARTBEAT_FEED_WORKER_CONCURRENCY).toBe('4')
    expect(state.effective_env.HEARTBEAT_TENANT_ALLOWLIST).toBe('tenant-a,tenant-b')
    expect(state.effective_env.HEARTBEAT_ALLOW_ALL_TENANTS).toBe('false')
    expect(state.effective_env.HEARTBEAT_ASSET_EXTRACT_ENABLED).toBe('false')
    expect(state.effective_env).not.toHaveProperty('AI_EMPLOYEE_CHAT_FOREGROUND_SOFT_MS')
    expect(state.effective_env.AI_EMPLOYEE_CHAT_PROGRESS_HEARTBEAT_MS).toBe('16000')
    expect(state.effective_env.AI_EMPLOYEE_CHAT_NO_PROGRESS_WARN_MS).toBe('46000')
    expect(state.effective_env.AI_EMPLOYEE_CHAT_NO_PROGRESS_ABORT_MS).toBe('121000')
    expect(state.effective_env.AI_EMPLOYEE_CHAT_JOB_HARD_MS).toBe('301000')
    expect(state.effective_env.AI_EMPLOYEE_CHAT_QUEUE_WAIT_MAX_MS).toBe('901000')
    expect(state.effective_env.EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS).toBe('26000')
    expect(state.effective_env.EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_MS).toBe('31000')

    expect(state.fields.find((field) => field.key === 'SARA_WORKER_ENABLED_QUEUES')?.source).toBe(
      'override'
    )
    expect(state.fields.find((field) => field.key === 'HEARTBEAT_ENABLED_LANES')?.source).toBe(
      'env'
    )
    expect(state.fields.find((field) => field.key === 'HEARTBEAT_BATCH_CONNECTOR')?.source).toBe(
      'default'
    )
    expect(
      state.fields.find((field) => field.key === 'EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS')
        ?.source
    ).toBe('env')
    expect(state.pressure_warnings.map((warning) => warning.code)).toEqual([
      'non_connector_heartbeat_lanes',
    ])
  })

  it('keeps the connector-only worker profile free of pressure warnings', () => {
    const state = buildWorkerRuntimeSettingsState({
      overrides: {
        SARA_WORKER_ENABLED_QUEUES: ['heartbeat_tick', 'connector'],
        HEARTBEAT_ENABLED_LANES: ['connector.fetch'],
        HEARTBEAT_TENANT_ALLOWLIST: ['tenant-a'],
        HEARTBEAT_ALLOW_ALL_TENANTS: false,
        DAM_JOB_RUNNER_ENABLED: false,
      },
      envSource: {} as NodeJS.ProcessEnv,
    })

    expect(state.pressure_warnings).toEqual([])
  })

  it('uses a PreparedEvidence-specific canary without narrowing connector tenant scope', () => {
    const state = buildWorkerRuntimeSettingsState({
      overrides: {
        SARA_WORKER_ENABLED_QUEUES: ['heartbeat_tick', 'connector', 'object_enrich'],
        HEARTBEAT_ENABLED_LANES: ['connector.fetch', 'object.enrich'],
        HEARTBEAT_OBJECT_ENRICH_ENABLED: true,
        HEARTBEAT_OBJECT_ENRICH_BATCH_SIZE: 1,
        HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST: ['prepared-canary-tenant'],
        HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS: false,
        DAM_JOB_RUNNER_ENABLED: false,
      },
      envSource: {} as NodeJS.ProcessEnv,
    })

    expect(state.effective_settings.HEARTBEAT_TENANT_ALLOWLIST).toEqual([])
    expect(state.effective_settings.HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST).toEqual([
      'prepared-canary-tenant',
    ])
    expect(state.effective_env.HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST).toBe(
      'prepared-canary-tenant'
    )
    expect(state.pressure_warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'object_enrich_pressure', severity: 'warning' }),
      ])
    )
    expect(state.pressure_warnings).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'heavy_lanes_default_denied' }),
        expect.objectContaining({ code: 'prepared_work_default_denied' }),
      ])
    )
  })

  it('keeps the limited-safe chat worker profile free of pressure warnings', () => {
    const state = buildWorkerRuntimeSettingsState({
      overrides: {
        SARA_WORKER_ENABLED_QUEUES: ['heartbeat_tick', 'connector', 'ai_employee'],
        HEARTBEAT_ENABLED: true,
        HEARTBEAT_ENABLED_LANES: ['connector.fetch'],
        HEARTBEAT_ASSET_EXTRACT_ENABLED: false,
        HEARTBEAT_ACTIVITY_AGGREGATE_ENABLED: false,
        HEARTBEAT_OBJECT_ENRICH_ENABLED: false,
        DAM_JOB_RUNNER_ENABLED: false,
      },
      envSource: {
        SARA_WORKER_ENABLED_QUEUES: 'heartbeat_tick,connector',
        HEARTBEAT_ENABLED_LANES: 'connector.fetch,email.spam_scan,asset.extract,object.enrich',
        HEARTBEAT_ASSET_EXTRACT_ENABLED: 'true',
        HEARTBEAT_ACTIVITY_AGGREGATE_ENABLED: 'true',
        HEARTBEAT_OBJECT_ENRICH_ENABLED: 'true',
        DAM_JOB_RUNNER_ENABLED: 'true',
      } as NodeJS.ProcessEnv,
    })

    expect(state.effective_settings.SARA_WORKER_ENABLED_QUEUES).toEqual([
      'heartbeat_tick',
      'connector',
      'ai_employee',
    ])
    expect(state.effective_settings.HEARTBEAT_ENABLED_LANES).toEqual(['connector.fetch'])
    expect(state.effective_settings.HEARTBEAT_ASSET_EXTRACT_ENABLED).toBe(false)
    expect(state.effective_settings.HEARTBEAT_ACTIVITY_AGGREGATE_ENABLED).toBe(false)
    expect(state.effective_settings.HEARTBEAT_OBJECT_ENRICH_ENABLED).toBe(false)
    expect(state.effective_settings.DAM_JOB_RUNNER_ENABLED).toBe(false)
    expect(state.effective_env.SARA_WORKER_ENABLED_QUEUES).toBe(
      'heartbeat_tick,connector,ai_employee'
    )
    expect(state.effective_env.HEARTBEAT_ENABLED_LANES).toBe('connector.fetch')
    expect(state.limited_safe_profile_label).toBe('Limited safe profile')
    expect(state.limited_safe_profile.SARA_WORKER_ENABLED_QUEUES).toEqual([
      'heartbeat_tick',
      'connector',
      'ai_employee',
      'evidence_research',
    ])
    expect(state.pressure_warnings).toEqual([])
  })

  it('returns non-blocking pressure warnings for broad heavy-lane settings', () => {
    const state = buildWorkerRuntimeSettingsState({
      overrides: {
        SARA_WORKER_ENABLED_QUEUES: ['heartbeat_tick', 'connector', 'spam', 'feed'],
        HEARTBEAT_ENABLED_LANES: ['connector.fetch', 'email.spam_scan', 'feed.materialize'],
        HEARTBEAT_ALLOW_ALL_TENANTS: true,
        HEARTBEAT_SPAM_WORKER_CONCURRENCY: 4,
        HEARTBEAT_FEED_WORKER_CONCURRENCY: 2,
        DAM_JOB_RUNNER_ENABLED: true,
      },
      envSource: {} as NodeJS.ProcessEnv,
    })

    expect(state.pressure_warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'non_connector_worker_queues', severity: 'warning' }),
        expect.objectContaining({ code: 'non_connector_heartbeat_lanes', severity: 'warning' }),
        expect.objectContaining({ code: 'heavy_lanes_all_tenants', severity: 'critical' }),
        expect.objectContaining({ code: 'spam_concurrency_above_canary', severity: 'warning' }),
        expect.objectContaining({ code: 'feed_concurrency_above_canary', severity: 'warning' }),
        expect.objectContaining({ code: 'dam_runner_enabled', severity: 'warning' }),
      ])
    )
  })

  it('warns when agent-facing Memory Firewall is enabled without its complete worker path', () => {
    const incomplete = buildWorkerRuntimeSettingsState({
      overrides: {
        MEMORY_FIREWALL_ENABLED: true,
        HEARTBEAT_MEMORY_FIREWALL_ENABLED: true,
        HEARTBEAT_ENABLED_LANES: ['connector.fetch'],
        SARA_WORKER_ENABLED_QUEUES: ['heartbeat_tick', 'connector'],
      },
      envSource: {} as NodeJS.ProcessEnv,
    })
    const complete = buildWorkerRuntimeSettingsState({
      overrides: {
        MEMORY_FIREWALL_ENABLED: true,
        HEARTBEAT_MEMORY_FIREWALL_ENABLED: true,
        HEARTBEAT_ENABLED_LANES: ['connector.fetch', 'memory.firewall'],
        SARA_WORKER_ENABLED_QUEUES: ['heartbeat_tick', 'connector', 'memory_firewall'],
      },
      envSource: {} as NodeJS.ProcessEnv,
    })

    expect(incomplete.pressure_warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'memory_firewall_worker_incomplete',
          severity: 'critical',
        }),
      ])
    )
    expect(complete.pressure_warnings).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'memory_firewall_worker_incomplete' }),
      ])
    )
  })

  it('marks runtime instances that started before the latest override update as stale', () => {
    const state = buildWorkerRuntimeSettingsState({
      overrides: { DAM_JOB_RUNNER_ENABLED: false },
      updatedAt: '2026-07-04T10:00:00.000Z',
      workerRuntime: {
        process_name: 'sara-core-worker-dev',
        status: 'online',
        started_at: '2026-07-04T10:01:00.000Z',
        last_seen_at: '2026-07-04T10:02:00.000Z',
      },
      coreRuntime: {
        process_name: 'sara-core-dev',
        status: 'online',
        started_at: '2026-07-04T09:59:00.000Z',
        last_seen_at: '2026-07-04T10:02:00.000Z',
      },
    })

    expect(state.runtime.worker?.restart_required).toBe(false)
    expect(state.runtime.core?.restart_required).toBe(true)
  })

  it('surfaces runtime drift warnings from existing worker heartbeat config', () => {
    const state = buildWorkerRuntimeSettingsState({
      overrides: {
        SARA_WORKER_ENABLED_QUEUES: ['heartbeat_tick', 'connector', 'ai_employee'],
        HEARTBEAT_ENABLED_LANES: ['connector.fetch'],
        HEARTBEAT_ASSET_EXTRACT_ENABLED: false,
      },
      updatedAt: '2026-07-04T10:00:00.000Z',
      workerRuntime: {
        process_name: 'sara-core-worker-dev',
        status: 'running',
        started_at: '2026-07-04T09:59:00.000Z',
        last_seen_at: '2026-07-04T10:02:00.000Z',
        heartbeat_enabled: true,
        queues: ['queue.heartbeat.tick.v2', 'queue.heartbeat.connector'],
        config: {
          build_commit: 'a'.repeat(40),
          runtime_environment: 'dev',
          worker_process_role: 'dev',
          worker_release_channel: 'dev',
          worker_compatibility_mode: 'legacy_global_app_jobs',
          worker_enabled_queues: ['heartbeat_tick', 'connector'],
          heartbeat_enabled_lanes: ['connector.fetch', 'asset.extract'],
          heartbeat_asset_extract_enabled: true,
          worker_runtime_settings_updated_at: '2026-07-04T09:00:00.000Z',
        },
      },
    })

    expect(state.runtime.worker?.restart_required).toBe(true)
    expect(state.runtime.worker).not.toHaveProperty('config')
    expect(state.runtime.worker).toMatchObject({
      runtime_environment: 'dev',
      release_sha: 'a'.repeat(40),
      worker_process_role: 'dev',
      worker_release_channel: 'dev',
      worker_compatibility_mode: 'legacy_global_app_jobs',
      queues: ['queue.heartbeat.tick.v2', 'queue.heartbeat.connector'],
    })
    expect(state.runtime_warnings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'runtime_overrides_pending_restart' }),
        expect.objectContaining({
          code: 'worker_effective_state_drift',
          settings: expect.arrayContaining([
            'SARA_WORKER_ENABLED_QUEUES',
            'HEARTBEAT_ENABLED_LANES',
            'HEARTBEAT_ASSET_EXTRACT_ENABLED',
          ]),
        }),
        expect.objectContaining({ code: 'worker_override_version_drift' }),
      ])
    )
  })

  it('hides the retired foreground setting while preserving stored values across stale-client updates', async () => {
    const historical = { AI_EMPLOYEE_CHAT_FOREGROUND_SOFT_MS: 91_000, DAM_JOB_RUNNER_ENABLED: false }
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    const get = vi.spyOn(PlatformControlSettingsService.prototype, 'get')
      .mockResolvedValue({ value: historical } as never)
    const update = vi.spyOn(PlatformControlSettingsService.prototype, 'update').mockResolvedValue(undefined as never)
    const service = new PlatformRuntimeSettingsService({} as never)
    const response = buildWorkerRuntimeSettingsState({ overrides: historical, envSource: {} })
    const getState = vi.spyOn(service, 'getWorkerRuntimeSettings').mockResolvedValue(response)
    try {
      expect(response.settings).toEqual({ DAM_JOB_RUNNER_ENABLED: false })
      expect(response.fields.some(field => String(field.key) === 'AI_EMPLOYEE_CHAT_FOREGROUND_SOFT_MS')).toBe(false)
      expect(response.effective_settings).not.toHaveProperty('AI_EMPLOYEE_CHAT_FOREGROUND_SOFT_MS')
      expect(response.effective_env).not.toHaveProperty('AI_EMPLOYEE_CHAT_FOREGROUND_SOFT_MS')
      expect(consoleError).not.toHaveBeenCalled()
      for (const patch of [
        { DAM_JOB_RUNNER_ENABLED: true },
        { AI_EMPLOYEE_CHAT_FOREGROUND_SOFT_MS: 92_000, DAM_JOB_RUNNER_ENABLED: true },
        { AI_EMPLOYEE_CHAT_FOREGROUND_SOFT_MS: null, DAM_JOB_RUNNER_ENABLED: true },
      ]) {
        await service.updateWorkerRuntimeSettings({
          patch: normalizeWorkerRuntimePatch(patch),
          expectedRevision: 1, reason: 'Change active setting', actorId: 'admin-a',
        })
        expect(update).toHaveBeenLastCalledWith(expect.objectContaining({
          value: { AI_EMPLOYEE_CHAT_FOREGROUND_SOFT_MS: 91_000, DAM_JOB_RUNNER_ENABLED: true },
        }))
      }
      expect(historical).toEqual({ AI_EMPLOYEE_CHAT_FOREGROUND_SOFT_MS: 91_000, DAM_JOB_RUNNER_ENABLED: false })
    } finally {
      getState.mockRestore()
      update.mockRestore()
      get.mockRestore()
      consoleError.mockRestore()
    }
  })

  it('validates patch keys and supports null resets', () => {
    expect(
      normalizeWorkerRuntimePatch({
        SARA_WORKER_ENABLED_QUEUES: ['heartbeat_tick', 'connector'],
        HEARTBEAT_SPAM_WORKER_CONCURRENCY: 2,
        HEARTBEAT_FEED_WORKER_CONCURRENCY: 1,
        HEARTBEAT_TENANT_ALLOWLIST: [],
        HEARTBEAT_ALLOW_ALL_TENANTS: false,
        DAM_JOB_RUNNER_ENABLED: null,
        EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS: 25_000,
        EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_MS: null,
      })
    ).toEqual({
      SARA_WORKER_ENABLED_QUEUES: ['heartbeat_tick', 'connector'],
      HEARTBEAT_SPAM_WORKER_CONCURRENCY: 2,
      HEARTBEAT_FEED_WORKER_CONCURRENCY: 1,
      HEARTBEAT_TENANT_ALLOWLIST: [],
      HEARTBEAT_ALLOW_ALL_TENANTS: false,
      DAM_JOB_RUNNER_ENABLED: null,
      EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS: 25_000,
      EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_MS: null,
    })

    expect(() => normalizeWorkerRuntimePatch({ SARA_WORKER_ENABLED_QUEUES: [] })).toThrow()
    expect(() => normalizeWorkerRuntimePatch({ HEARTBEAT_SPAM_WORKER_CONCURRENCY: 0 })).toThrow()
    expect(() => normalizeWorkerRuntimePatch({ HEARTBEAT_FEED_WORKER_CONCURRENCY: 17 })).toThrow()
    expect(() => normalizeWorkerRuntimePatch({ HEARTBEAT_TENANT_ALLOWLIST: [''] })).toThrow()
    expect(() =>
      normalizeWorkerRuntimePatch({ EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS: 4_999 })
    ).toThrow()
    expect(() =>
      normalizeWorkerRuntimePatch({ EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_MS: 120_001 })
    ).toThrow()
    expect(() => normalizeWorkerRuntimePatch({ UNKNOWN_SETTING: true })).toThrow()
  })

  it('can apply effective values to process.env before legacy readers start', () => {
    const previousRuntimeEnv = { ...env }
    const previous = {
      SARA_WORKER_ENABLED_QUEUES: process.env.SARA_WORKER_ENABLED_QUEUES,
      WORKER_DATABASE_QUERY_LOG_ENABLED: process.env.WORKER_DATABASE_QUERY_LOG_ENABLED,
      HEARTBEAT_ENABLED_LANES: process.env.HEARTBEAT_ENABLED_LANES,
      HEARTBEAT_SPAM_WORKER_CONCURRENCY: process.env.HEARTBEAT_SPAM_WORKER_CONCURRENCY,
      HEARTBEAT_FEED_WORKER_CONCURRENCY: process.env.HEARTBEAT_FEED_WORKER_CONCURRENCY,
      HEARTBEAT_TENANT_ALLOWLIST: process.env.HEARTBEAT_TENANT_ALLOWLIST,
      HEARTBEAT_ALLOW_ALL_TENANTS: process.env.HEARTBEAT_ALLOW_ALL_TENANTS,
      DAM_JOB_RUNNER_ENABLED: process.env.DAM_JOB_RUNNER_ENABLED,
      EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS:
        process.env.EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS,
      EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_MS: process.env.EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_MS,
    }

    try {
      const state = buildWorkerRuntimeSettingsState({
        overrides: {
          SARA_WORKER_ENABLED_QUEUES: ['heartbeat_tick', 'connector'],
          WORKER_DATABASE_QUERY_LOG_ENABLED: false,
          HEARTBEAT_ENABLED_LANES: ['connector.fetch'],
          HEARTBEAT_SPAM_WORKER_CONCURRENCY: 1,
          HEARTBEAT_FEED_WORKER_CONCURRENCY: 1,
          HEARTBEAT_TENANT_ALLOWLIST: ['tenant-a'],
          HEARTBEAT_ALLOW_ALL_TENANTS: false,
          DAM_JOB_RUNNER_ENABLED: false,
          EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS: 27_000,
          EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_MS: 35_000,
        },
        envSource: {} as NodeJS.ProcessEnv,
      })
      applyWorkerRuntimeEffectiveEnv(state)

      expect(process.env.SARA_WORKER_ENABLED_QUEUES).toBe('heartbeat_tick,connector')
      expect(process.env.WORKER_DATABASE_QUERY_LOG_ENABLED).toBe('false')
      expect(process.env.HEARTBEAT_ENABLED_LANES).toBe('connector.fetch')
      expect(process.env.HEARTBEAT_SPAM_WORKER_CONCURRENCY).toBe('1')
      expect(process.env.HEARTBEAT_FEED_WORKER_CONCURRENCY).toBe('1')
      expect(process.env.HEARTBEAT_TENANT_ALLOWLIST).toBe('tenant-a')
      expect(process.env.HEARTBEAT_ALLOW_ALL_TENANTS).toBe('false')
      expect(process.env.DAM_JOB_RUNNER_ENABLED).toBe('false')
      expect(process.env.EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS).toBe('27000')
      expect(process.env.EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_MS).toBe('35000')
      expect(env.SARA_WORKER_ENABLED_QUEUES).toEqual(['heartbeat_tick', 'connector'])
      expect(env.HEARTBEAT_ENABLED_LANES).toEqual(['connector.fetch'])
      expect(env.DAM_JOB_RUNNER_ENABLED).toBe(false)
      expect(env.EMAIL_MESSAGE_SEARCH_STATEMENT_TIMEOUT_MS).toBe(27_000)
      expect(env.EVIDENCE_RESEARCH_STATEMENT_TIMEOUT_MS).toBe(35_000)
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) {
          delete process.env[key]
        } else {
          process.env[key] = value
        }
      }
      for (const key of Object.keys(env)) {
        delete (env as Record<string, unknown>)[key]
      }
      Object.assign(env, previousRuntimeEnv)
    }
  })
})
