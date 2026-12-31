import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runWithDatabaseTenantContext } from '../../../services/DatabaseTenantContext'
import { KnowledgeReadDemand } from '../../../services/read-adapters/knowledgeReadDemand'
import { readSearchOriginals } from '../../../db/operations/knowledgeOriginals'
import { directReadWave } from '../../../services/read-adapters/directReadWave'
import { createKnowledgeSearch } from './knowledgeSearch'
import { readKnowledgePage } from './knowledgePage'

const mocks = vi.hoisted(() => ({ rank: vi.fn(), words: vi.fn(), names: vi.fn(), judge: vi.fn(), vectors: vi.fn(), originals: vi.fn() }))
vi.mock('../../../config/database-query-access', () => ({
  executeReadOnlyDatabaseTransaction: (_db: unknown, run: () => unknown) => run(),
}))
vi.mock('../../../db/operations/knowledgeCandidates', async importOriginal => {
  const { authorizedCandidates } = await importOriginal<typeof import('../../../db/operations/knowledgeCandidates')>()
  return {
    readKnowledgeWords: mocks.words, readOriginalVectors: mocks.originals,
    // Existing continuation fixtures supply the completed selection. Round
    // fixtures provide pointers and exercise the real authorization projection.
    readKnowledgeCandidates: async (...args: unknown[]) => ({ ids: [], ...await mocks.rank(...args) }),
    authorizedCandidates: (result: any, rows: any) => result.candidates ? result : authorizedCandidates(result, rows),
  }
})
vi.mock('../../../db/operations/knowledgeNames', () => ({ readNamePages: mocks.names }))
vi.mock('../../../db/operations/knowledgeOriginals', () => ({ readSearchOriginals: vi.fn() }))
vi.mock('./searchVectors', () => ({ prepareSearchVectors: mocks.vectors }))
vi.mock('./searchJudgments', () => ({ selectSearchEntries: mocks.judge, RIGHTS_MAX_AGE_MS: 60_000 }))
vi.mock('./stepTimings', () => ({
  recordStepTiming: vi.fn(), timeStepAwait: (_key: string, run: () => unknown) => run(),
}))

const question = { user: { tenantId: 'tenant', userId: 'actor', workspace: 'workspace' },
  runId: 'one', question: 'changes', area: 'development', view: 'search' as const, revision: 'same' }
const context = { sourceMessageId: 'message', threadId: 'thread', agentId: 'agent', sessionId: 'session',
  turnId: 'turn', before: [], revalidate: async () => {} }
function open() {
  const demand = new KnowledgeReadDemand(new AbortController())
  demand.open(performance.now() + 10)
  return demand
}
const selection = { ids: ['one'], calls: 2, judged: 1, limitations: [] }

