import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { recordDbWireQuery } from '../../config/db-statement-counter'
import { buildReadAdapterResult, publishReadAdapterPartial, readAdapterDeadline, type ReadAdapterDeadlineRead } from './ReadAdapter'
import { knowledgeReadDemand } from './knowledgeReadDemand'
import { readFilledPage, readKnowledgeFirstPage, withKnowledgeFirstPage } from './knowledgeFirstPage'

const emptyResult = buildReadAdapterResult<Record<string, unknown>>({
  records: [], sourceRefs: [], examinedCount: 0, hasMore: false, predicateExhausted: false,
  negativeClaimsAllowed: false, authority: { entity: 'atomic_unit', source_of_truth: 'atomic_unit',
    tenant_scoped: true, read_path: 'canonical_domain_service' },
  queryShape: 'knowledge.deadline_unserved', answerContract: 'list',
})

function setup(delay: number, deadline = 27) {
  const parent = new AbortController()
  const revalidate = vi.fn(async () => {})
  const retain = vi.fn((_page: ReadAdapterDeadlineRead<Record<string, unknown>>) => {})
  const read = vi.fn(async (signal: AbortSignal) => {
    await new Promise(resolve => setTimeout(resolve, delay))
    await knowledgeReadDemand(signal)!.requested()
    return { ...emptyResult, records: [{ title: 'read once' }] }
  })
  const input = { timeoutMs: 15, emptyResult, read, continuation: { token: 'position', retain } }
  const run = () => withKnowledgeFirstPage({ signal: parent.signal, startedAt: -2, deadline, revalidate },
    () => readKnowledgeFirstPage(input))
  return { parent, read, input, revalidate, retain, run }
}

describe('first knowledge page in the active program', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] }) })
  afterEach(() => { vi.useRealTimers() })

  it('only reopens the overdue branch and returns its original result, without advancing another page', async () => {
    const fast = setup(4), slow = setup(20)
    const result = Promise.all([fast.run(), slow.run()])
    await vi.advanceTimersByTimeAsync(21)
    expect((await result).map(r => r.records.length)).toEqual([1, 1])
    expect(fast.revalidate).not.toHaveBeenCalled()
    expect(slow.revalidate).toHaveBeenCalledOnce()
    for (const test of [fast, slow]) {
      expect(test.read).toHaveBeenCalledOnce()
      expect(test.retain).not.toHaveBeenCalled()
    }
  })

  it.each([20, 32])('rejoins a running changes digest in the remaining SDK window (%i ms)', async delay => {
    const t = setup(delay)
    t.input.emptyResult = { ...emptyResult, meta: { ...emptyResult.meta, query_shape: 'current_state.deadline_unserved' } }
    t.read.mockImplementation(async signal => {
      expect(knowledgeReadDemand(signal)).toBeUndefined()
      await new Promise(resolve => setTimeout(resolve, delay))
      return { ...emptyResult, records: [{ title: 'read once' }] }
    })
    const pending = t.run()
    await vi.advanceTimersByTimeAsync(26)
    const page = await pending
    expect(t.revalidate).toHaveBeenCalledOnce()
    if (delay === 20) {
      expect(page.records).toHaveLength(1)
      expect(t.retain).not.toHaveBeenCalled()
    } else {
      expect(page.records).toHaveLength(0)
      expect(t.retain).toHaveBeenCalledOnce()
      const saved = t.retain.mock.calls[0]![0]
      const later = readKnowledgeFirstPage({ ...t.input, continuation: { ...t.input.continuation, pending: saved } })
      await vi.advanceTimersByTimeAsync(7)
      expect((await later).records).toHaveLength(1)
    }
    expect(t.read).toHaveBeenCalledOnce()
  })

  it('keeps the same unfinished position and only uses the remaining program time', async () => {
    const t = setup(30)
    const result = t.run()
    await vi.advanceTimersByTimeAsync(26)
    expect((await result).meta).toMatchObject({ continuation: { token: 'position' },
      read_outcome: { state: 'still_running', waited_ms: 10, cursor_consumed: false } })
    expect(t.retain).toHaveBeenCalledOnce()
    const pending = t.retain.mock.calls[0]![0]
    const page = readKnowledgeFirstPage({ ...t.input, continuation: { ...t.input.continuation, pending } })
    await vi.advanceTimersByTimeAsync(5)
    expect((await page).records).toHaveLength(1)
    expect(t.read).toHaveBeenCalledOnce()
    expect(t.revalidate).toHaveBeenCalledOnce()
  })

  it('leaves explicit continuation to the caller when no time remains', async () => {
    const t = setup(30, 17)
    const result = t.run()
    await vi.advanceTimersByTimeAsync(15)
    expect((await result).meta.coverage).toMatchObject({ status: 'unknown', negative_claims_allowed: false })
    expect(t.revalidate).not.toHaveBeenCalled()
    expect(t.retain).toHaveBeenCalledOnce()
  })

  it.each(['abort', 'denied'])('releases the paused reader on %s and discloses nothing', async cause => {
    const t = setup(20)
    t.revalidate.mockImplementation(async () => {
      if (cause === 'abort') t.parent.abort(new Error(cause))
      else throw new Error(cause)
    })
    const failure = expect(t.run()).rejects.toThrow(cause)
    await vi.advanceTimersByTimeAsync(21)
    await failure
    expect(t.read.mock.calls[0]![0].aborted).toBe(true)
    expect(t.retain).not.toHaveBeenCalled()
  })
})

