import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { buildReadAdapterResult, runReadAdapterWithDeadline,
  type ReadAdapterDeadlineRead } from '../../../services/read-adapters/ReadAdapter'
import { selectSearchEntries } from './searchJudgments'
import { KnowledgeReadDemand } from '../../../services/read-adapters/knowledgeReadDemand'

const mocks = vi.hoisted(() => ({ send: vi.fn(), profile: vi.fn() }))
vi.mock('./searchVectors', () => ({ assertSearchActor: vi.fn() }))
vi.mock('../../../ai-runtime/workloads/catalog', () => ({ getAIWorkloadDefinition: () => ({ key: 'chat.tool_intent_normalizer' }) }))
vi.mock('../../../ai-runtime/gateway/AIModelGateway', () => ({
  AIModelGateway: class { evaluateNativeIntent = mocks.send },
}))
vi.mock('../../../ai-runtime/profiles/RuntimeProfileResolver', () => ({
  RuntimeProfileResolver: class { resolveOptional = mocks.profile },
}))
vi.mock('./serverEnvelopeNeutralization', () => ({ neutralizeServerEnvelopes: (text: string) => ({ text }) }))

const candidates = Array.from({ length: 144 }, (_, i) => ({ id: String(i), text: 'Original ' + i, vector: null }))
const emptyResult = buildReadAdapterResult<{ id: string }>({
  records: [], sourceRefs: [], examinedCount: 0, hasMore: false, predicateExhausted: false,
  negativeClaimsAllowed: false, authority: { entity: 'atomic_unit', source_of_truth: 'atomic_unit',
    tenant_scoped: true, read_path: 'canonical_domain_service' },
  queryShape: 'knowledge.deadline_unserved', answerContract: 'fact',
})
function setup(beforeRanking: Promise<void> = Promise.resolve(), entries = candidates) {
  let pending: ReadAdapterDeadlineRead<{ id: string }> | undefined
  const recheck = vi.fn(async () => new Set(candidates.map(entry => entry.id)))
  const read = vi.fn(async (signal: AbortSignal) => {
    await beforeRanking
    const result = await selectSearchEntries({} as never, {
      candidates: entries, signal, tenantId: 'tenant', userId: 'actor', question: 'changes', recheck,
    })
    return { ...emptyResult, records: result.ids.map(id => ({ id })) }
  })
  const run = (signal?: AbortSignal) => runReadAdapterWithDeadline({ read, emptyResult, signal, timeoutMs: 15,
    continuation: { token: 'same-turn', pending, retain: work => { pending = work } } })
  return { run, read, recheck, retained: () => pending! }
}

function complete(batch: any, neededFor: (entry: string) => number = () => 1) {
  batch.signal.throwIfAborted()
  batch.before_transport()
  batch.on_transport_started()
  return { status: 'completed', answers: Object.fromEntries(Object.keys(batch.questions).map(key =>
    [key, { type: 'choice', probabilities: { needed: neededFor(batch.state.entries[key]), helpful: 0,
      unrelated: 1 - neededFor(batch.state.entries[key]) } }])) }
}
async function respond(batch: any, neededFor: (entry: string) => number = () => 1) {
  batch.signal?.throwIfAborted()
  batch.on_transport_started()
  const result={status:'completed',answers:Object.fromEntries(Object.keys(batch.questions).map(key=>{
    const needed=neededFor(batch.state.entries[key])
    return [key,{type:'choice',probabilities:{needed,helpful:0,unrelated:1-needed}}]
  }))}
  await batch.on_judgment_ready(result)
  return result
}

