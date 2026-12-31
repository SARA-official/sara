import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Queue, Worker } from 'bullmq'
import Redis from 'ioredis'
import { processDemoPreparedAdvanceQueueJob } from '../heartbeat/executors/preparedAdvanceExecutor'
import type { WorkerRuntimeEffectiveSettings } from '../services/PlatformRuntimeSettingsService'
import {
  enforceExplicitEmptyDemoQueueGate,
  enforceDemoChatQueuePartition,
  getOwnedWorkerQueues,
  getWorkerQueueRegistrationKeys,
  isExplicitlyConfiguredEmptyDemoQueueGate,
  isWorkerQueueEnabled,
  shouldStartWorkerDamRunner,
  type WorkerQueueKey,
} from './queueSelection'
import type { WorkerRuntimeOwnership } from './WorkerRuntimeOwnership'
import { getRuntimeHeartbeatQueueName } from '../queues/runtimeQueueNames'

const preparedExecute = vi.hoisted(() => vi.fn())
const releaseUnstartedClaim = vi.hoisted(() => vi.fn())
const selectFrom = vi.hoisted(() => vi.fn())
const tenantContexts = vi.hoisted(() => vi.fn())

vi.mock('../services/DatabaseTenantContext', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../services/DatabaseTenantContext')>()
  return {
    ...actual,
    runWithDatabaseTenantContext: (
      context: Parameters<typeof actual.runWithDatabaseTenantContext>[0],
      fn: () => unknown
    ) => {
      tenantContexts(context)
      return actual.runWithDatabaseTenantContext(context, fn)
    },
  }
})

vi.mock('../config/database', () => ({ getDatabase: () => ({ selectFrom }) }))
vi.mock('../services/prepared-work/PreparedLaneExecutionService', () => ({
  PreparedLaneExecutionService: class {
    executeClaimed = preparedExecute
  },
}))
vi.mock('../services/prepared-work/PreparedAtomicUnitEmailProductionFactory', () => ({
  createPreparedAtomicUnitEmailProductionPipeline: () => ({}),
}))
vi.mock('../services/atomic-units/ObjectWikiProjectionRuntime', () => ({
  createObjectWikiRegenerationRunner: () => ({ executeClaimed: preparedExecute }),
}))
vi.mock('../services/prepared-work/PreparedWorkLedgerService', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../services/prepared-work/PreparedWorkLedgerService')>()
  return {
    ...actual,
    PreparedWorkLedgerService: class extends actual.PreparedWorkLedgerService {
      releaseUnstartedClaim = releaseUnstartedClaim
    },
  }
})

afterEach(() => {
  vi.unstubAllEnvs()
})

type WorkerQueueSettings = Pick<
  WorkerRuntimeEffectiveSettings,
  'SARA_WORKER_ENABLED_QUEUES' | 'HEARTBEAT_ENABLED' | 'HEARTBEAT_ENABLED_LANES'
>

const demoOwnership: WorkerRuntimeOwnership = {
  processName: 'sara-core-worker-demo',
  processRole: 'demo',
  runtimeEnvironment: 'demo',
  releaseChannel: 'demo',
  compatibilityMode: 'disabled',
  productionWorkerCutoverEnabled: false,
}

