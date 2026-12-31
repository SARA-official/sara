import { afterAll, describe, expect, it, vi } from 'vitest'
import { ChatAdmissionService, hasFreshAiEmployeeChatWorker } from './ChatAdmissionService'

const originalRuntimeEnvironment = vi.hoisted(() => {
  const previous = process.env.SARA_RUNTIME_ENVIRONMENT
  process.env.SARA_RUNTIME_ENVIRONMENT = 'dev'
  return previous
})

afterAll(() => {
  if (originalRuntimeEnvironment === undefined) delete process.env.SARA_RUNTIME_ENVIRONMENT
  else process.env.SARA_RUNTIME_ENVIRONMENT = originalRuntimeEnvironment
})

const now = new Date('2026-07-21T16:00:00.000Z')
const devQueue = 'queue.dev.ai_employee.run'
const legacyQueue = 'queue.ai_employee.run'

/**
 * A minimal fake Kysely query builder that actually applies `.where(...)` filters and
 * `.orderBy(...)` sorting to an in-memory row set, unlike the chain-mocks above (which return
 * `this` from every call and so cannot discriminate which predicate a query used). Needed to
 * prove the admission-default fix actually filters by `agent_key` rather than merely sorting.
 */
function makeFakeAgentDb(tables: Record<string, Array<Record<string, unknown>>>) {
  return {
    selectFrom(table: string) {
      let rows = [...(tables[table] ?? [])]
      let sort: { col: string; dir: 'asc' | 'desc' } | null = null
      let cap: number | null = null
      const builder = {
        select: () => builder,
        where: (col: string, _op: string, val: unknown) => {
          rows = rows.filter((row) => row[col] === val)
          return builder
        },
        orderBy: (col: string, dir: 'asc' | 'desc') => {
          sort = { col, dir }
          return builder
        },
        limit: (n: number) => {
          cap = n
          return builder
        },
        executeTakeFirst: async () => {
          const ordered = sort ? sortRows(rows, sort) : rows
          return ordered[0]
        },
        execute: async () => {
          const ordered = sort ? sortRows(rows, sort) : rows
          return cap === null ? ordered : ordered.slice(0, cap)
        },
      }
      return builder
    },
  }
}

function sortRows(
  rows: Array<Record<string, unknown>>,
  sort: { col: string; dir: 'asc' | 'desc' }
) {
  return [...rows].sort((a, b) => {
    const av = a[sort.col] as any
    const bv = b[sort.col] as any
    const cmp = av < bv ? -1 : av > bv ? 1 : 0
    return sort.dir === 'desc' ? -cmp : cmp
  })
}