describe('Jev dispatch follows the retained authorized read', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] })
    mocks.profile.mockReset().mockResolvedValue({ profile: {}, capability: { protocol: 'typesafe_systemone' } })
    mocks.send.mockReset().mockImplementation(async batch => complete(batch))
  })
  afterEach(() => { vi.useRealTimers() })

  it('keeps the existing first 40 in place and makes every positive candidate reachable', async () => {
    mocks.send.mockImplementation(async batch => respond(batch))
    const entries = Array.from({ length: 144 }, (_, i) => ({
      id: `00000000-0000-4000-8000-${String(i + 1).padStart(12, '0')}`,
      text: 'Original ' + i,
      vector: i === 0 || i === 40 || i === 41 ? [1, 0] : null,
    }))
    const result = await selectSearchEntries({} as never, {
      candidates: entries, signal:new AbortController().signal, tenantId: 'tenant', userId: 'actor', question: 'changes',
      recheck: async () => new Set(entries.map(entry => entry.id)),
    })
    expect(result.ids.slice(0, 40)).toEqual(entries.slice(0, 40).map(entry => entry.id))
    expect(result.ids).toHaveLength(144)
    expect(result.ids.slice(40)).toHaveLength(104)
    expect(result.ids.at(-1)).toBe(entries[41]!.id)
    expect(mocks.send).toHaveBeenCalledTimes(12)
  })

  it('retains the 40-entry prefix and continues the 88 entries strictly above the relevance threshold', async () => {
    const entries = Array.from({ length: 144 }, (_, i) => ({ id: 'entry-' + String(i + 1).padStart(3, '0'),
      text: 'entry-' + String(i + 1).padStart(3, '0'), vector: null }))
    mocks.send.mockImplementation(async batch => {
      return respond(batch, selected => {
        const index=Number(selected.slice(-3))
        return index<=88?0.8:index===89?0.5:0.2
      })
    })
    const result=await selectSearchEntries({} as never,{candidates:entries,tenantId:'tenant',userId:'actor',
      signal:new AbortController().signal,question:'changes',recheck:async()=>new Set(entries.map(entry=>entry.id))})
    expect(mocks.send).toHaveBeenCalledTimes(12)
    expect(result).toMatchObject({calls:12,judged:144,limitations:[]})
    expect(result.ids).toEqual(entries.slice(0,88).map(entry=>entry.id))
    expect(result.ids.slice(0,40)).toEqual(entries.slice(0,40).map(entry=>entry.id))
    expect(mocks.send).toHaveBeenCalledTimes(12)
  })

  it('keeps the full authorized retrieval order when relevance is unavailable', async () => {
    mocks.profile.mockResolvedValueOnce({ profile: undefined, capability: { protocol: 'typesafe_systemone' } })
    const entries = Array.from({ length: 144 }, (_, i) => ({ ...candidates[i]!, id: 'entry-' + i }))
    const result = await selectSearchEntries({} as never, {
      candidates: entries, tenantId: 'tenant', userId: 'actor', question: 'changes',
      recheck: async () => new Set(entries.map(entry => entry.id)),
    })
    expect(result.ids).toEqual(entries.map(entry => entry.id))
    expect(result.limitations).toContain('Relevance was unavailable. Entries follow the retrieval order.')
    expect(mocks.send).not.toHaveBeenCalled()
  })

  it('suspends a shared queue only when both readers pause and resumes on either scope', async () => {
    const a = new KnowledgeReadDemand(new AbortController())
    const b = new KnowledgeReadDemand(new AbortController())
    a.open(performance.now() + 10)
    b.open(performance.now() + 20)
    const recheck = vi.fn(async () => new Set(['1', '2']))
    const send = vi.fn()
    let cancelled = 0
    mocks.send.mockImplementation(batch => new Promise((_, reject) => {
      batch.signal.addEventListener('abort', () => { cancelled++; reject(batch.signal.reason) })
    }))
    const shared = KnowledgeReadDemand.share(signal => selectSearchEntries({} as never, {
      signal, candidates: candidates.slice(0, 3), tenantId: 'tenant', userId: 'actor', question: 'changes', recheck,
    }))
    const first = shared.join(a.controller.signal)
    const second = shared.join(b.controller.signal)
    await vi.advanceTimersByTimeAsync(10)
    a.pause()
    expect(mocks.send).toHaveBeenCalledTimes(2)
    expect(cancelled).toBe(0)
    await vi.advanceTimersByTimeAsync(10)
    b.pause()
    expect(cancelled).toBe(2)
    mocks.send.mockImplementation(async batch => {
      send(Object.values(batch.state.entries))
      return complete(batch)
    })
    await vi.advanceTimersByTimeAsync(10)
    expect(send).not.toHaveBeenCalled()
    a.open(performance.now() + 10)
    const result = await first
    expect(result.ids).toEqual(['1', '2'])
    expect(await second).toEqual(result)
    expect(recheck).toHaveBeenCalledOnce()
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls.flat(2)).not.toContain('Original 0')
  })

  it('does not start any of the twelve requests for a late unresumed search', async () => {
    let finish!: () => void
    const r = setup(new Promise<void>(resolve => { finish = resolve }), candidates.slice(0, 132))
    const page = r.run()
    await vi.advanceTimersByTimeAsync(16)
    expect(await page).toMatchObject({ records: [], meta: { continuation: { token: 'same-turn' },
      coverage: { status: 'unknown', negative_claims_allowed: false } } })
    finish()
    await vi.advanceTimersByTimeAsync(10)
    expect(mocks.profile).not.toHaveBeenCalled()
    expect(mocks.send).not.toHaveBeenCalled()
    r.retained().demand!.controller.abort()
    await expect(r.retained().result).rejects.toMatchObject({ name: 'AbortError' })
  })

  it('retains the first eight batches, cancels four still queued and starts only those on resume', async () => {
    const sent: string[][] = []
    let slots = 8
    mocks.send.mockImplementation(async batch => {
      if (!slots) return new Promise((_, reject) => batch.signal.addEventListener('abort', () => reject(batch.signal.reason)))
      slots--
      sent.push(Object.values(batch.state.entries))
      return complete(batch)
    })
    const r = setup()
    const first = r.run()
    await vi.advanceTimersByTimeAsync(16)
    await first
    expect(sent).toHaveLength(8)
    expect(mocks.send).toHaveBeenCalledTimes(12)
    slots = 4
    r.recheck.mockResolvedValue(new Set(candidates.slice(1).map(entry => entry.id)))
    const result = await r.run()
    expect(r.recheck).toHaveBeenCalledTimes(1)
    expect(r.read).toHaveBeenCalledTimes(1)
    expect(sent).toHaveLength(12)
    expect(new Set(sent.map(items => items.join(','))).size).toBe(12)
    expect(sent.slice(8).flat()).not.toContain('Original 0')
    expect(result.records[0]).toEqual({ id: '1' })
    expect(result.records).toHaveLength(143)
  })

  it('finishes on the stored judgments while their cost is still being settled', async () => {
    mocks.send.mockImplementation(async batch => {
      const result = complete(batch)
      await batch.on_judgment_ready(result)
      return new Promise(() => {})
    })
    const page = await setup().run()
    expect(page.records).toHaveLength(144)
    expect(mocks.send).toHaveBeenCalledTimes(12)
  })

  it.each(['settled', 'settlement failed', 'stopped while settling'])('counts a stored judgment exactly once (%s)', async mode => {
    const demand = new KnowledgeReadDemand(new AbortController())
    demand.open(performance.now() + 1000)
    let settle!: () => void
    const settling = new Promise<void>(resolve => { settle = resolve })
    mocks.send.mockImplementation(async batch => {
      const result = complete(batch)
      await batch.on_judgment_ready(result)
      await settling
      if (mode !== 'settled') throw new Error('settlement failed')
      return result
    })
    const result = await selectSearchEntries({} as never, { candidates: candidates.slice(0, 48), signal: demand.controller.signal,
      tenantId: 'tenant', userId: 'actor', question: 'changes', recheck: async () => new Set(candidates.map(entry => entry.id)) })
    // Two passes over 48 entries. A second count would exceed two ratings per entry and report a gap.
    expect(result).toMatchObject({ judged: 48, calls: 4, limitations: [] })
    if (mode === 'stopped while settling') demand.controller.abort()
    settle()
    await vi.advanceTimersByTimeAsync(5)
    expect(mocks.send).toHaveBeenCalledTimes(4)
  })

  it('does not count a judgment whose outcome could not be stored', async () => {
    let failed = false
    mocks.send.mockImplementation(async batch => {
      const result = complete(batch)
      if (!failed) { failed = true; throw new Error('outcome not stored') }
      await batch.on_judgment_ready(result)
      return result
    })
    const demand = new KnowledgeReadDemand(new AbortController())
    demand.open(performance.now() + 1000)
    const result = await selectSearchEntries({} as never, { candidates: candidates.slice(0, 24), signal: demand.controller.signal,
      tenantId: 'tenant', userId: 'actor', question: 'changes', recheck: async () => new Set(candidates.map(entry => entry.id)) })
    expect(result).toMatchObject({ judged: 24, calls: 2 })
    expect(result.limitations).toEqual(['Some entries could not be assessed in both relevance passes.'])
  })

  it('keeps already sent batches running and does not send them again on resume', async () => {
    let finish!: () => void
    const wait = new Promise<void>(resolve => { finish = resolve })
    mocks.send.mockImplementation(async batch => {
      const result = complete(batch)
      await wait
      batch.signal.throwIfAborted()
      return result
    })
    const r = setup()
    const first = r.run()
    await vi.advanceTimersByTimeAsync(16)
    await first
    finish()
    const page = await r.run()
    expect(page.records).toHaveLength(144)
    expect(mocks.send).toHaveBeenCalledTimes(12)
    expect(r.read).toHaveBeenCalledTimes(1)
  })

  it.each(['resume', 'revoke', 'abort'])('retains only the retry blocked before transport (%s)', async mode => {
    let finish!: () => void
    const wait = new Promise<void>(resolve => { finish = resolve })
    const sent: string[][] = []
    let late = 0
    mocks.send.mockImplementationOnce(async batch => {
      batch.before_transport()
      batch.on_transport_started()
      sent.push(Object.values(batch.state.entries))
      await wait
      batch.before_transport()
      late++
      return complete(batch)
    }).mockImplementation(async batch => {
      const result = complete(batch)
      sent.push(Object.values(batch.state.entries))
      return result
    })
    const r = setup()
    const first = r.run()
    await vi.advanceTimersByTimeAsync(16)
    await first
    expect(sent).toHaveLength(12)
    finish()
    await vi.advanceTimersByTimeAsync(5)
    expect(late).toBe(0)
    expect(sent).toHaveLength(12)
    if (mode === 'abort') {
      r.retained().demand!.controller.abort()
      await expect(r.retained().result).rejects.toMatchObject({ name: 'AbortError' })
    } else if (mode === 'revoke') {
      r.recheck.mockResolvedValue(new Set())
      await expect(r.run()).rejects.toThrow('SDK_SOURCE_NOT_AUTHORIZED')
    } else {
      r.recheck.mockResolvedValue(new Set(candidates.slice(1).map(entry => entry.id)))
      const page = await r.run()
      expect(r.recheck).toHaveBeenCalledOnce()
      expect(sent).toHaveLength(13)
      expect(sent[12]).toEqual(sent[0]!.filter(text => text !== 'Original 0'))
      expect(page.records[0]).toEqual({ id: '1' })
    }
    expect(sent).toHaveLength(mode === 'resume' ? 13 : 12)
    expect(late).toBe(0)
  })

  it.each(['resolve', 'reject'])('ignores a stale permission check on a second resume (%s)', async mode => {
    const r = setup(undefined, candidates.slice(0, 3))
    const sent: string[][] = []
    let settleOld!: () => void
    let releaseSecond!: () => void
    r.recheck.mockImplementationOnce(() => new Promise<Set<string>>((resolve, reject) => {
      settleOld = () => mode === 'resolve' ? resolve(new Set(['0', '1', '2'])) : reject(new Error('old window'))
    })).mockResolvedValue(new Set(['1', '2']))
    mocks.send.mockImplementationOnce(batch => new Promise((_, reject) => {
      batch.signal.addEventListener('abort', () => reject(batch.signal.reason))
    })).mockImplementationOnce(batch => new Promise((_, reject) => {
      releaseSecond = () => reject(batch.signal.reason)
    })).mockImplementation(async batch => {
      sent.push(Object.values(batch.state.entries))
      return complete(batch)
    })
    const first = r.run()
    await vi.advanceTimersByTimeAsync(16)
    await first
    const next = r.run()
    await vi.advanceTimersByTimeAsync(16)
    await next
    expect(r.recheck).toHaveBeenCalledOnce()
    const last = r.run()
    releaseSecond()
    await vi.advanceTimersByTimeAsync(1)
    expect(r.recheck).toHaveBeenCalledTimes(2)
    settleOld()
    const result = await last
    expect(sent).toHaveLength(2)
    expect(sent.flat()).not.toContain('Original 0')
    expect(result.records).toEqual([{ id: '1' }, { id: '2' }])
  })

  // A direct read keeps waiting past its window. `prepare` is the bookkeeping before a request may leave.
  function waiting(prepare: number, options: { check?: number; authorizedAt?: () => number; refuse?: () => Error | undefined } = {}) {
    let revoked: string[] = []
    const sent: string[][] = [], ages: number[] = []
    let checkedAt = 0
    const stopped: AbortSignal[] = []
    const recheck = vi.fn(async (stop: AbortSignal) => {
      stopped.push(stop)
      const startedAt = performance.now()
      const ids = new Set(candidates.map(entry => entry.id).filter(id => !revoked.includes(id)))
      await new Promise(resolve => setTimeout(resolve, options.check ?? 100))
      const refusal = options.refuse?.()
      if (refusal) throw refusal
      checkedAt = startedAt
      return ids
    })
    mocks.send.mockImplementation(async batch => {
      await new Promise(resolve => setTimeout(resolve, prepare))
      await batch.before_send()
      const result = complete(batch)
      ages.push(performance.now() - checkedAt)
      sent.push(Object.values(batch.state.entries))
      return result
    })
    const run = () => {
      checkedAt = performance.now()
      return runReadAdapterWithDeadline({ emptyResult, timeoutMs: 15_000, waitWhileProgressMs: 60_000,
        continuation: { token: 'same-turn', retain: () => {} },
        read: async signal => {
          const result = await selectSearchEntries({} as never, { candidates, signal, tenantId: 'tenant', userId: 'actor',
            question: 'changes', recheck, authorizedAt: options.authorizedAt?.() ?? performance.now() })
          return { ...emptyResult, records: result.ids.map(id => ({ id })), meta: { ...emptyResult.meta, limitations: result.limitations } }
        } })
    }
    return { run, recheck, stopped, sent, ages, revoke: (id: string) => { revoked = [id] } }
  }

  it('prepares every request once while the caller keeps waiting past the read window', async () => {
    const r = waiting(20_000, { authorizedAt: () => performance.now() - 40_000 })
    const page = r.run()
    await vi.advanceTimersByTimeAsync(40_000)
    expect((await page).records).toHaveLength(144)
    expect(mocks.send).toHaveBeenCalledTimes(12)
    expect(r.sent).toHaveLength(12)
    // The first ready request checks once for all twelve after the 20 s preparation.
    expect(Math.max(...r.ages)).toBeLessThan(15_000)
    expect(r.recheck).toHaveBeenCalledOnce()
  })

  it.each(['excluded from AI use', 'deleted'])('never sends an original whose source is %s while the search runs', async () => {
    const r = waiting(20_000, { authorizedAt: () => performance.now() - 40_000 })
    const page = r.run()
    await vi.advanceTimersByTimeAsync(5_000)
    r.revoke('0')
    await vi.advanceTimersByTimeAsync(60_000)
    const result = await page
    expect(r.sent.flat()).not.toContain('Original 0')
    expect(result.records.map(row => row.id)).not.toContain('0')
    expect(result.meta.limitations).toContain('Some original sources changed or became unavailable.')
    // Only the two batches that held the entry are prepared again.
    expect(mocks.send).toHaveBeenCalledTimes(14)
    expect(r.sent).toHaveLength(12)
  })

  it.each(['SDK_SOURCE_NOT_AUTHORIZED', 'Connection terminated unexpectedly'])(
    'sends nothing after a renewal failed with %s in the safety margin', async reason => {
      const r = waiting(14_000, { authorizedAt: () => performance.now() - 43_000, refuse: () => new Error(reason) })
      const page = r.run().catch(error => error)
      await vi.advanceTimersByTimeAsync(13_900)
      // Nothing is sent or rechecked during preparation.
      expect(r.recheck).not.toHaveBeenCalled()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(await page).toMatchObject({ message: reason })
      expect(r.sent).toHaveLength(0)
      expect(r.recheck).toHaveBeenCalledOnce()
    })

  it.each([1_000, 8_000, 11_000, 12_500, 14_749, 56_749])('uses the original check through transport when finding candidates took %i ms', async found => {
    const r = waiting(250, { authorizedAt: () => performance.now() - found })
    const page = r.run()
    await vi.advanceTimersByTimeAsync(20_000)
    expect((await page).records).toHaveLength(144)
    expect(r.recheck).not.toHaveBeenCalled()
    expect(r.sent).toHaveLength(12)
    expect(mocks.send).toHaveBeenCalledTimes(12)
  })

  it.each([8_000, 10_000])('renews in time when the first check already took %i ms', async check => {
    const r = waiting(16_000, { check, authorizedAt: () => performance.now() - 40_000 - check })
    const page = r.run()
    await vi.advanceTimersByTimeAsync(90_000)
    expect((await page).records).toHaveLength(144)
    expect(mocks.send).toHaveBeenCalledTimes(12)
    expect(Math.max(...r.ages)).toBeLessThan(15_000)
  })

  it('assesses a program read whose check takes 13 of the 15 s', async () => {
    let checks = 0
    const recheck = async () => { checks++; await new Promise(resolve => setTimeout(resolve, 13_000)); return new Set(candidates.map(entry => entry.id)) }
    mocks.send.mockImplementation(async batch => { await new Promise(resolve => setTimeout(resolve, 250)); return complete(batch) })
    let pending: ReadAdapterDeadlineRead<{ id: string }> | undefined
    const run = () => runReadAdapterWithDeadline({ emptyResult, timeoutMs: 15_000,
      continuation: { token: 'same-turn', pending, retain: work => { pending = work } },
      read: async signal => {
        const authorizedAt = performance.now()
        await new Promise(resolve => setTimeout(resolve, 15_500))
        const result = await selectSearchEntries({} as never, { candidates, signal, tenantId: 'tenant', userId: 'actor',
          question: 'changes', recheck, authorizedAt })
        return { ...emptyResult, records: result.ids.map(id => ({ id })) }
      } })
    const first = run()
    await vi.advanceTimersByTimeAsync(15_000)
    expect((await first).records).toHaveLength(0)
    const second = run()
    await vi.advanceTimersByTimeAsync(15_000)
    expect((await second).records).toHaveLength(144)
    // The resumed window shares one check.
    expect(checks).toBe(1)
    expect(mocks.send).toHaveBeenCalledTimes(12)
  })

  it('shares one late check across all prepared requests and starts none after the result', async () => {
    // Requests are ready at 13 s. Check once then, before any of them leaves.
    const r = waiting(13_000, { check: 5_000, authorizedAt: () => performance.now() - 44_000 })
    const page = r.run()
    await vi.advanceTimersByTimeAsync(12_900)
    expect(r.recheck).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(100)
    expect(r.recheck).toHaveBeenCalledOnce()
    expect(r.stopped[0]!.aborted).toBe(false)
    expect(r.sent).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(5_000)
    expect((await page).records).toHaveLength(144)
    expect(r.stopped[0]!.aborted).toBe(true)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(r.recheck).toHaveBeenCalledOnce()
    expect(mocks.send).toHaveBeenCalledTimes(12)
  })

  it.each([56_750, 59_749, 59_750, 61_000])('renews rights of %i ms once after preparation', async found => {
    const r = waiting(250, { check: 1_000, authorizedAt: () => performance.now() - found })
    const page = r.run()
    await vi.advanceTimersByTimeAsync(20_000)
    expect((await page).records).toHaveLength(144)
    expect(r.recheck).toHaveBeenCalledOnce()
    expect(mocks.send).toHaveBeenCalledTimes(12)
  })

  it.each([2_000, 5_000, 7_000])('renews early enough when a check takes %i ms', async check => {
    const r = waiting(20_000, { check, authorizedAt: () => performance.now() - 40_000 - check })
    const page = r.run()
    await vi.advanceTimersByTimeAsync(60_000)
    expect((await page).records).toHaveLength(144)
    // No finished request was refused and prepared again.
    expect(mocks.send).toHaveBeenCalledTimes(12)
    expect(Math.max(...r.ages)).toBeLessThan(15_000)
  })

  it.each([57_000, 59_999])('shares a %i ms renewal with the other direction arriving just after it finishes', async check => {
    const demand = new KnowledgeReadDemand(new AbortController())
    demand.open(Infinity)
    const recheck = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, check))
      return new Set(['0'])
    })
    let startOther!: () => void
    const ready = new Promise<void>(resolve => { startOther = resolve })
    mocks.send.mockImplementationOnce(async batch => {
      await batch.before_send()
      const result = complete(batch)
      startOther()
      return result
    }).mockImplementation(async batch => {
      await ready
      await batch.before_send()
      return complete(batch)
    })
    const page = selectSearchEntries({} as never, { candidates: candidates.slice(0, 1),
      tenantId: 'tenant', userId: 'actor', question: 'changes', signal: demand.controller.signal, recheck,
      authorizedAt: performance.now() - 57_000 })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(await page).toMatchObject({ calls: 2, judged: 1, limitations: [] })
    expect(recheck).toHaveBeenCalledOnce()
  })

  it.each([60_000, 61_000])('sends nothing on a check lasting %i ms and does not repeat forever', async check => {
    const demand = new KnowledgeReadDemand(new AbortController())
    demand.open(Infinity)
    const recheck = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, check))
      return new Set(candidates.map(entry => entry.id))
    })
    mocks.send.mockImplementation(async batch => {
      await batch.before_send()
      return complete(batch)
    })
    const page = selectSearchEntries({} as never, { candidates, signal: demand.controller.signal, tenantId: 'tenant',
      userId: 'actor', question: 'changes', recheck, authorizedAt: performance.now() - 61_000 })
    await vi.advanceTimersByTimeAsync(120_000)
    const result = await page
    expect(result.calls).toBe(0)
    expect(result.limitations).toContain('Relevance was unavailable. Entries follow the retrieval order.')
    expect(result.limitations).toContain('144 entries without a relevance judgment are included in this selection. Read this page and use page next while more are available.')
    expect(recheck).toHaveBeenCalledOnce()
    expect(mocks.send).toHaveBeenCalledTimes(12)
  })

  it('stops the consumer waiting without progress before a late renewal can send', async () => {
    const r = waiting(1_000, { check: 60_000, authorizedAt: () => performance.now() - 61_000 })
    const outcome = expect(r.run()).rejects.toThrow('This read made no progress for 60 s')
    await vi.advanceTimersByTimeAsync(120_000)
    await outcome
    expect(r.recheck).toHaveBeenCalledOnce()
    expect(r.sent).toHaveLength(0)
  })

  it('uses the same search decision in both directions after a withdrawal within the minute', async () => {
    const r = waiting(800)
    const page = r.run()
    await vi.advanceTimersByTimeAsync(500)
    r.revoke('0')
    await vi.advanceTimersByTimeAsync(3_000)
    expect((await page).records.map(row => row.id)).toEqual(candidates.map(row => row.id))
    expect(r.sent.flat().filter(text => text === 'Original 0')).toHaveLength(2)
    expect(r.recheck).not.toHaveBeenCalled()
  })

  it.each([59_999, 60_000])('enforces the hard age of %i ms at the transport after before_send', async age => {
    const recheck = vi.fn(async () => new Set(['0']))
    const sent = vi.fn()
    mocks.send.mockImplementation(async batch => {
      await batch.before_send()
      await new Promise(resolve => setTimeout(resolve, age))
      const result = complete(batch)
      sent()
      return result
    })
    const controller = new AbortController()
    const result = selectSearchEntries({} as never, { candidates: candidates.slice(0, 1),
      tenantId: 'tenant', userId: 'actor', question: 'changes', signal: controller.signal, recheck, authorizedAt: performance.now() })
    await vi.advanceTimersByTimeAsync(age)
    expect((await result).judged).toBe(age < 60_000 ? 1 : 0)
    expect(sent).toHaveBeenCalledTimes(age < 60_000 ? 2 : 0)
    expect(recheck).not.toHaveBeenCalled()
  })

  it('honors a withdrawal when the first check expires during a short preparation', async () => {
    const r = waiting(800, { authorizedAt: () => performance.now() - 59_200 })
    const page = r.run()
    await vi.advanceTimersByTimeAsync(500)
    r.revoke('0')
    await vi.advanceTimersByTimeAsync(3000)
    expect((await page).records.map(row => row.id)).toEqual(candidates.slice(1).map(row => row.id))
    expect(r.sent.flat()).not.toContain('Original 0')
    expect(r.sent).toHaveLength(12)
    expect(r.recheck).toHaveBeenCalledOnce()
  })

  it('sends every judgment before the vectors arrive and orders near duplicates only with them', async () => {
    const entries = ['a', 'b', 'c'].map(id => ({ id, text: 'Original ' + id, vector: null as number[] | null }))
    let loaded!: () => void
    const vectorsReady = new Promise<void>(resolve => { loaded = resolve }).then(() => {
      entries[0]!.vector = [1, 0]; entries[1]!.vector = [1, 0]; entries[2]!.vector = [0, 1]
    })
    const settled = vi.fn()
    const demand = new KnowledgeReadDemand(new AbortController())
    demand.open(performance.now() + 1000)
    const work = selectSearchEntries({} as never, { candidates: entries, vectorsReady, signal: demand.controller.signal, tenantId: 'tenant', userId: 'actor',
      question: 'changes', recheck: async () => new Set(['a', 'b', 'c']) })
    void work.then(settled)
    await vi.advanceTimersByTimeAsync(5)
    expect(mocks.send).toHaveBeenCalledTimes(2)
    expect(settled).not.toHaveBeenCalled()
    loaded()
    expect((await work).ids).toEqual(['a', 'c', 'b'])
  })

  it('does not start a page after an abort that arrives while the vectors load', async () => {
    const demand = new KnowledgeReadDemand(new AbortController())
    demand.open(performance.now() + 1000)
    let loaded!: () => void
    const vectorsReady = new Promise<void>(resolve => { loaded = resolve })
    const work = selectSearchEntries({} as never, { candidates: candidates.slice(0, 3), vectorsReady, signal: demand.controller.signal,
      tenantId: 'tenant', userId: 'actor', question: 'changes', recheck: async () => new Set(['0', '1', '2']) })
    const outcome = expect(work).rejects.toMatchObject({ name: 'AbortError' })
    await vi.advanceTimersByTimeAsync(5)
    expect(mocks.send).toHaveBeenCalledTimes(2)
    demand.controller.abort()
    loaded()
    await outcome
  })

  it('fails closed on revocation between ranking and continuation', async () => {
    let finish!: () => void
    const r = setup(new Promise<void>(resolve => { finish = resolve }))
    const first = r.run()
    await vi.advanceTimersByTimeAsync(16)
    await first
    r.recheck.mockResolvedValue(new Set())
    finish()
    await expect(r.run()).rejects.toThrow('SDK_SOURCE_NOT_AUTHORIZED')
    expect(r.recheck).toHaveBeenCalledTimes(1)
    expect(mocks.send).not.toHaveBeenCalled()
  })
})
