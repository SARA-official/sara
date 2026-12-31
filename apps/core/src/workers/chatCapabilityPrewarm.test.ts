import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { Kysely } from 'kysely'
import {
  clearDatabaseTenantContext,
  getDatabaseTenantContext,
} from '../services/DatabaseTenantContext'
import { prewarmCompletedChat, prewarmDemoChatCapabilityGraph } from './chatCapabilityPrewarm'

vi.mock('../ai-runtime/RuntimeConfigurationRevision', () => ({ onChatPrewarmHint: vi.fn() }))

const threadRead = vi.hoisted(() => vi.fn())
vi.mock('../services/ChatService', () => ({ chatService: { getThreadById: threadRead } }))
const getCurrentSnapshot = vi.hoisted(() => vi.fn())
const prewarmPackage = vi.hoisted(() => vi.fn())
vi.mock('../db/operations/chatMemoryInstructions', () => ({
  prewarmChatInstructions: prewarmPackage,
}))
vi.mock('../toolbroker/capabilities/CapabilityGraphSnapshotService', () => ({
  CapabilityGraphSnapshotService: class {
    constructor(readonly db: unknown) {}
    getCurrentSnapshot = getCurrentSnapshot
  },
}))

// These unrelated DATA projections are not the unit under test. Keep startup scope
// coverage independent of loading the full Chat/Markdown/provider module graph.
vi.mock('../services/OwnIdentityService', () => ({ ownIdentityService: {
  getWorkspaceIdentityBlock: vi.fn(async () => ''),
} }))
vi.mock('../ai-employees/canonical/sources/chat/capabilities', () => ({
  loadChatCapabilities: vi.fn(async () => ({})),
}))

const tenantA = '00000000-0000-4000-8000-000000000001'
const tenantB = '00000000-0000-4000-8000-000000000002'
const actorA = '00000000-0000-4000-8000-000000000003'
const actorB = '00000000-0000-4000-8000-000000000004'
const ownership = { processName: 'sara-core-worker-demo-chat', runtimeEnvironment: 'demo' } as const

function database(actors: Record<string, string | null | Error>) {
  const reads: Array<{ table: string; tenantId?: string; context: unknown; predicates: unknown[][] }> = []
  const selectFrom = vi.fn((table: string) => {
    const read = { table, tenantId: undefined as string | undefined,
      context: getDatabaseTenantContext(), predicates: [] as unknown[][] }
    reads.push(read)
    const query = {
      select: vi.fn(() => query),
      where: vi.fn((...args: unknown[]) => {
        read.predicates.push(args)
        if (args[0] === 'tenant_id') read.tenantId = args[2] as string
        return query
      }),
      orderBy: vi.fn(() => query),
      limit: vi.fn(() => query),
      executeTakeFirst: vi.fn(async () => {
        const actor = actors[read.tenantId!]
        if (actor instanceof Error) throw actor
        return actor ? { requested_by_user_id: actor, thread_id: 'thread', agent_session_id: 'session' } : undefined
      }),
    }
    return query
  })
  return { db: { selectFrom } as unknown as Kysely<any>, selectFrom, reads }
}

beforeEach(() => {
  vi.restoreAllMocks()
  getCurrentSnapshot.mockReset().mockResolvedValue({})
  prewarmPackage.mockReset().mockResolvedValue(undefined)
  vi.spyOn(console, 'info').mockImplementation(() => undefined)
  vi.spyOn(console, 'warn').mockImplementation(() => undefined)
  clearDatabaseTenantContext()
})