describe('a read the model called directly', () => {
  beforeEach(() => { vi.useFakeTimers({ toFake: ['performance', 'setTimeout', 'clearTimeout'] }) })
  afterEach(() => { vi.useRealTimers() })
  const later = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
  const page = { ...emptyResult, records: [{ title: 'found' }] }
  const start = (read: (signal: AbortSignal) => Promise<typeof emptyResult>, signal?: AbortSignal) => {
    const retain = vi.fn()
    const readAt = vi.fn(async (_signal: AbortSignal, _cursor: string) => page)
    return { retain, readAt, result: readFilledPage({ timeoutMs: 15_000, signal, emptyResult, read, readAt,
      continuation: { token: 'position', retain } }) }
  }

  it('waits for the running read and says how long it took', async () => {
    const read = vi.fn(async (signal: AbortSignal) => {
      await later(21_000)
      await knowledgeReadDemand(signal)!.requested()
      return page
    })
    const t = start(read)
    await vi.advanceTimersByTimeAsync(21_000)
    const result = await t.result
    expect(result.records).toHaveLength(1)
    expect(result.meta.limitations).toContain('This read took 21 s.')
    expect(read).toHaveBeenCalledOnce()
    expect(t.retain).not.toHaveBeenCalled()
  })

  it('keeps waiting for a slow read while its statements move', async () => {
    const t = start(async () => {
      for (let i = 0; i < 6; i++) { recordDbWireQuery(); await later(20_000) }
      return page
    })
    await vi.advanceTimersByTimeAsync(120_000)
    expect((await t.result).records).toHaveLength(1)
  })

  it('ends a hanging read with its reason and stops it', async () => {
    let signal!: AbortSignal
    const t = start(async s => { signal = s; recordDbWireQuery(); return new Promise(() => {}) })
    const failure = expect(t.result).rejects.toThrow('made no progress for 60 s')
    await vi.advanceTimersByTimeAsync(90_000)
    await failure
    expect(signal.aborted).toBe(true)
  })

  it('ends at once when the user stops, also after the time limit', async () => {
    const parent = new AbortController()
    let signal!: AbortSignal
    const t = start(async s => { signal = s; return new Promise(() => {}) }, parent.signal)
    const failure = expect(t.result).rejects.toThrow('stopped')
    await vi.advanceTimersByTimeAsync(20_000)
    parent.abort(new Error('stopped'))
    await failure
    expect(signal.aborted).toBe(true)
  })

  it('starts a reader that ended with its transaction once more, then fails with a reason', async () => {
    const read = vi.fn(async (signal: AbortSignal) => { readAdapterDeadline(signal); return new Promise<typeof emptyResult>(() => {}) })
    const t = start(read)
    const failure = expect(t.result).rejects.toThrow('ended at its time limit twice, 30 s in all')
    await vi.advanceTimersByTimeAsync(30_000)
    await failure
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('continues at the order such a reader saved', async () => {
    const t = start(async signal => {
      readAdapterDeadline(signal)
      publishReadAdapterPartial(signal, { ...emptyResult, meta: { ...emptyResult.meta, continuation: { supported: true, token: 'order' } } })
      return new Promise(() => {})
    })
    await vi.advanceTimersByTimeAsync(15_000)
    expect((await t.result).records).toHaveLength(1)
    expect(t.readAt.mock.calls.map(call => call[1])).toEqual(['order'])
  })
})