describe('turn-local knowledge continuation isolation', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] })
    mocks.vectors.mockReset().mockResolvedValue({ vectors: [], limitations: [] })
    mocks.words.mockReset().mockResolvedValue([])
    mocks.originals.mockReset().mockResolvedValue(new Map())
    mocks.rank.mockReset().mockResolvedValue({ coverage: { examined: 1 }, candidates: [{ id: 'one' }] })
    mocks.judge.mockReset().mockResolvedValue(selection)
  })
  afterEach(() => { vi.useRealTimers() })

  it('shares only the selection, with separate page positions and no completed work cache', async () => {
    mocks.judge.mockResolvedValue({ ...selection, ids: ['one', 'two', 'three'] })
    mocks.rank.mockResolvedValue({ coverage: { examined: 3 }, candidates: [{ id: 'one' }, { id: 'two' }, { id: 'three' }] })
    const search = createKnowledgeSearch({} as never, context)
    const [a, b] = await Promise.all([search(1)(question, null, open().controller.signal),
      search(2)(question, null, open().controller.signal)])
    if ('status' in a || 'status' in b) throw new Error('Expected two authorized pages')
    expect(a.through).toBe(1)
    expect(b.through).toBe(2)
    expect(a.limitations.join(' ')).toContain('Ranked candidates left for source verification: 2')
    expect(b.limitations.join(' ')).toContain('Ranked candidates left for source verification: 1')
    expect(JSON.parse(a.next!).limitations.join(' ')).not.toContain('Ranked candidates left')
    expect(await search(1)(question, a.next)).toMatchObject({ through: 2, entries: [{ readPath: 'atomic_unit:two' }] })
    expect(await search(2)(question, b.next)).toMatchObject({ through: 3, entries: [{ readPath: 'atomic_unit:three' }] })
    for (const fn of [mocks.rank, mocks.words, mocks.judge, mocks.vectors, mocks.originals]) expect(fn).toHaveBeenCalledOnce()
    expect(mocks.names).not.toHaveBeenCalled()
    await search(1)(question, null, open().controller.signal)
    expect(mocks.judge).toHaveBeenCalledTimes(2)
  })

  it('reuses originals only on the fresh bound first page, rechecking after expiry and on continuation', async () => {
    const ids = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002']
    const originals = new Map(ids.map(id => [id, { id, label: 'chat.source_fact', original: 'private ' + id,
      support: ['ref'], observed: '2026-12-30', recorded: '2026-12-30', disputed: false, origin: { test: true, saraNote: false } }]))
    const input = { ...question, area: 'knowledge' }
    mocks.rank.mockResolvedValue({ coverage: { examined: 2, passages: true }, originals,
      candidates: ids.map(id => ({ id, text: originals.get(id)!.original, vector: null })) })
    mocks.judge.mockResolvedValue({ ...selection, ids })
    const verify = vi.mocked(readSearchOriginals).mockReset().mockResolvedValue(new Map())
    const order = createKnowledgeSearch({} as never, context)(1)
    const page = await readKnowledgePage({} as never, input, order, undefined)
    if (page.status !== 'read' || !page.next) throw new Error('Expected first page and cursor')
    expect(page.entries).toMatchObject([{ original: 'private ' + ids[0], origin: { test: true } }])
    expect(JSON.stringify(page.next)).not.toContain('private')
    expect(verify).not.toHaveBeenCalled()
    const receipt = await order(input, null)
    if ('status' in receipt) throw new Error('Expected first page')
    expect(receipt.fresh?.({ ...input, runId: 'other' })).toBeUndefined()
    expect(runWithDatabaseTenantContext({ tenantId: 'other', userId: 'other' }, () => receipt.fresh?.(input))).toBeUndefined()
    const next = await readKnowledgePage({} as never, input, order, page.next)
    expect(next.entries).toEqual([])
    expect(verify).toHaveBeenLastCalledWith(undefined, expect.objectContaining(input.user), [ids[1]])
    await vi.advanceTimersByTimeAsync(59_999)
    // The source is now withdrawn. Only this first page still has its search-local decision.
    const within = await readKnowledgePage({} as never, input, order, undefined)
    expect(within.entries).toEqual(page.entries)
    expect(verify).toHaveBeenCalledOnce()
    await vi.advanceTimersByTimeAsync(1)
    const expired = await readKnowledgePage({} as never, input, order, undefined)
    expect(expired.entries).toEqual([])
    expect(verify).toHaveBeenLastCalledWith(undefined, expect.objectContaining(input.user), [ids[0]])
    expect(verify).toHaveBeenCalledTimes(2)
  })

  it('does not disclose the original first page after a failed renewal inside the minute', async () => {
    const id = '00000000-0000-4000-8000-000000000001'
    const originals = new Map([[id, { id, label: 'chat.source_fact', original: 'withdrawn', support: ['ref'],
      observed: '2026-12-30', recorded: '2026-12-30', disputed: false }]])
    mocks.rank.mockResolvedValue({ coverage: { examined: 1, passages: true }, originals,
      candidates: [{ id, text: 'withdrawn', vector: null }] })
    vi.mocked(readSearchOriginals).mockReset().mockResolvedValue(null)
    mocks.judge.mockImplementation(async (_, input) => {
      await new Promise(resolve => setTimeout(resolve, 57_000))
      await input.recheck(new AbortController().signal)
      return { ...selection, ids: [id] }
    })
    const page = readKnowledgePage({} as never, { ...question, area: 'knowledge' },
      createKnowledgeSearch({} as never, context)(1), undefined)
    await vi.advanceTimersByTimeAsync(57_000)
    expect(await page).toMatchObject({ status: 'denied', entries: [] })
    expect(readSearchOriginals).toHaveBeenCalledOnce()
  })

  it('continues all 144 selected positions in order without another search or judgment', async () => {
    const ids = Array.from({ length: 144 }, (_, i) => `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`)
    mocks.rank.mockResolvedValue({ coverage: { examined: 144, passages: true },
      candidates: ids.map(id => ({ id, text: id, vector: null })) })
    mocks.judge.mockResolvedValue({ ids, calls: 12, judged: 144, limitations: [] })
    const search = createKnowledgeSearch({} as never, context)
    const seen: string[] = []
    let after: string | null = null
    while (true) {
      const page = await search(8)(question, after, open().controller.signal)
      if ('status' in page) throw new Error('Expected an authorized page')
      seen.push(...page.entries.map(entry => entry.readPath.slice('atomic_unit:'.length)))
      after = page.next
      if (!after) break
    }
    expect(seen).toEqual(ids)
    expect(mocks.words).toHaveBeenCalledOnce()
    expect(mocks.vectors).toHaveBeenCalledOnce()
    expect(mocks.rank).toHaveBeenCalledOnce()
    expect(mocks.judge).toHaveBeenCalledOnce()
  })

  it('looks a name up by words and texts alone, once for two reads of the same names', async () => {
    mocks.names.mockResolvedValue([{ name: 'Marlene Quell', total: 5, ids: ['one', 'two', 'three', 'four', 'closed'], open: [], reaches: null }])
    vi.mocked(readSearchOriginals).mockResolvedValue(new Map(Object.entries({ one: 'Rückruf an Marlene Quell', two: 'Allgemeine Notiz', three: 'MARLENE QUÉLL bestätigt',
      four: 'Marlene Quellenberg' }).map(([id, original]) => [id, { id, original }])) as never)
    const search = createKnowledgeSearch({} as never, context), names = ['Marlene Quell']
    const pages = await Promise.all([search(Infinity, {}, names)(question, null, open().controller.signal),
      search(Infinity, {}, names)({ ...question, question: 'Etwas anderes' }, null, open().controller.signal)])
    for (const page of pages) {
      if ('status' in page) throw new Error('Expected an authorized page')
      expect(page.entries).toEqual([{ readPath: 'atomic_unit:one' }, { readPath: 'atomic_unit:three' }])
      expect(page).toMatchObject({ next: null, examined: 5, sliceComplete: false })
    }
    expect(mocks.names).toHaveBeenCalledOnce()
    for (const unused of [mocks.words, mocks.vectors, mocks.rank, mocks.judge]) expect(unused).not.toHaveBeenCalled()
  })

  it('starts the judgments while the original vectors still load and discloses entries without one', async () => {
    mocks.rank.mockResolvedValue({ coverage: { examined: 2, passages: true }, candidates: [{ id: 'one' }, { id: 'two' }] })
    let loaded!: (vectors: Map<string, number[]>) => void
    mocks.originals.mockImplementation(() => new Promise(resolve => { loaded = resolve }))
    const read = createKnowledgeSearch({} as never, context)(8)
    const settled = vi.fn()
    const page = read(question, null, open().controller.signal)
    void page.then(settled)
    await vi.advanceTimersByTimeAsync(1)
    expect(mocks.judge).toHaveBeenCalledOnce()
    // The page itself still waits: its order depends on the vectors.
    expect(settled).not.toHaveBeenCalled()
    loaded(new Map([['one', [1, 0]]]))
    const result = await page
    if ('status' in result) throw new Error('Expected an authorized page')
    expect(mocks.judge.mock.calls[0]![1].candidates).toMatchObject([{ id: 'one', vector: [1, 0] }, { id: 'two', vector: null }])
    expect(result.limitations).toContain('Some original passages have no semantic match data.')
  })

  it('never turns a failed vector read into a page or an unhandled rejection', async () => {
    const read = createKnowledgeSearch({} as never, context)(8)
    mocks.originals.mockRejectedValue(new Error('vectors unavailable'))
    await expect(read(question, null, open().controller.signal)).rejects.toThrow('vectors unavailable')
    // Rights are withdrawn while the vectors load. The refusal wins; the late failure stays observed.
    let fail!: (error: Error) => void
    mocks.originals.mockImplementation(() => new Promise((_, reject) => { fail = reject }))
    mocks.judge.mockRejectedValue(new Error('SDK_SOURCE_NOT_AUTHORIZED'))
    await expect(read(question, null, open().controller.signal)).resolves.toEqual({ status: 'denied' })
    fail(new Error('late vectors'))
    await vi.advanceTimersByTimeAsync(1)
  })

  it('names the newest search material and counts stored entries that are not searchable yet', async () => {
    const note = async (waiting: number) => {
      mocks.rank.mockResolvedValue({ coverage: { examined: 1, preparedAt: '2026-12-23T14:33:44Z', waiting }, candidates: [{ id: 'one' }] })
      const page = await createKnowledgeSearch({} as never, context)(8)(question, null, open().controller.signal)
      if ('status' in page) throw new Error('Expected an authorized page')
      return page.limitations.join(' ')
    }
    expect(await note(0)).toContain('Newest search material: 2026-12-23 15:33:44 Vienna. No newer stored entry is waiting.')
    expect(await note(3)).toContain('Newer stored entries not searchable yet: 3. Read them with read_mode changes from that time, including development.')
  })

  it('keeps question, actor, workspace, tenant, view, run, scope and revision separate', async () => {
    const read = createKnowledgeSearch({} as never, context)(8)
    const requests = [question, { ...question, question: 'changes?' }, { ...question, revision: 'later' },
      { ...question, view: 'current' as const }, { ...question, area: 'knowledge' }, { ...question, runId: 'other' },
      ...['userId', 'tenantId', 'workspace'].map(k => ({ ...question, user: { ...question.user, [k]: 'other' } }))]
    await Promise.all(requests.map(q => read(q, null, open().controller.signal)))
    expect(mocks.judge).toHaveBeenCalledTimes(requests.length)
  })

  it('lets the later deadline finish while the first caller retains its own paused result', async () => {
    const read = createKnowledgeSearch({} as never, context)(8)
    const a = open(), b = open()
    b.open(performance.now() + 40)
    let finish!: () => void
    mocks.words.mockImplementation(() => new Promise(resolve => { finish = () => resolve([]) }))
    const hydrate = vi.fn()
    const first = read(question, null, a.controller.signal).then(hydrate)
    const second = read(question, null, b.controller.signal)
    await vi.advanceTimersByTimeAsync(11)
    a.pause()
    finish()
    await expect(second).resolves.toMatchObject({ through: 1 })
    expect(hydrate).not.toHaveBeenCalled()
    a.open(performance.now() + 10)
    await first
    expect(hydrate).toHaveBeenCalledOnce()
    expect(mocks.judge).toHaveBeenCalledOnce()
    expect(mocks.words).toHaveBeenCalledOnce()
  })

  it('detaches an aborted owner and aborts the producer only on final cancellation', async () => {
    const read = createKnowledgeSearch({} as never, context)(8)
    const a = open(), b = open()
    let producer!: AbortSignal
    mocks.words.mockImplementation((_tx, scope) => new Promise((_, reject) => {
      producer = scope.signal
      producer.addEventListener('abort', () => reject(producer.reason))
    }))
    const first = read(question, null, a.controller.signal)
    const second = read(question, null, b.controller.signal)
    await vi.advanceTimersByTimeAsync(1)
    a.controller.abort()
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    expect(producer.aborted).toBe(false)
    b.controller.abort()
    await expect(second).rejects.toMatchObject({ name: 'AbortError' })
    expect(producer.aborted).toBe(true)
    expect(mocks.words).toHaveBeenCalledOnce()
  })

  it('lets either of two identical expired reads progress without the other cursor', async () => {
    const read = createKnowledgeSearch({} as never, context)(8)
    const a = open(), b = open()
    const first = read(question, null, a.controller.signal)
    const second = read(question, null, b.controller.signal)
    a.pause()
    b.pause()
    await vi.advanceTimersByTimeAsync(15)
    expect(mocks.words).not.toHaveBeenCalled()
    expect(mocks.vectors).not.toHaveBeenCalled()
    expect(mocks.rank).not.toHaveBeenCalled()
    b.open(performance.now() + 10)
    await expect(second).resolves.toMatchObject({ entries: [{ readPath: 'atomic_unit:one' }] })
    expect(mocks.words).toHaveBeenCalledOnce()
    expect(mocks.vectors).toHaveBeenCalledOnce()
    expect(mocks.rank).toHaveBeenCalledOnce()
    a.controller.abort()
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('does not hydrate a page in a pause even if all sent judgments complete', async () => {
    const demand = open()
    let finish!: () => void
    mocks.judge.mockImplementation(() => new Promise(resolve => { finish = () => resolve(selection) }))
    const read = createKnowledgeSearch({} as never, context)(8)
    const hydrate = vi.fn()
    const page = read(question, null, demand.controller.signal).then(hydrate)
    await vi.advanceTimersByTimeAsync(1)
    demand.pause()
    finish()
    await vi.advanceTimersByTimeAsync(15)
    expect(hydrate).not.toHaveBeenCalled()
    demand.open(performance.now() + 10)
    await page
    expect(hydrate).toHaveBeenCalledOnce()
    expect(mocks.judge).toHaveBeenCalledOnce()
  })
})