const queueNames: Readonly<Record<WorkerQueueKey, string>> = {
  ingest: 'queue.ingest',
  planner: 'queue.planner',
  writer: 'queue.writer',
  learner: 'queue.learner',
  agentic: 'queue.agentic',
  workflow: 'queue.workflow.run',
  workplanner: 'runtime-owned',
  evidence_research: 'queue.evidence_research',
  ai_employee: 'runtime-owned',
  ai_employee_chat: 'queue.demo.ai_employee.chat',
  ai_employee_proactive: 'queue.demo.ai_employee.proactive',
  communication_rebuild: 'queue.demo.communication.rebuild',
  heartbeat_tick: 'queue.demo.heartbeat.tick.v2',
  connector: 'queue.demo.heartbeat.connector',
  spam: 'queue.demo.heartbeat.spam',
  gate: 'queue.demo.heartbeat.gate',
  enrich: 'queue.demo.heartbeat.enrich',
  feed: 'queue.demo.heartbeat.feed',
  asset_extract: 'queue.demo.heartbeat.asset_extract',
  activity_aggregate: 'queue.demo.heartbeat.activity_aggregate',
  object_enrich: 'queue.demo.heartbeat.object_enrich',
  prepared_advance: 'queue.demo.heartbeat.prepared',
  memory_firewall: 'queue.demo.heartbeat.memory_firewall',
  artifact_render: 'queue.demo.heartbeat.artifact_render',
}

