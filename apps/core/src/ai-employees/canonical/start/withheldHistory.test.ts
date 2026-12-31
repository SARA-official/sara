import { beforeEach, expect, it, vi } from 'vitest'
import { getDatabaseTenantContext, runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { withheldHistoryAnswers } from './previousEvidence'
import { collectingSourceDeleted, collectHistoryProof } from './previousMarks'

const access = vi.hoisted(() => ({ receipts: vi.fn(), originals: vi.fn(), contents: vi.fn(), named: vi.fn() }))
vi.mock('./previousRecords', async original => ({ ...await original<object>(), recordContentsOf: access.contents }))
const sync = vi.hoisted(() => ({ gone: new Map<string, string>() }))
vi.mock('./previousGone', () => ({ goneSources: async (_db: unknown, _key: unknown, refs: string[]) => new Map(refs.flatMap(ref => sync.gone.has(ref) ? [[ref, sync.gone.get(ref)!]] : [])), goneSaid: () => undefined }))
vi.mock('./previousPlaces', async original => ({ ...await original<object>(), readablePlaces: vi.fn() }))
vi.mock('../../../db/operations/chatRecordRights', () => ({ readNameableRecords: access.named }))
vi.mock('../../../db/operations/chatReadReceipts', () => ({ historyAnswerReceipts: access.receipts }))
vi.mock('../../../db/operations/developmentEvidence', () => ({ readDevelopmentEvidence: vi.fn() }))
vi.mock('../../../db/operations/knowledgeOriginals', () => ({ readSearchOriginals: access.originals }))
vi.mock('../../../db/repositories/atomicUnitContext', () => {
  const rows = (found: { id: string }[]) => {
    const query = {
      select: () => query, where: () => query,
      orderBy(column: string) {
        expect(column).toBe('message.id')
        found.sort((a, b) => a.id.localeCompare(b.id))
        return query
      },
      execute: async () => found,
    }
    return query
  }
  const id = (n: number) => `11111111-2222-4333-8444-${String(n).padStart(12, '0')}`, all = Array.from({ length: 20 }, (_, n) => n)
  return { readableChatMemoryThreads: () => rows(all.map(n => ({ id: id(100 + n), title: 'Chat' }))),
    readableChatMemoryMessages: () => rows(all.map(n => ({ id: id(n), thread_id: id(100 + n), role: 'assistant', content: 'x' }))) }
})
vi.mock('../../../config/database-query-access', () => ({ executeReadOnlyDatabaseTransaction: vi.fn() }))
vi.mock('../../../services/atomic-units/AtomicUnitStoreDomain', () => ({ TENANT_WORKSPACE_KEY: 'workspace' }))
vi.mock('../../../services/read-adapters/developmentOwner', () => ({ isDevelopmentOwner: () => false }))

const uuid = (n: number) => `11111111-2222-4333-8444-${String(n).padStart(12, '0')}`
const db = { executeTakeFirst: vi.fn(), selectFrom() { return this }, select() { return this }, where() { return this }, execute: vi.fn() }
const cites = (ref: string) => ({ ref, area: 'knowledge', title: 'Entry', cited: true, partial: false })
const answer = (n: number, receipts: object[], valid = true) => ({ answer: uuid(n), thread: uuid(100 + n), session: uuid(200 + n), turn: uuid(300 + n),
  agent: 'agent', question: uuid(400 + n), valid, receipts })
const withheld = async (...answers: ReturnType<typeof answer>[]) => {
  access.receipts.mockResolvedValue(answers)
  return [...(await withheldHistoryAnswers(db as never, 'tenant', 'actor', answers.map(row => row.answer))).keys()].sort()
}

beforeEach(() => {
  vi.resetAllMocks()
  sync.gone.clear()
  db.execute.mockResolvedValue([])
  access.contents.mockImplementation(async (_db: unknown, _tenant: string, answers: unknown[]) => answers.map(() => new Map()))
  // Entry 1 can be read, entry 2 can not.
  access.originals.mockResolvedValue(new Map([[uuid(1), { original: 'Text', support: ['proof'], observed: '2026-12-29T18:00:00Z' }]]))
})

it('judges answers of several chats in one check and withholds only the one whose source is lost', async () => {
  expect(await withheld(answer(11, [cites('atomic_unit:' + uuid(1))]), answer(12, [cites('atomic_unit:' + uuid(1)), cites('atomic_unit:' + uuid(2))]),
    answer(13, [cites('atomic_unit:' + uuid(1))]), answer(14, []), answer(15, [], false))).toEqual([uuid(12), uuid(15)])
  expect(access.originals).toHaveBeenCalledTimes(1)
  expect(access.originals.mock.calls[0]![2]).toEqual([uuid(1), uuid(2)])
})

it('keeps two observations of one record apart, so that each answer falls with what stood in its own', async () => {
  const task = 'task:' + uuid(3)
  access.contents.mockResolvedValue([new Map([[task, { receipt: uuid(500), inside: ['atomic_unit:' + uuid(2)] }]]), new Map([[task, { receipt: uuid(501), inside: [] }]])])
  access.named.mockResolvedValue(new Map([[task, undefined]]))
  expect(await withheld(answer(11, [cites(task)]), answer(12, [cites(task)]))).toEqual([uuid(11)])
  expect((await withheldHistoryAnswers(db as never, 'tenant', 'actor', [uuid(11), uuid(12)])).get(uuid(11))).toEqual([task])
})

it('reads an answer that another one quotes once, and lets the quoting one fall with it, also over two steps', async () => {
  const quotes = (n: number) => ({ ...cites('chat_thread:' + uuid(100 + n)), transcript: [{ ref: 'chat_message:' + uuid(n), role: 'assistant', content: 'x' }] })
  const stored = new Map([answer(11, [cites('atomic_unit:' + uuid(1)), quotes(12)]), answer(12, [quotes(13)]), answer(13, [cites('atomic_unit:' + uuid(2))]),
    answer(14, [cites('atomic_unit:' + uuid(1))]), answer(15, [quotes(16)]), answer(16, [quotes(15)])].map(row => [row.answer, row]))
  access.receipts.mockImplementation(async (_db: unknown, _tenant: string, _actor: string, ids: string[]) => ids.flatMap(id => stored.get(id) ?? []))
  const ids = [11, 14, 15].map(uuid)
  // 11 rests on 12, that on 13, and the source of 13 is lost. 15 and 16 only quote each other.
  const hidden = await withheldHistoryAnswers(db as never, 'tenant', 'actor', ids)
  expect([...hidden.keys()].sort()).toEqual([uuid(11), uuid(15)])
  // Each names the original of its own that stays closed: here the one that quotes a withheld answer.
  expect([hidden.get(uuid(11)), hidden.get(uuid(15))]).toEqual([['chat_thread:' + uuid(112)], ['chat_thread:' + uuid(116)]])
  expect(access.receipts.mock.calls.map(call => call[3])).toEqual([ids, [12, 16].map(uuid), [uuid(13)]])
  expect(access.originals).toHaveBeenCalledTimes(1)
})

it('asks every gate as often for thirty answers as for one', async () => {
  const count = () => [access.receipts, access.contents, access.originals, access.named, db.execute].map(gate => gate.mock.calls.length)
  const task = (n: number) => 'task:' + uuid(1000 + n)
  access.named.mockImplementation(async (_db: unknown, _key: unknown, refs: string[]) => new Map(refs.map(ref => [ref, undefined])))
  access.contents.mockImplementation(async (_db: unknown, _tenant: string, answers: { stored: { ref: string }[] }[]) =>
    answers.map(({ stored }) => new Map(stored.filter(row => row.ref.startsWith('task:')).map(row => [row.ref, { receipt: uuid(500), inside: [] }]))))
  const some = (n: number) => answer(20 + n, [cites('atomic_unit:' + uuid(1)), cites(task(n % 7))])
  expect(await withheld(some(0))).toEqual([])
  const one = count()
  vi.clearAllMocks()
  expect(await withheld(...Array.from({ length: 30 }, (_, n) => some(n)))).toEqual([])
  expect(count()).toEqual(one)
})

it.each(['user', 'admin'])('checks cited knowledge as its %s reader and leaves NoAI closed', async role => {
  db.executeTakeFirst.mockResolvedValue({ role })
  db.execute.mockResolvedValue([{ object_type: 'atomic_unit', object_id: uuid(2) }])
  access.originals.mockImplementation(async (_db, _actor, ids) => {
    expect(getDatabaseTenantContext()).toMatchObject({ tenantId: 'tenant', userId: 'actor', tenantRole: role, isPlatformAdmin: false })
    expect(ids).toEqual([uuid(1)])
    return new Map([[uuid(1), { original: 'Text', support: ['proof'], observed: '2026-12-29T18:00:00Z' }]])
  })
  await runWithDatabaseTenantContext({ tenantId: 'tenant', userId: 'actor', tenantRole: 'worker', isPlatformAdmin: false }, async () => {
    expect(await withheld(answer(11, [cites('atomic_unit:' + uuid(1))]), answer(12, [cites('atomic_unit:' + uuid(2))])))
      .toEqual([uuid(12)])
    expect(getDatabaseTenantContext()?.tenantRole).toBe('worker')
  })
})

// Decision of the decided 30.12.2026. Which deletions count is the database's answer (previousGone.integration.test.ts).
it('shows and marks an answer whose source the sync deleted, also beside a living one, and keeps every other loss closed', async () => {
  const lost = 'atomic_unit:' + uuid(2), other = 'atomic_unit:' + uuid(4)
  sync.gone.set(lost, 'deleted')
  const answers = [answer(11, [cites('atomic_unit:' + uuid(1)), cites(lost)]), answer(12, [cites('atomic_unit:' + uuid(1))]),
    // Deleted in SARA, unknown origin or closed to AI: nothing says the sync deleted it.
    answer(13, [cites(other)]), answer(14, [cites(lost), cites(other)])]
  access.receipts.mockResolvedValue(answers)
  const checked = await collectingSourceDeleted(() => withheldHistoryAnswers(db as never, 'tenant', 'actor', answers.map(row => row.answer)))
  expect([...checked.value.keys()].sort()).toEqual([uuid(13), uuid(14)])
  expect([...checked.sourceDeleted]).toEqual([uuid(11)])
})

it('reuses the traversal only for this disclosure and keeps the previous answer out of its own proof', async () => {
  const quote = { ...cites('chat_thread:' + uuid(112)), transcript: [{ ref: 'chat_message:' + uuid(12), role: 'assistant', content: 'x' }] }
  access.receipts.mockResolvedValue([answer(11, [quote]), answer(12, [cites('atomic_unit:' + uuid(1))]), answer(13, [], false)])
  const check = () => withheldHistoryAnswers(db as never, 'tenant', 'actor', [11, 12, 13].map(uuid))
  const { proof } = await collectHistoryProof(check)
  expect(proof!.closedFor(new Set())).toEqual(new Set([uuid(13)]))
  expect(proof!.closedFor(new Set([uuid(12)]))).toEqual(new Set([11, 12, 13].map(uuid)))
  expect(proof!.closedFor(new Set([uuid(11)]))).toEqual(new Set([11, 13].map(uuid)))
  expect(access.originals).toHaveBeenCalledOnce()
  access.originals.mockResolvedValue(new Map())
  const fresh = await collectHistoryProof(check)
  expect(fresh.proof!.closedFor(new Set())).toEqual(new Set([11, 12, 13].map(uuid)))
  expect(access.originals).toHaveBeenCalledTimes(2)
})