describe('round-scoped original checks', () => {
  const ids = { a: ['shared', 'withdrawn', 'a'], b: ['b', 'shared', 'noai'], c: ['deleted', 'c'] }
  const input = (key: keyof typeof ids) => ({ ...question, area: 'knowledge', question: key })
  const visible = new Set<string>()
  const verify = vi.mocked(readSearchOriginals)
  function current(_tx: unknown, _actor: unknown, keys: readonly string[]) {
    return Promise.resolve(new Map(keys.filter(key => visible.has(key)).map(id => [id, { id, original: id }])) as never)
  }
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] })
    visible.clear()
    Object.values(ids).flat().forEach(id => visible.add(id))
    verify.mockReset().mockImplementation(current)
    mocks.vectors.mockReset().mockResolvedValue({ vectors: [], limitations: [] })
    mocks.words.mockReset().mockResolvedValue([])
    mocks.originals.mockReset().mockResolvedValue(new Map())
    mocks.rank.mockReset().mockImplementation(async (_, scope: { question: keyof typeof ids }) => {
      const keys = ids[scope.question]
      return { ids: keys, pointers: keys.map(id => ({ id, passage: true, prepared: true })),
        matches: keys.length, coverage: { examined: keys.length, passages: true, questions: true } }
    })
    mocks.judge.mockReset().mockImplementation(async (_, model) => ({
      ...selection, ids: model.candidates.map((entry: { id: string }) => entry.id),
    }))
  })
  afterEach(() => { vi.useRealTimers() })

  it('checks one union, limits each receipt to its own rows and rechecks changes within the same wave', async () => {
    const search = createKnowledgeSearch({} as never, context)
    const calls = [input('a'), input('b'), input('c')]
    const first = await Promise.all(calls.map(q => search(9)(q, null)))
    expect(verify).toHaveBeenCalledOnce()
    expect(verify.mock.calls[0]![2]).toEqual([...new Set(Object.values(ids).flat())])
    first.forEach((page, i) => {
      if ('status' in page) throw new Error('Missing page')
      expect([...page.fresh!(calls[i]!)!.keys()]).toEqual(Object.values(ids)[i])
    })
    const next = Promise.all(calls.map(q => search(9)(q, null)))
    for (const id of ['withdrawn', 'noai', 'deleted']) visible.delete(id)
    const pages = await next
    expect(verify).toHaveBeenCalledTimes(2)
    expect(pages.map(page => 'entries' in page && page.entries.map(row => row.readPath))).toEqual([
      ['atomic_unit:shared', 'atomic_unit:a'], ['atomic_unit:b', 'atomic_unit:shared'], ['atomic_unit:c'],
    ])
    const page = first[0]!
    if ('status' in page) throw new Error('Missing page')
    await vi.advanceTimersByTimeAsync(59_999)
    expect(page.fresh!(calls[0]!)?.has('withdrawn')).toBe(true)
    await vi.advanceTimersByTimeAsync(1)
    expect(page.fresh!(calls[0]!)).toBeUndefined()
  })

  it('seals a running check and combines all later ready ranks, including a repeated question', async () => {
    const search = createKnowledgeSearch({} as never, context)
    let finish!: () => void
    verify.mockImplementationOnce((...args) => new Promise(resolve => {
      const granted = current(...args)
      finish = () => resolve(granted)
    }))
    const first = search(9)(input('a'), null)
    await vi.advanceTimersByTimeAsync(1)
    expect(verify).toHaveBeenCalledOnce()
    visible.delete('withdrawn')
    const later = Promise.all([search(9)(input('a'), null), search(9)(input('b'), null)])
    await vi.advanceTimersByTimeAsync(1)
    expect(verify).toHaveBeenCalledOnce()
    finish()
    expect(await first).toMatchObject({ through: 3 })
    expect(await later).toMatchObject([{ through: 2 }, { through: 3 }])
    expect(verify).toHaveBeenCalledTimes(2)
    expect(verify.mock.calls[1]![2]).toEqual([...new Set([...ids.a, ...ids.b])])
  })

  it('leaves slow embeddings behind and does not let the first cancellation stop a sibling', async () => {
    const search = createKnowledgeSearch({} as never, context)
    let prepared!: () => void, finish!: () => void
    mocks.vectors.mockImplementationOnce(() => new Promise(resolve => {
      prepared = () => resolve({ vectors: [], limitations: [] })
    }))
    verify.mockImplementationOnce((...args) => new Promise(resolve => { finish = () => resolve(current(...args)) }))
    const slow = search(9)(input('c'), null)
    const cancel = new AbortController()
    const first = search(9)(input('a'), null, cancel.signal)
    const other = search(9)(input('b'), null)
    await vi.advanceTimersByTimeAsync(1)
    expect(verify.mock.calls[0]![2]).toEqual([...new Set([...ids.a, ...ids.b])])
    cancel.abort()
    await expect(first).rejects.toMatchObject({ name: 'AbortError' })
    finish()
    expect(await other).toMatchObject({ through: 3 })
    prepared()
    expect(await slow).toMatchObject({ through: 2 })
    expect(verify).toHaveBeenCalledTimes(2)
  })

  it('fails closed as a group and isolates each subsequent wave, actor, tenant, run and turn', async () => {
    const search = createKnowledgeSearch({} as never, context)
    verify.mockResolvedValueOnce(null)
    expect(await Promise.all([search(9)(input('a'), null), search(9)(input('b'), null)]))
      .toEqual([{ status: 'denied' }, { status: 'denied' }])
    verify.mockRejectedValueOnce(new Error('database closed'))
    const errors = await Promise.allSettled([search(9)(input('a'), null), search(9)(input('b'), null)])
    expect(errors.map(item => item.status)).toEqual(['rejected', 'rejected'])
    expect(mocks.judge).not.toHaveBeenCalled()
    const q = input('a')
    await Promise.all([search(9)(q, null), search(9)({ ...q, runId: 'two' }, null),
      search(9)({ ...q, user: { ...q.user, userId: 'other' } }, null),
      search(9)({ ...q, user: { ...q.user, tenantId: 'other' } }, null),
      directReadWave.run(new WeakMap(), () => search(9)(q, null)), directReadWave.run(new WeakMap(), () => search(9)(q, null)),
      createKnowledgeSearch({} as never, { ...context, turnId: 'new' })(9)(q, null)])
    expect(verify).toHaveBeenCalledTimes(9)
  })
})