describe('dedicated Demo chat graph prewarm', () => {
  it.each([
    { processName: 'sara-core-worker-main', runtimeEnvironment: 'app', enabledQueueKeys: ['ai_employee_chat'] },
    { processName: 'sara-core-worker-demo', runtimeEnvironment: 'demo', enabledQueueKeys: ['ai_employee_chat'] },
    { ...ownership, enabledQueueKeys: [] },
    { ...ownership, enabledQueueKeys: ['ai_employee_proactive'] },
    { processName: 'sara-core-worker-demo-proactive', runtimeEnvironment: 'demo', enabledQueueKeys: ['ai_employee_chat'] },
  ] as const)('does not read outside the dedicated enabled Demo chat worker: $processName', async (gate) => {
    const fake = database({ [tenantA]: actorA })
    const getDb = vi.fn(() => fake.db)
    const waitForConsumers = vi.fn(async () => {})
    await prewarmDemoChatCapabilityGraph({ getDb, ownership: gate,
      enabledQueueKeys: gate.enabledQueueKeys, tenantIds: [tenantA], waitForConsumers })
    expect(waitForConsumers).not.toHaveBeenCalled()
    expect(getDb).not.toHaveBeenCalled()
    expect(fake.selectFrom).not.toHaveBeenCalled()
    expect(getCurrentSnapshot).not.toHaveBeenCalled()
    expect(prewarmPackage).not.toHaveBeenCalled()
  })

  it.each([
    { ownership, queue: 'ai_employee_chat' },
    { ownership: { processName: 'sara-core-worker-demo-proactive', runtimeEnvironment: 'demo' } as const,
      queue: 'ai_employee_proactive' },
  ])('warms the owner first after $queue can consume', async ({ ownership: consumer, queue }) => {
    const fake = database({ [tenantA]: actorA, [tenantB]: actorB })
    const graphContexts: unknown[] = []
    getCurrentSnapshot.mockImplementation(async () => { graphContexts.push(getDatabaseTenantContext()); return {} })
    let markConsumersReady!: () => void
    const ready = new Promise<void>((resolve) => { markConsumersReady = resolve })
    const prewarm = prewarmDemoChatCapabilityGraph({ getDb: () => fake.db, ownership: consumer,
      enabledQueueKeys: [queue], tenantIds: [tenantB, tenantA, tenantA], waitForConsumers: () => ready })
    expect(fake.selectFrom).not.toHaveBeenCalled()
    markConsumersReady()
    await prewarm
    expect(fake.reads.map(read => [read.table, read.tenantId])).toEqual([
      ['chat_turn', tenantA], ['chat_turn', tenantB],
    ])
    for (const read of fake.reads) {
      expect(read.context).toEqual({ tenantId: read.tenantId, userId: null,
        tenantRole: 'worker', isPlatformAdmin: false })
      expect(read.predicates).toContainEqual(['tenant_id', '=', read.tenantId])
      expect(read.predicates).toContainEqual(['requested_by_user_id', 'is not', null])
    }
    expect(graphContexts).toEqual([
      { tenantId: tenantA, userId: actorA, tenantRole: 'worker', isPlatformAdmin: false },
      { tenantId: tenantB, userId: actorB, tenantRole: 'worker', isPlatformAdmin: false },
    ])
    expect(getCurrentSnapshot.mock.calls.map(call => call[0])).toEqual([tenantA, tenantB])
    expect(prewarmPackage.mock.calls).toEqual(queue === 'ai_employee_chat' ? [
      [fake.db, { tenantId: tenantA, actorId: actorA, threadId: 'thread', sessionId: 'session' }],
      [fake.db, { tenantId: tenantB, actorId: actorB, threadId: 'thread', sessionId: 'session' }],
    ] : [])
    const progress = vi.mocked(console.info).mock.calls.map(([, fields]) => JSON.parse(fields))
    for (const tenantId of [tenantA, tenantB]) {
      const tenantProgress = progress.filter((fields) => fields.tenant_id === tenantId)
      expect(tenantProgress.slice(0, 3).map((fields) => [fields.event, fields.part])).toEqual([
        ['started', 'tenant'],
        ['completed', 'actor_lookup'],
        ['completed', 'graph_snapshot'],
      ])
      expect(tenantProgress.slice(3, -1).map((fields) => [fields.event, fields.part]).sort()).toEqual([
        ['completed', 'capability_readiness'],
        ...(queue === 'ai_employee_chat' ? [['completed', 'user_context']] : []),
        ['completed', 'workspace_identity'],
      ])
      expect(tenantProgress.at(-1)).toMatchObject({ event: 'completed', part: 'tenant' })
      for (const fields of tenantProgress) {
        expect(fields.process_name).toBe(consumer.processName)
        expect(fields.process_uptime_ms).toBeGreaterThanOrEqual(0)
      }
    }
    expect(getDatabaseTenantContext()?.tenantId).toBeNull()
  })

  it('does not claim an actor-null warmup when no prior Chat actor exists', async () => {
    const fake = database({ [tenantA]: actorA, [tenantB]: null })
    await prewarmDemoChatCapabilityGraph({ getDb: () => fake.db, ownership,
      enabledQueueKeys: ['ai_employee_chat'], tenantIds: [tenantB], waitForConsumers: async () => {} })
    expect(fake.reads.map((read) => read.tenantId)).toEqual([tenantB])
    expect(getCurrentSnapshot).not.toHaveBeenCalled()
    expect(prewarmPackage).not.toHaveBeenCalled()
    const [, fields] = vi.mocked(console.info).mock.calls.at(-1)!
    expect(JSON.parse(fields)).toMatchObject({
      event: 'skipped', tenant_id: tenantB, reason: 'no_previous_chat_actor',
    })
  })

  it('continues startup and later tenants after a graph failure without logging raw errors', async () => {
    const fake = database({ [tenantA]: actorA, [tenantB]: actorB })
    const error = Object.assign(new Error('SELECT api_key=do-not-log-this'), { code: '42703' })
    getCurrentSnapshot.mockRejectedValueOnce(error).mockResolvedValueOnce({})
    await expect(prewarmDemoChatCapabilityGraph({ getDb: () => fake.db, ownership,
      enabledQueueKeys: ['ai_employee_chat'], tenantIds: [tenantA, tenantB],
      waitForConsumers: async () => {} })).resolves.toBeUndefined()
    expect(getCurrentSnapshot).toHaveBeenCalledTimes(2)
    const [, fields] = vi.mocked(console.warn).mock.calls[0]
    expect(JSON.parse(fields)).toMatchObject({
      event: 'failed', tenant_id: tenantA, code: '42703',
    })
    expect(JSON.stringify(vi.mocked(console.warn).mock.calls)).not.toContain('do-not-log-this')
  })
})