it.skipIf(!process.env.SARA_AU4_ISOLATED_REDIS_URL)(
  'retains denied prepared jobs while an owner Wiki job completes in the same BullMQ queue',
  async () => {
    const redisUrl = process.env.SARA_AU4_ISOLATED_REDIS_URL!
    const endpoint = new URL(redisUrl)
    if (
      endpoint.protocol !== 'redis:' ||
      endpoint.hostname !== '127.0.0.1' ||
      !/^\d+$/.test(endpoint.port) ||
      Number(endpoint.port) < 32768 ||
      endpoint.username ||
      endpoint.password ||
      (endpoint.pathname !== '' && endpoint.pathname !== '/')
    ) {
      throw new Error('AU4 queue-state test requires a passwordless loopback ephemeral Redis port')
    }
    vi.stubEnv('SARA_RUNTIME_ENVIRONMENT', 'demo')
    vi.stubEnv('SARA_PROCESS_NAME', 'sara-core-worker-demo')
    vi.stubEnv('SARA_WORKER_PROCESS_ENABLED', 'true')
    vi.stubEnv('SARA_WORKER_RELEASE_CHANNEL', 'demo')
    vi.stubEnv('SARA_WORKTREE_KEY', 'demo')
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_IDS', '00000000-0000-4000-8000-000000000001')
    vi.stubEnv('SARA_ASSET_PROCESSING_TENANT_SCOPE_REQUIRED', 'true')
    vi.stubEnv('HEARTBEAT_PREPARED_WORK_TENANT_ALLOWLIST', '00000000-0000-4000-8000-000000000001')
    vi.stubEnv('HEARTBEAT_PREPARED_WORK_ALLOW_ALL_TENANTS', 'false')
    vi.stubEnv('HEARTBEAT_PREPARED_ADVANCE_WORK_LANES', 'prepared.object_wiki')
    vi.stubEnv('SARA_BACKGROUND_PROCESSING_CUTOFF_UTC', '2026-09-29T00:00:00Z')
    const query = (table: string) => ({
      select() {
        return this
      },
      where() {
        return this
      },
      async executeTakeFirst() {
        return table === 'prepared_job'
          ? { lane: 'prepared.object_wiki', object_ref_id: 'object-1' }
          : { created_at: new Date('2026-10-01T00:00:00Z') }
      },
    })
    selectFrom.mockImplementation(query)
    tenantContexts.mockClear()
    const connection = new Redis(redisUrl, { maxRetriesPerRequest: null })
    const workerConnection = new Redis(redisUrl, { maxRetriesPerRequest: null })
    const queue = new Queue(`queue.au4.test.prepared.${randomUUID()}`, { connection })
    const owner = '00000000-0000-4000-8000-000000000001'
    const base = {
      item_id: '22222222-2222-4222-8222-222222222222',
      worker_id: 'prepared-advance-worker',
      prepared_work_lease_generation: 4,
    }
    preparedExecute.mockResolvedValue({
      completed: true,
      preparedJobId: base.item_id,
      lane: 'prepared.object_wiki',
      nextPreparedJobId: null,
    })
    releaseUnstartedClaim.mockResolvedValue(true)
    let worker: Worker | undefined
    try {
      await queue.add(
        'foreign',
        {
          ...base,
          tenant_id: '11111111-1111-4111-8111-111111111111',
          prepared_lane: 'prepared.object_wiki',
        },
        { jobId: 'foreign', removeOnComplete: false, removeOnFail: false }
      )
      await queue.add(
        'other',
        { ...base, tenant_id: owner, prepared_lane: 'prepared.atomic_unit' },
        { jobId: 'other', removeOnComplete: false, removeOnFail: false }
      )
      await queue.add(
        'old',
        { ...base, tenant_id: owner, prepared_lane: 'prepared.object_wiki' },
        {
          jobId: 'old',
          timestamp: Date.parse('2026-09-28T00:00:00Z'),
          removeOnComplete: false,
          removeOnFail: false,
        }
      )
      await queue.add(
        'wiki',
        { ...base, tenant_id: owner, prepared_lane: 'prepared.object_wiki' },
        { jobId: 'wiki', removeOnComplete: false, removeOnFail: false }
      )
      worker = new Worker(
        queue.name,
        (job) =>
          processDemoPreparedAdvanceQueueJob(job, {
            cutoff: '2026-09-29T00:00:00Z',
            intervalSeconds: 60,
            leaseSeconds: 120,
          }),
        { connection: workerConnection, concurrency: 1 }
      )
      const deadline = Date.now() + 8000
      while (Date.now() < deadline) {
        const states = await Promise.all(
          ['foreign', 'other', 'old', 'wiki'].map((id) => queue.getJobState(id))
        )
        if (states.join(',') === 'delayed,delayed,delayed,completed') break
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      for (const id of ['foreign', 'other', 'old']) {
        expect(await queue.getJobState(id)).toBe('delayed')
        const retained = await queue.getJob(id)
        expect(retained?.id).toBe(id)
        expect(retained?.attemptsMade).toBe(0)
      }
      expect(await queue.getJobState('wiki')).toBe('completed')
      expect(preparedExecute).toHaveBeenCalledOnce()
      expect(releaseUnstartedClaim).toHaveBeenCalledOnce()
      expect(selectFrom).toHaveBeenCalledTimes(2)
      expect(tenantContexts).toHaveBeenCalledTimes(2)
      for (const [context] of tenantContexts.mock.calls) {
        expect(context).toMatchObject({
          tenantId: owner,
          tenantRole: 'worker',
          isPlatformAdmin: false,
        })
      }
      expect(releaseUnstartedClaim).toHaveBeenCalledWith(
        expect.objectContaining({
          tenantId: owner,
          reason: 'DEMO_PREPARED_ADVANCE_SCOPE_DENIED',
        })
      )
      expect(await queue.getFailedCount()).toBe(0)

      releaseUnstartedClaim.mockResolvedValueOnce(false)
      await queue.add(
        'unreleased',
        { ...base, tenant_id: owner, prepared_lane: 'prepared.atomic_unit' },
        { jobId: 'unreleased', removeOnComplete: false, removeOnFail: false }
      )
      const unreleasedDeadline = Date.now() + 3000
      while (
        Date.now() < unreleasedDeadline &&
        (await queue.getJobState('unreleased')) !== 'delayed'
      ) {
        await new Promise((resolve) => setTimeout(resolve, 50))
      }
      expect(await queue.getJobState('unreleased')).toBe('delayed')
      const unreleased = await queue.getJob('unreleased')
      expect(unreleased?.id).toBe('unreleased')
      expect(unreleased?.attemptsMade).toBe(0)
      expect(await queue.getFailedCount()).toBe(0)
    } finally {
      if (worker) await worker.close()
      await queue.close()
      await connection.quit()
      await workerConnection.quit()
    }
  },
  15000
)

function settings(queues: WorkerQueueKey[] = [], heartbeatEnabled = false): WorkerQueueSettings {
  return {
    SARA_WORKER_ENABLED_QUEUES: queues,
    HEARTBEAT_ENABLED: heartbeatEnabled,
    HEARTBEAT_ENABLED_LANES: heartbeatEnabled ? ['connector.fetch'] : [],
  }
}

describe('worker queue registration selection', () => {
  it('requires the effective asset extraction flag before starting the Demo DAM runner', () => {
    const configuredPipeline = {
      runtimeEnvironment: 'demo' as const,
      damRunnerEnabled: true,
      assetExtractQueueEnabled: true,
      assetExtractLaneEnabled: true,
    }
    expect(shouldStartWorkerDamRunner({ ...configuredPipeline, assetExtractEnabled: false })).toBe(
      false
    )
    expect(shouldStartWorkerDamRunner({ ...configuredPipeline, assetExtractEnabled: true })).toBe(
      true
    )
    expect(
      shouldStartWorkerDamRunner({
        ...configuredPipeline,
        runtimeEnvironment: 'dev',
        assetExtractEnabled: true,
      })
    ).toBe(false)
  })

  it('runs media rendering in the isolated self-hosted worker with the extraction pipeline enabled', () => {
    const pipeline = {
      runtimeEnvironment: 'dev' as const, processName: 'sara-core-worker-dev-isolated' as const,
      damRunnerEnabled: true, assetExtractQueueEnabled: true, assetExtractLaneEnabled: true, assetExtractEnabled: true,
    }
    vi.stubEnv('SARA_DEPLOYMENT_MODE', 'foss')
    try {
      expect(shouldStartWorkerDamRunner(pipeline)).toBe(true)
      expect(shouldStartWorkerDamRunner({ ...pipeline, damRunnerEnabled: false })).toBe(false)
      expect(shouldStartWorkerDamRunner({ ...pipeline, assetExtractEnabled: false })).toBe(false)
      expect(shouldStartWorkerDamRunner({ ...pipeline, processName: 'sara-core-worker-dev' })).toBe(false)
      vi.stubEnv('SARA_DEPLOYMENT_MODE', 'saas')
      expect(shouldStartWorkerDamRunner(pipeline)).toBe(false)
    } finally { vi.unstubAllEnvs() }
  })

  it('recognizes only an explicitly empty gate on the exact Demo worker', () => {
    expect(
      isExplicitlyConfiguredEmptyDemoQueueGate(demoOwnership, {
        SARA_WORKER_ENABLED_QUEUES: '',
      })
    ).toBe(true)
    expect(isExplicitlyConfiguredEmptyDemoQueueGate(demoOwnership, {})).toBe(false)

    const devOwnership = {
      ...demoOwnership,
      processName: 'sara-core-worker-dev',
      processRole: 'dev',
    } as const
    const productionOwnership = {
      ...demoOwnership,
      processName: 'sara-core-worker-main',
      processRole: 'main',
      runtimeEnvironment: 'production',
      releaseChannel: 'main',
      productionWorkerCutoverEnabled: true,
    } as const
    expect(
      isExplicitlyConfiguredEmptyDemoQueueGate(devOwnership, {
        SARA_WORKER_ENABLED_QUEUES: '',
      })
    ).toBe(false)
    expect(
      isExplicitlyConfiguredEmptyDemoQueueGate(productionOwnership, {
        SARA_WORKER_ENABLED_QUEUES: '',
      })
    ).toBe(false)
  })

  it('gives the explicit empty Demo gate zero registrations and zero owned subscriptions', () => {
    const runtimeSettings = settings(['ai_employee', 'workplanner'], true)
    const registrationKeys = getWorkerQueueRegistrationKeys(runtimeSettings, true)
    const queueKeys = Object.keys(queueNames) as WorkerQueueKey[]
    const startQueueFactory = vi.fn()
    for (const key of queueKeys) {
      if (isWorkerQueueEnabled(registrationKeys, key)) startQueueFactory(key)
    }

    expect(registrationKeys.size).toBe(0)
    expect(startQueueFactory).not.toHaveBeenCalled()
    expect(
      getOwnedWorkerQueues({
        runtimeSettings,
        ownership: demoOwnership,
        registrationKeys,
        queueNames,
        specializedPoolsEnabled: true,
        specializedPoolQueueNames: ['queue.demo.workplanner.fast'],
        registeredPoolQueueNames: ['queue.demo.workplanner.registered'],
      })
    ).toEqual([])
  })

  it('keeps the Chat deployment partition after shared settings and permits the one-worker rollback', () => {
    const state = { effective_settings: settings(['ai_employee', 'connector'], true),
      effective_env: { SARA_WORKER_ENABLED_QUEUES: 'ai_employee,connector',
        HEARTBEAT_ENABLED: 'true', HEARTBEAT_ENABLED_LANES: 'connector.fetch' } }
    const configured = settings(['ai_employee_chat'], false)
    configured.HEARTBEAT_ENABLED_LANES = []
    const ownership = { ...demoOwnership, processName: 'sara-core-worker-demo-chat' as const }
    const sealed = enforceDemoChatQueuePartition(state, ownership, configured)
    expect(sealed.effective_settings.SARA_WORKER_ENABLED_QUEUES).toEqual(['ai_employee_chat'])
    expect(sealed.effective_settings.HEARTBEAT_ENABLED).toBe(false)
    expect(sealed.effective_settings.HEARTBEAT_ENABLED_LANES).toEqual([])
    expect(() => enforceDemoChatQueuePartition(state, ownership, settings(['ai_employee'], false))).toThrow(/explicit ai_employee_chat-only/)
    const rollback = settings(['ai_employee', 'ai_employee_chat'], true)
    expect(enforceDemoChatQueuePartition(state, demoOwnership, rollback)
      .effective_settings.SARA_WORKER_ENABLED_QUEUES).toEqual(['ai_employee', 'ai_employee_chat'])
  })

  it('registers only the explicitly gated proactive input and preserves its deployment partition', () => {
    const configured = settings(['ai_employee_proactive'], false)
    configured.HEARTBEAT_ENABLED_LANES = []
    const ownership = { ...demoOwnership, processName: 'sara-core-worker-demo-proactive' as const }
    const state = { effective_settings: settings(['ai_employee', 'connector'], true), effective_env: {} }
    const sealed = enforceDemoChatQueuePartition(state, ownership, configured)
    expect(sealed.effective_settings).toMatchObject({ SARA_WORKER_ENABLED_QUEUES: ['ai_employee_proactive'],
      HEARTBEAT_ENABLED: false, HEARTBEAT_ENABLED_LANES: [] })
    const registrationKeys = getWorkerQueueRegistrationKeys(sealed.effective_settings)
    expect(isWorkerQueueEnabled(registrationKeys, 'ai_employee_proactive')).toBe(true)
    expect(isWorkerQueueEnabled(getWorkerQueueRegistrationKeys(settings([], false)), 'ai_employee_proactive')).toBe(false)
    expect(getOwnedWorkerQueues({ runtimeSettings: sealed.effective_settings, ownership, registrationKeys,
      queueNames, specializedPoolsEnabled: false, specializedPoolQueueNames: [], registeredPoolQueueNames: [] }))
      .toEqual(['queue.demo.ai_employee.proactive'])
    expect(() => enforceDemoChatQueuePartition(state, ownership, settings(['ai_employee_chat'], false)))
      .toThrow(/explicit ai_employee_proactive-only/)
  })

  it('forces stored heartbeat overrides off for the explicit empty Demo gate', () => {
    const state = {
      effective_settings: settings(['ai_employee', 'workplanner'], true),
      effective_env: {
        SARA_WORKER_ENABLED_QUEUES: 'ai_employee,workplanner',
        HEARTBEAT_ENABLED: 'true',
        HEARTBEAT_ENABLED_LANES: 'connector.fetch',
      },
    }

    const sealedState = enforceExplicitEmptyDemoQueueGate(state, true)
    expect(sealedState.effective_settings.SARA_WORKER_ENABLED_QUEUES).toEqual([])
    expect(sealedState.effective_settings.HEARTBEAT_ENABLED).toBe(false)
    expect(sealedState.effective_settings.HEARTBEAT_ENABLED_LANES).toEqual([])
    expect(sealedState.effective_env).toEqual({
      SARA_WORKER_ENABLED_QUEUES: '',
      HEARTBEAT_ENABLED: 'false',
      HEARTBEAT_ENABLED_LANES: '',
    })
    expect(getWorkerQueueRegistrationKeys(sealedState.effective_settings, true).size).toBe(0)

    expect(enforceExplicitEmptyDemoQueueGate(state, false)).toBe(state)
  })

  it('preserves absent-gate defaults and explicit non-Demo selections', () => {
    const absentGateKeys = getWorkerQueueRegistrationKeys(settings([], true), false)
    expect([...absentGateKeys].sort()).toEqual(Object.keys(queueNames).filter(key => key !== 'ai_employee_chat' && key !== 'ai_employee_proactive').sort())
    expect(absentGateKeys.has('ai_employee_chat')).toBe(false)
    expect(absentGateKeys.has('ingest')).toBe(true)
    expect(absentGateKeys.has('heartbeat_tick')).toBe(true)

    const configuredQueues: WorkerQueueKey[] = ['heartbeat_tick', 'connector', 'workplanner']
    expect([...getWorkerQueueRegistrationKeys(settings(configuredQueues), false)]).toEqual(
      configuredQueues
    )
  })

  it.each(['demo', 'dev'] as const)(
    'reports tick and independent dispatch only under the enabled %s scheduler gate',
    (runtimeEnvironment) => {
      const ownership: WorkerRuntimeOwnership = runtimeEnvironment === 'demo'
        ? demoOwnership
        : {
            ...demoOwnership,
            processName: 'sara-core-worker-dev',
            processRole: 'dev',
            runtimeEnvironment: 'dev',
            releaseChannel: 'dev',
          }
      const runtimeSettings = settings(['heartbeat_tick'], true)
      const configured = {
        runtimeSettings,
        ownership,
        registrationKeys: getWorkerQueueRegistrationKeys(runtimeSettings),
        queueNames: {
          ...queueNames,
          heartbeat_tick: getRuntimeHeartbeatQueueName('tick', runtimeEnvironment),
        },
        specializedPoolsEnabled: false,
        specializedPoolQueueNames: [],
        registeredPoolQueueNames: [],
      }
      expect(getOwnedWorkerQueues(configured)).toEqual([
        getRuntimeHeartbeatQueueName('tick', runtimeEnvironment),
        getRuntimeHeartbeatQueueName('dispatch', runtimeEnvironment),
        getRuntimeHeartbeatQueueName('dispatch_mail', runtimeEnvironment),
      ])
      expect(getOwnedWorkerQueues({
        ...configured,
        runtimeSettings: settings(['heartbeat_tick'], false),
      })).toEqual([])
      expect(getOwnedWorkerQueues({
        ...configured,
        registrationKeys: new Set<WorkerQueueKey>(),
      })).toEqual([])
    }
  )

  it('reports both Demo prepared inputs under the one prepared queue gate', () => {
    const runtimeSettings = settings(['prepared_advance'], true)
    const registrationKeys = getWorkerQueueRegistrationKeys(runtimeSettings)
    expect(
      getOwnedWorkerQueues({
        runtimeSettings,
        ownership: demoOwnership,
        registrationKeys,
        queueNames,
        specializedPoolsEnabled: false,
        specializedPoolQueueNames: [],
        registeredPoolQueueNames: [],
        preparedAdvanceQueueNames: [
          'queue.demo.heartbeat.prepared',
          'queue.demo.heartbeat.prepared.wiki',
        ],
      })
    ).toEqual(['queue.demo.heartbeat.prepared', 'queue.demo.heartbeat.prepared.wiki'])
  })

  it('routes worker startup registration through the tested selection helpers', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/workers/index.ts'), 'utf8')
    expect(source).toContain('isExplicitlyConfiguredEmptyDemoQueueGate(ownership)')
    expect(source).toContain(
      'enforceExplicitEmptyDemoQueueGate(\n    loadedWorkerRuntimeSettingsState,\n    explicitlyConfiguredEmptyDemoGate\n  )'
    )
    expect(source).toContain('getWorkerQueueRegistrationKeys(')
    expect(source).toContain(
      'const workerQueueNames = getWorkerQueueDefinitions(ownership.runtimeEnvironment)'
    )
    expect(source).toContain('queueNamesByKey: workerQueueNames')
    expect(source).toMatch(
      /additionalOwnedQueueNames:\s*\[\s*\.\.\.\(isWorkerQueueEnabled\(workerQueueRegistrationKeys, 'prepared_advance'\)\s*\? additionalPreparedAdvanceQueueNames\s*: \[\]\),\s*\.\.\.\(workerRuntimeSettings\.HEARTBEAT_ENABLED &&\s*isWorkerQueueEnabled\(workerQueueRegistrationKeys, 'heartbeat_tick'\)\s*\? \[\s*getRuntimeHeartbeatQueueName\('dispatch', ownership\.runtimeEnvironment\),\s*getRuntimeHeartbeatQueueName\('dispatch_mail', ownership\.runtimeEnvironment\),\s*\]\s*: \[\]\),\s*\]/
    )
    expect(source).toMatch(
      /preparedAdvanceQueuePlan\.inputs\s*\.map\(\(input\) => input\.queueName\)\s*\.filter\(\(queueName\) => queueName !== workerQueueNames\.prepared_advance\)/
    )
    expect(source).toContain(
      'queues: getOwnedWorkerQueues(\n      workerRuntimeSettings,\n      ownership,\n      workerQueueRegistrationKeys,\n      workerQueueNames\n    ),'
    )
    const startupGuards = Array.from(
      source.matchAll(/isWorkerQueueEnabled\(workerQueueRegistrationKeys,\s*'([^']+)'\)/gu),
      (match) => match[1] as WorkerQueueKey
    )
    expect(new Set(startupGuards)).toEqual(new Set(Object.keys(queueNames)))
    expect(startupGuards.filter((key) => key === 'agentic')).toHaveLength(2)
    expect(source).toContain('for (const input of preparedAdvanceQueuePlan.inputs)')
    expect(source).toContain(
      'await Promise.all(preparedAdvanceWorkerInstances.map((worker) => worker.close()))'
    )
    expect(source).toContain('...preparedAdvanceWorkerInstances')
  })

  it('uses runtime-derived names for evidence research and connector worker registration', () => {
    const source = [
      'src/workers/index.ts',
      'src/workers/workerJobContext.ts',
      'src/workers/factories/coreWorkers.ts',
      'src/workers/factories/laneWorkers.ts',
    ].map((file) => readFileSync(resolve(process.cwd(), file), 'utf8')).join('\n')
    expect(source).toContain(
      "evidence_research: getRuntimeQueueName(runtimeEnvironment, 'evidence_research')"
    )
    expect(source).toContain(
      'communication_rebuild: getCommunicationRebuildQueueName(runtimeEnvironment)'
    )
    expect(source).toContain(
      "connector: getRuntimeHeartbeatQueueName('connector', runtimeEnvironment)"
    )
    expect(source).toContain(
      'getWorkerQueueDefinitions(getCapturedRuntimeEnvironment()).evidence_research'
    )
    expect(source).toContain('getWorkerQueueDefinitions(getCapturedRuntimeEnvironment()).connector')
    expect(source).toContain(
      "asset_extract: getRuntimeHeartbeatQueueName('asset_extract', runtimeEnvironment)"
    )
    expect(source).toContain('workerQueueNames.asset_extract')
    expect(source).toContain("ownership.runtimeEnvironment === 'demo'\n            ? 1")
  })

  it('starts the dedicated consumers before detaching prewarm from startup and shutdown', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/workers/index.ts'), 'utf8')
    const startup = source.slice(
      source.indexOf('export async function startAllWorkers'),
      source.indexOf('function getWorkerInstances'),
    )
    const launch = startup.indexOf('void prewarmDemoChatCapabilityGraph(')
    for (const prerequisite of [
      'await runtimeHeartbeatInstance.start()',
      "getRuntimeInteractiveQueueName(ownership.runtimeEnvironment, 'ai_employee_chat')",
      "getRuntimeInteractiveQueueName(ownership.runtimeEnvironment, 'ai_employee_proactive')",
    ]) {
      expect(startup.indexOf(prerequisite)).toBeGreaterThanOrEqual(0)
      expect(launch).toBeGreaterThan(startup.indexOf(prerequisite))
    }
    expect(startup.match(/\bprewarmDemoChatCapabilityGraph\(/g)).toHaveLength(1)
    expect(startup.slice(launch)).toMatch(/waitForConsumers:[\s\S]*worker\.waitUntilReady\(\)[\s\S]*\}\)\.catch\(/)
    expect(source.slice(source.indexOf('export async function stopAllWorkers'))).not.toContain('prewarm')
  })

  it('keeps existing API startup outside Demo and starts DAM only in an enabled Demo worker', () => {
    const workerSource = readFileSync(resolve(process.cwd(), 'src/workers/index.ts'), 'utf8')
    const serverSource = readFileSync(resolve(process.cwd(), 'src/server.ts'), 'utf8')
    expect(workerSource).toContain(
      "import { damJobRunnerService } from '../services/DamJobRunnerService'"
    )
    expect(workerSource).toContain('await damJobRunnerService.start()')
    expect(workerSource).toContain(
      "heartbeatConfig?.enabledLanes.includes('asset.extract') === true"
    )
    expect(workerSource).toContain(
      'assetExtractEnabled: heartbeatConfig?.assetExtractEnabled === true'
    )
    expect(workerSource).toContain("ownership.runtimeEnvironment === 'demo'")
    expect(serverSource).toContain('if (env.SARA_CORE_API_ONLY || demoRuntime)')
    expect(serverSource).toContain("getCapturedRuntimeEnvironmentIfPresent() === 'demo'")
    expect(serverSource).toContain('Demo Core never starts DAM; the Demo worker owns the runner')
    expect(serverSource).toContain('Core API-only mode active; DAM job runner startup suppressed')
    expect(serverSource).toContain('() => damJobRunnerService.start()')
  })

  it('fences common and direct worker processors at the immutable queue timestamp', () => {
    const source = [
      'src/workers/index.ts',
      'src/workers/workerJobContext.ts',
      'src/workers/factories/coreWorkers.ts',
      'src/workers/factories/workPlannerWorkers.ts',
      'src/workers/factories/heartbeatWorkers.ts',
      'src/workers/factories/aiEmployeeWorkers.ts',
      'src/workers/factories/laneWorkers.ts',
    ].map((file) => readFileSync(resolve(process.cwd(), file), 'utf8')).join('\n')
    expect(source).toContain('return runAfterBackgroundProcessingCutoff(')
    expect(source).toContain('getBackgroundProcessingCutoff()')
    expect(source).toContain('processor(job.data, { signal })')
    expect(source).toContain('runPlatformWorkerContext(async () => {')
    expect(source).toContain('applyProcessingCutoff: false')
    expect(source).toContain('runWorkerJobWithTenantContext(job, async () => {')
  })
})
