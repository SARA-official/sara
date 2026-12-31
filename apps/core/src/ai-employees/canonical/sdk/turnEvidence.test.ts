// One recheck for everything a turn has read: a fixed number of gates, and every refusal of a part.
import { beforeEach, expect, it, vi } from 'vitest'

const ports = vi.hoisted(() => ({ access: vi.fn(), pin: vi.fn(), sources: vi.fn(), run: vi.fn() }))
const own = vi.hoisted(() => ({ removed: vi.fn() }))
vi.mock('../../../db/operations/chatOwnRecords', () => ({ readOwnRemovedRecords: own.removed }))
vi.mock('../../../services/TenantAccessService', async original => ({
  ...await original<object>(),
  TenantAccessService: class { resolveTenantContextFresh = ports.access },
}))
vi.mock('../tools/executor/capabilityTools', async original => ({
  ...await original<object>(), assertCurrentChatSdkRun: ports.run,
}))
vi.mock('../start/previousRecords', async original => ({ ...await original<object>(), readableRecords: ports.sources }))
vi.mock('./sdkSurface', async original => ({ ...await original<object>(), requireSdkRunPin: ports.pin }))

import { directReadWave } from '../../../services/read-adapters/directReadWave'
import { dispatchDirectRead, assertTurnEvidenceCurrent, type TurnEvidence } from './sdkHost'

const ref = (n: number) => `task:00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const revoked = new Set<string>()
const operation = (refs: string[], grant: TurnEvidence['grant'] = 'code.run', run = 'r'): TurnEvidence => ({
  input: { tenantId: 't', userId: 'u', agentId: 'a', payload: {}, toolName: grant, runtime: {
    sessionId: 's', runId: run, chatThreadId: 'thread', chatTurnId: 'turn', sourceMessageId: 'message' } } as never,
  grant, evidence: () => ({ sourceRefs: refs, wikiReads: [], noteBodies: [], dealReceipts: [] }),
})
const check = (operations: TurnEvidence[]) => assertTurnEvidenceCurrent({} as never, operations)

beforeEach(() => {
  revoked.clear()
  own.removed.mockReset().mockResolvedValue(new Set())
  for (const port of Object.values(ports)) port.mockReset().mockResolvedValue(undefined)
  ports.access.mockResolvedValue({ memberships: [{ tenant_id: 't', role: 'owner' }] })
  ports.pin.mockResolvedValue({ status: 'pinned', availableToolKeys: ['calculate', 'get_my_capabilities', 'workspace_read'] })
  ports.sources.mockImplementation(async (_: unknown, _key: unknown, refs: readonly string[]) => new Map(refs.filter(item => !revoked.has(item)).map(item => [item, undefined])))
})

it('asks every gate once for twelve programs with overlapping sources', async () => {
  await check(Array.from({ length: 12 }, (_, n) => operation([ref(n), ref(n + 1)], n % 2 ? 'code.run' : 'workspace_read')))
  for (const port of Object.values(ports)) expect(port).toHaveBeenCalledTimes(1)
  expect(ports.sources.mock.calls[0]![2]).toHaveLength(13)
})

it('refuses at the next boundary when one source, the member or the run is withdrawn', async () => {
  const read = [operation([ref(1)]), operation([ref(2)]), operation([ref(3)])]
  await check(read)
  revoked.add(ref(2))
  await expect(check(read)).rejects.toThrow('SDK_SOURCE_NOT_AUTHORIZED')
  revoked.clear()
  ports.access.mockResolvedValueOnce({ memberships: [{ tenant_id: 'other', role: 'owner' }] })
  await expect(check(read)).rejects.toThrow('SDK_PRINCIPAL_NOT_AUTHORIZED')
  ports.run.mockRejectedValueOnce(new Error('SDK_CHAT_RUN_UNAVAILABLE'))
  await expect(check(read)).rejects.toThrow('SDK_CHAT_RUN_UNAVAILABLE')
  await check(read)
})

it('goes on after a removal of its own and still checks all the rest', async () => {
  const read = [operation([ref(1), ref(2)]), operation([ref(3)])]
  expect((await check(read)).size).toBe(0)
  // Nobody asks for own changes while nothing is refused.
  expect(own.removed).not.toHaveBeenCalled()
  revoked.add(ref(2))
  own.removed.mockResolvedValue(new Set([ref(2)]))
  expect([...(await check(read)).values()]).toEqual([{ id: ref(2), own: ref(2) }])
  expect(own.removed.mock.calls[0]![1]).toMatchObject({ tenantId: 't', userId: 'u', sessionId: 's', turnId: 'turn' })
  expect(ports.sources.mock.calls.at(-1)![2]).toEqual([ref(1), ref(3)])
  revoked.add(ref(3))
  await expect(check(read)).rejects.toThrow('SDK_SOURCE_NOT_AUTHORIZED')
})

it('keeps the grant of each operation and never joins two runs', async () => {
  ports.pin.mockResolvedValue({ status: 'pinned', availableToolKeys: ['calculate'] })
  await expect(check([operation([ref(1)], 'workspace_read')])).rejects.toThrow('SDK_PROOF_PIN_MISSING: workspace_read')
  await expect(check([operation([ref(1)])])).rejects.toThrow('SDK_PROOF_PIN_MISSING')
  ports.access.mockClear()
  await expect(check([operation([ref(1)]), operation([ref(2)], 'code.run', 'other')])).rejects.toThrow('SDK_CHAT_RUN_UNAVAILABLE')
  expect(ports.access).not.toHaveBeenCalled()
})

it('joins only overlapping direct membership reads, never a later read or disclosure', async () => {
  const db = {} as never, signal = new AbortController().signal
  const dispatch = vi.fn(async () => 'ok')
  const read = () => dispatchDirectRead(db, operation([], 'workspace_read').input, signal, dispatch)
  await directReadWave.run(new WeakMap(), async () => {
    await Promise.all([read(), read(), assertTurnEvidenceCurrent(db, [operation([ref(1)])])])
    expect(ports.access).toHaveBeenCalledTimes(2)
    ports.access.mockResolvedValueOnce({ memberships: [] })
    await expect(read()).rejects.toThrow('SDK_PRINCIPAL_NOT_AUTHORIZED')
    expect(dispatch).toHaveBeenCalledTimes(2)
  })
})