it('checks a hinted thread in the consumer and shares the same read with completion', async () => {
  const thread = '00000000-0000-4000-8000-000000000005'
  const fake = database({ [tenantA]: actorA })
  await prewarmDemoChatCapabilityGraph({ getDb: () => fake.db, ownership,
    enabledQueueKeys: ['ai_employee_chat'], tenantIds: [tenantA], waitForConsumers: async () => {} })
  const { onChatPrewarmHint } = await import('../ai-runtime/RuntimeConfigurationRevision')
  const hint = vi.mocked(onChatPrewarmHint).mock.calls.at(-1)![0]
  prewarmPackage.mockClear()
  threadRead.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: thread, last_agent_session_id: 'session' })
  hint([tenantB, actorA, thread].join('/'))
  hint([tenantA, actorA, thread].join('/'))
  await vi.waitFor(() => expect(threadRead).toHaveBeenCalledTimes(1))
  expect(prewarmPackage).not.toHaveBeenCalled()
  prewarmCompletedChat(tenantA, actorA, thread)
  hint([tenantA, actorA, thread].join('/'))
  await vi.waitFor(() => expect(prewarmPackage).toHaveBeenCalledOnce())
  expect(prewarmPackage).toHaveBeenCalledWith(fake.db, { tenantId: tenantA, actorId: actorA, threadId: thread, sessionId: 'session' })
})
