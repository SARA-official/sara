import { Kysely, PostgresDialect } from 'kysely'
import { serialize } from 'node:v8'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ModelRuntimeCache } from './ModelRuntimeCache'
import { runWithDatabaseTenantContext, type DatabaseTenantContext } from '../services/DatabaseTenantContext'

const actor = { tenantId: 'tenant-a', userId: 'user-a', tenantRole: 'worker', isPlatformAdmin: false }
const operation = (runId: string) => ({ ...actor, canonicalAgentOperation: {
  tenantId: actor.tenantId, userId: actor.userId, agentId: 'agent-a', sessionId: `session-${runId}`,
  runId, threadId: `thread-${runId}`, turnId: `turn-${runId}`, leaseOwner: 'worker-a', leaseGeneration: 1,
} })

function fixture() {
  // No SQL or external effects: inject the authoritative revision, keep the real cache path.
  const db = new Kysely<any>({ dialect: new PostgresDialect({ pool: {} as any }) })
  const cache = new ModelRuntimeCache(async () => 'revision-a')
  const load = vi.fn(async () => ({ data: 'actor-bound' }))
  const read = (context: DatabaseTenantContext, valid?: (value: { data: string }) => boolean) =>
    runWithDatabaseTenantContext(context, () => cache.read({
      db, tenantId: context.tenantId!, domain: 'chat_user_context', key: 'package', load, valid,
    }))
  return { read, load }
}

beforeEach(() => {
  vi.restoreAllMocks()
  vi.spyOn(console, 'debug').mockImplementation(() => undefined)
})

describe('ModelRuntimeCache authenticated key', () => {
  it.each([
    ['user', { userId: 'user-b' }],
    ['tenant', { tenantId: 'tenant-b' }],
    ['role', { tenantRole: 'viewer' }],
    ['platform admin', { isPlatformAdmin: true }],
  ] as const)('isolates a different %s', async (_name, different) => {
    const { read, load } = fixture()
    await read(actor)
    await read({ ...actor, ...different })
    await read(actor)
    expect(load).toHaveBeenCalledTimes(2)
  })

  it('reuses prewarm DATA across consecutive runs whose old keys differed only by operation', async () => {
    const { read, load } = fixture()
    const first = operation('run-1'), second = operation('run-2')
    expect(serialize([actor.tenantId, first, 'chat_user_context', 'package']))
      .not.toEqual(serialize([actor.tenantId, second, 'chat_user_context', 'package']))
    const { canonicalAgentOperation: _first, ...firstScope } = first
    const { canonicalAgentOperation: _second, ...secondScope } = second
    expect(firstScope).toEqual(secondScope)
    await read(actor) // Real prewarm has no canonical dispatch identity.
    for (const context of [first, second]) expect((await read(context)).data).toBe('actor-bound')
    expect(load).toHaveBeenCalledTimes(1)
    expect(console.debug).toHaveBeenCalledTimes(1)
    const diagnostic = JSON.parse(vi.mocked(console.debug).mock.calls[0][1] as string) as { hashes: Record<string, string> }
    expect(Object.keys(diagnostic.hashes).sort()).toEqual([
      'canonicalAgentOperation', 'domain', 'isPlatformAdmin', 'key', 'tenantId', 'tenantRole', 'userId',
    ])
    expect(Object.values(diagnostic.hashes).every(value => /^[a-f0-9]{64}$/.test(value))).toBe(true)
    expect(JSON.stringify(diagnostic)).not.toContain('user-a')
  })

  it('rechecks authority on a cross-run hit and rejects a revoked binding', async () => {
    const { read, load } = fixture()
    let allowed = true
    const valid = vi.fn(() => allowed)
    await read(operation('run-1'), valid)
    await read(operation('run-2'), valid)
    expect(valid).toHaveBeenCalledTimes(1)
    allowed = false
    load.mockRejectedValueOnce(new Error('AUTHORITY_DENIED'))
    await expect(read(operation('run-3'), valid)).rejects.toThrow('AUTHORITY_DENIED')
    expect(valid).toHaveBeenCalledTimes(2)
    expect(load).toHaveBeenCalledTimes(2)
  })
})