describe('chat admission worker contract', () => {
  it('accepts only a fresh running owner of the exact AI employee queue', () => {
    expect(
      hasFreshAiEmployeeChatWorker(
        [
          {
            status: 'running',
            last_seen_at: new Date(now.getTime() - 10_000),
            queues: [devQueue],
          },
        ],
        now,
        [devQueue]
      )
    ).toBe(true)
    expect(
      hasFreshAiEmployeeChatWorker(
        [
          {
            status: 'running',
            last_seen_at: new Date(now.getTime() - 46_000),
            queues: [devQueue],
          },
          {
            status: 'running',
            last_seen_at: now,
            queues: ['queue.heartbeat.tick.v2'],
          },
        ],
        now,
        [devQueue]
      )
    ).toBe(false)
  })

  it('observes the dev namespace and legacy compatibility owner without duplicate admission', () => {
    const rows = [
      {
        status: 'running',
        last_seen_at: now,
        queues: [legacyQueue],
      },
    ]

    expect(hasFreshAiEmployeeChatWorker(rows, now, [devQueue])).toBe(false)
    expect(hasFreshAiEmployeeChatWorker(rows, now, [devQueue, legacyQueue, legacyQueue])).toBe(true)
  })

  it('fails with an actionable configuration error before checking runtime or worker', async () => {
    const agentQuery = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      executeTakeFirst: vi.fn().mockResolvedValue(undefined),
    }
    const db = { selectFrom: vi.fn().mockReturnValue(agentQuery) }
    const runtimeResolver = { resolve: vi.fn() }
    const service = new ChatAdmissionService(db as any, runtimeResolver)

    await expect(
      service.preflight({ tenantId: 'tenant-a', userId: 'user-a' })
    ).rejects.toMatchObject({
      code: 'CHAT_AGENT_NOT_CONFIGURED',
      statusCode: 409,
    })
    expect(runtimeResolver.resolve).not.toHaveBeenCalled()
  })

  it('fails closed when the effective workload cannot resolve', async () => {
    const agentQuery = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      executeTakeFirst: vi.fn().mockResolvedValue({ id: 'agent-a' }),
    }
    const db = { selectFrom: vi.fn().mockReturnValue(agentQuery) }
    const runtimeResolver = {
      resolve: vi.fn().mockRejectedValue(new Error('No AI model configured.')),
    }
    const service = new ChatAdmissionService(db as any, runtimeResolver)

    await expect(
      service.preflight({ tenantId: 'tenant-a', userId: 'user-a' })
    ).rejects.toMatchObject({
      code: 'CHAT_RUNTIME_NOT_CONFIGURED',
      statusCode: 409,
      params: { reason: 'unknown', config_key: null },
    })
  })

  it('returns an actionable stable conflict when the matching tenant credential is missing', async () => {
    const agentQuery = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      executeTakeFirst: vi.fn().mockResolvedValue({ id: 'agent-a' }),
    }
    const db = { selectFrom: vi.fn().mockReturnValue(agentQuery) }
    const runtimeResolver = {
      resolve: vi.fn().mockRejectedValue(
        Object.assign(new Error('missing credential'), {
          code: 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING',
        })
      ),
    }
    const service = new ChatAdmissionService(db as any, runtimeResolver)

    await expect(
      service.preflight({ tenantId: 'tenant-a', userId: 'user-a' })
    ).rejects.toMatchObject({
      code: 'CHAT_PROVIDER_CREDENTIAL_MISSING',
      statusCode: 409,
      message: expect.stringContaining('Settings > Provider credentials'),
      params: {
        reason: 'provider_credential',
        config_key: 'tenant_api_keys',
      },
    })
  })

  it('distinguishes a missing model from a missing provider credential', async () => {
    const agentQuery = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      executeTakeFirst: vi.fn().mockResolvedValue({ id: 'agent-a' }),
    }
    const db = { selectFrom: vi.fn().mockReturnValue(agentQuery) }
    const runtimeResolver = {
      resolve: vi
        .fn()
        .mockRejectedValue(
          Object.assign(new Error('missing model'), { code: 'AI_RUNTIME_MODEL_NOT_CONFIGURED' })
        ),
    }
    const service = new ChatAdmissionService(db as any, runtimeResolver)

    await expect(
      service.preflight({ tenantId: 'tenant-a', userId: 'user-a' })
    ).rejects.toMatchObject({
      code: 'CHAT_RUNTIME_MODEL_NOT_CONFIGURED',
      statusCode: 409,
      message: expect.stringContaining('Settings > AI Runtime'),
      params: { reason: 'model', config_key: 'ai.runtime_profiles' },
    })
  })

  it('distinguishes runtime infrastructure failure from workspace configuration', async () => {
    const agentQuery = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      executeTakeFirst: vi.fn().mockResolvedValue({ id: 'agent-a' }),
    }
    const db = { selectFrom: vi.fn().mockReturnValue(agentQuery) }
    const unsafeCodeToString = vi.fn(() => 'AI_RUNTIME_PROVIDER_CREDENTIAL_MISSING')
    const resolverError = Object.assign(new Error('connection reset private detail'), {
      code: { toString: unsafeCodeToString },
      providerKey: 'private-provider-key',
    })
    const runtimeResolver = { resolve: vi.fn().mockRejectedValue(resolverError) }
    const service = new ChatAdmissionService(db as any, runtimeResolver)
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      await expect(
        service.preflight({ tenantId: 'tenant-a', userId: 'user-a', allowUnavailableWorker: true })
      ).rejects.toMatchObject({
        code: 'CHAT_RUNTIME_RESOLUTION_UNAVAILABLE',
        statusCode: 503,
        params: { reason: 'unknown', config_key: null },
      })
      expect(unsafeCodeToString).not.toHaveBeenCalled()
      expect(warning).toHaveBeenCalledWith(
        '[ChatAdmissionService] chat runtime resolution failed',
        {
          reason: 'unknown',
          config_key: null,
        }
      )
      expect(JSON.stringify(warning.mock.calls)).not.toContain('private detail')
      expect(JSON.stringify(warning.mock.calls)).not.toContain('private-provider-key')
    } finally {
      warning.mockRestore()
    }
  })

  it('classifies a typed workload catalog mismatch without logging resolver details', async () => {
    const agentQuery = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      executeTakeFirst: vi.fn().mockResolvedValue({ id: 'agent-a' }),
    }
    const resolverError = Object.assign(new Error('private resolver detail'), {
      code: 'AI_WORKLOAD_CATALOG_VERSION_MISMATCH',
      providerKey: 'private-provider-key',
    })
    const db = { selectFrom: vi.fn().mockReturnValue(agentQuery) }
    const runtimeResolver = { resolve: vi.fn().mockRejectedValue(resolverError) }
    const service = new ChatAdmissionService(db as any, runtimeResolver)
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      await expect(
        service.preflight({ tenantId: 'tenant-a', userId: 'user-a' })
      ).rejects.toMatchObject({
        code: 'CHAT_RUNTIME_NOT_CONFIGURED',
        statusCode: 409,
        params: { reason: 'catalog', config_key: 'ai.workload_rollout' },
      })
      expect(warning).toHaveBeenCalledWith(
        '[ChatAdmissionService] chat runtime resolution failed',
        {
          reason: 'catalog',
          config_key: 'ai.workload_rollout',
        }
      )
      expect(JSON.stringify(warning.mock.calls)).not.toContain('private resolver detail')
      expect(JSON.stringify(warning.mock.calls)).not.toContain('private-provider-key')
    } finally {
      warning.mockRestore()
    }
  })

  it.each([
    {
      resolverCode: 'AI_WORKLOAD_RUNTIME_KEY_MISMATCH',
      errorCode: 'CHAT_RUNTIME_NOT_CONFIGURED',
      statusCode: 409,
      params: { reason: 'runtime_key', config_key: 'ai.runtime_profiles' },
    },
    {
      resolverCode: 'AI_WORKLOAD_MODEL_OVERRIDE_FORBIDDEN',
      errorCode: 'CHAT_RUNTIME_NOT_CONFIGURED',
      statusCode: 409,
      params: { reason: 'override', config_key: 'overrideModel' },
    },
    {
      resolverCode: 'AI_RUNTIME_STALE_MODEL_OVERRIDE',
      errorCode: 'CHAT_RUNTIME_RESOLUTION_UNAVAILABLE',
      statusCode: 503,
      params: { reason: 'override', config_key: 'overrideModel' },
    },
  ])(
    'maps the typed resolver cause $resolverCode without changing its existing HTTP classification',
    async ({ resolverCode, errorCode, statusCode, params }) => {
      const agentQuery = {
        select: vi.fn().mockReturnThis(),
        where: vi.fn().mockReturnThis(),
        orderBy: vi.fn().mockReturnThis(),
        executeTakeFirst: vi.fn().mockResolvedValue({ id: 'agent-a' }),
      }
      const db = { selectFrom: vi.fn().mockReturnValue(agentQuery) }
      const runtimeResolver = {
        resolve: vi
          .fn()
          .mockRejectedValue(Object.assign(new Error('opaque failure'), { code: resolverCode })),
      }
      const service = new ChatAdmissionService(db as any, runtimeResolver)
      const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

      try {
        await expect(
          service.preflight({ tenantId: 'tenant-a', userId: 'user-a' })
        ).rejects.toMatchObject({ code: errorCode, statusCode, params })
      } finally {
        warning.mockRestore()
      }
    }
  )

  it('defaults an unassigned thread to SARA, not the most-recently-updated agent', async () => {
    // Regression test for the misrouted-identity defect: a thread with no assigned_agent_id
    // must resolve to the tenant's canonical `sara_chief_of_staff` agent, never to whichever
    // agent row happens to have the newest `updated_at`. Sherlock is deliberately the
    // most-recently-updated row here so this fails against the old `orderBy('updated_at',
    // 'desc')`-with-no-filter fallback and only passes once the fallback filters by
    // `agent_key`.
    const tenantId = 'tenant-a'
    const agentRows = [
      {
        id: 'sherlock-id',
        tenant_id: tenantId,
        status: 'active',
        agent_key: 'researcher',
        updated_at: new Date('2026-08-19T11:00:00.000Z'),
      },
      {
        id: 'sara-id',
        tenant_id: tenantId,
        status: 'active',
        agent_key: 'sara_chief_of_staff',
        updated_at: new Date('2026-04-09T16:08:57.000Z'),
      },
    ]
    const heartbeatRows = [
      {
        status: 'running',
        runtime_role: 'core_worker',
        last_seen_at: new Date(),
        queues: ['fake-queue'],
      },
    ]
    const db = makeFakeAgentDb({ agent: agentRows, runtime_instance_heartbeat: heartbeatRows })
    const runtimeResolver = { resolve: vi.fn().mockResolvedValue({}) }
    const service = new ChatAdmissionService(db as any, runtimeResolver, () => ['fake-queue'])
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => undefined)

    try {
      const result = await service.preflight({ tenantId, userId: 'user-a' })

      expect(result.agentId).toBe('sara-id')
      expect(warning).not.toHaveBeenCalled()
      // A plaintext request is refused for approved local and custom endpoints.
      expect(runtimeResolver.resolve).toHaveBeenCalledWith(expect.objectContaining({ credentialMode: 'metadata' }))
    } finally {
      warning.mockRestore()
    }
  })

  it('falls back to the most-recently-updated agent when the canonical SARA row is missing', async () => {
    const tenantId = 'tenant-a'
    const agentRows = [
      {
        id: 'sherlock-id',
        tenant_id: tenantId,
        status: 'active',
        agent_key: 'researcher',
        updated_at: new Date('2026-08-19T11:00:00.000Z'),
      },
      {
        id: 'sheldon-id',
        tenant_id: tenantId,
        status: 'active',
        agent_key: 'accountant_worker',
        updated_at: new Date('2026-02-24T08:03:16.000Z'),
      },
    ]
    const heartbeatRows = [
      {
        status: 'running',
        runtime_role: 'core_worker',
        last_seen_at: new Date(),
        queues: ['fake-queue'],
      },
    ]
    const db = makeFakeAgentDb({ agent: agentRows, runtime_instance_heartbeat: heartbeatRows })
    const runtimeResolver = { resolve: vi.fn().mockResolvedValue({}) }
    const service = new ChatAdmissionService(db as any, runtimeResolver, () => ['fake-queue'])

    const result = await service.preflight({ tenantId, userId: 'user-a' })

    expect(result.agentId).toBe('sherlock-id')
  })

  it('only lets human messages proceed on an observed missing worker', async () => {
    const agentQuery = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      executeTakeFirst: vi.fn().mockResolvedValue({ id: 'agent-a' }),
    }
    const heartbeatQuery = {
      select: vi.fn().mockReturnThis(),
      where: vi.fn().mockReturnThis(),
      orderBy: vi.fn().mockReturnThis(),
      limit: vi.fn().mockReturnThis(),
      execute: vi.fn().mockResolvedValue([]),
    }
    const db = {
      selectFrom: vi.fn((table: string) => (table === 'agent' ? agentQuery : heartbeatQuery)),
    }
    const runtimeResolver = { resolve: vi.fn().mockResolvedValue({}) }
    const service = new ChatAdmissionService(db as any, runtimeResolver)

    await expect(
      service.preflight({ tenantId: 'tenant-a', userId: 'user-a' })
    ).rejects.toMatchObject({
      code: 'CHAT_WORKER_UNAVAILABLE',
      statusCode: 503,
    })
    const humanMessage = { tenantId: 'tenant-a', userId: 'user-a', allowUnavailableWorker: true }
    await expect(service.preflight(humanMessage)).resolves.toEqual({ agentId: 'agent-a' })

    heartbeatQuery.execute.mockRejectedValue(new Error('heartbeat read failed'))
    const withoutCachedHealth = new ChatAdmissionService(db as any, runtimeResolver)
    await expect(withoutCachedHealth.preflight(humanMessage)).rejects.toMatchObject({
      code: 'CHAT_WORKER_STATUS_UNAVAILABLE',
      statusCode: 503,
    })
  })
})
