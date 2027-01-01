import { beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { READ_CURSOR_MAX_LENGTH, type ReadAdapterResult } from '../../../services/read-adapters/ReadAdapter'
import { createCitationChoices } from '../session/knowledgeCitations'
import { createChatKnowledgeReader, OTHER_STORE } from './chatKnowledge'
import { knowledgeMarkdown, knowledgeView } from './knowledgePresentation'

const mocks = vi.hoisted(() => ({ page: vi.fn() }))
vi.mock('./knowledgePage', () => ({ readKnowledgePage: mocks.page }))
vi.mock('../../../services/read-adapters/developmentOwner', () => ({ isDevelopmentOwner: () => true }))

const tenantId = '00000000-0000-4000-8000-000000000001', userId = '10000000-0000-4000-8000-000000000001'
const all = Array.from({ length: 40 }, (_, i) => 'unit' + i)

describe('page size of a direct knowledge search', () => {
  const selections: unknown[] = []
  const search = vi.fn((size: number, kept?: object) => { selections.push(kept); return size as never })
  beforeEach(() => {
    search.mockClear()
    selections.length = 0
    mocks.page.mockReset().mockImplementation(async (_db, _request, size: number, prior) => {
      const start = prior?.through ?? 0
      const entries = all.slice(start, start + size).map(id => ({ readPath: 'atomic_unit:' + id, state: 'current',
        observedAt: '2026-12-01T00:00:00Z', recordedAt: '2026-12-01T00:00:00Z', original: id, support: ['x'] }))
      const through = start + entries.length
      return { status: 'read', coverage: 'partial', entries, through, examined: 40, limitations: [],
        next: through < all.length ? { token: 't' + through, through, incomplete: true, resolvedIssues: [] } : null }
    })
  })
  const read = (resultFits?: (result: ReadAdapterResult<Record<string, unknown>>) => boolean, extra: object = {}) =>
    createChatKnowledgeReader({} as never, { tenantId, actorId: userId, runId: 'run', userText: 'q' }, search as never)({
      domain: 'knowledge', readMode: 'search', category: 'dev', question: 'q', tenantId, userId, answerContract: 'research',
      resultFits, ...extra } as never, async () => { throw new Error('unexpected') })

  it('returns the largest page that fits from one search and says that the response is full', async () => {
    const page = await read(result => result.records.length <= 24)
    expect(page.records).toHaveLength(24)
    expect(page.meta.response_full).toBe(true)
    expect(search.mock.calls.map(call => call[0])).toEqual([Infinity, 32, 24])
    // The same kept selection, so the smaller page does not search and judge again.
    expect(selections[0]).toBe(selections[1])
    const next = await read(result => result.records.length <= 24, { cursor: page.meta.continuation.token })
    expect([...page.records, ...next.records].map(row => row.value)).toEqual(all)
    expect(next.meta.response_full).toBeUndefined()
  })

  it.each([0, 40])('skips identical windows after position %i and rechecks every smaller page', async offset => {
    const ids = Array.from({ length: offset + 9 }, (_, i) => 'unit' + i)
    mocks.page.mockImplementation(async (_db, _request, size: number, prior) => {
      const start = prior?.through ?? 0
      const paths = ids.slice(start, start + size)
      const through = start + paths.length
      // The first position is withheld. A second one is withdrawn before the shorter read.
      const entries = paths.filter(id => id !== ids[offset] && !(size === 8 && id === ids[offset + 1]))
        .map(id => ({ readPath: 'atomic_unit:' + id, state: 'current', observedAt: '2026-12-01T00:00:00Z',
          recordedAt: '2026-12-01T00:00:00Z', original: id, support: ['x'] }))
      return { status: 'read', coverage: 'partial', entries, through, examined: ids.length, limitations: [],
        next: through < ids.length ? { token: JSON.stringify({ ids: ids.slice(through) }), through, incomplete: true,
          delivered: (prior?.delivered ?? 0) + entries.length, resolvedIssues: [] } : null }
    })
    // A later page starts behind a first page that could not hold the whole selection.
    const first = offset ? await read(result => result.records.length <= offset) : undefined
    if (first) {
      expect(search.mock.calls.map(call => call[0])).toEqual([Infinity, 48, 40])
      expect(first.records.map(row => row.value)).toEqual(ids.slice(0, offset))
      expect(first.meta.continuation.token).toBeTruthy()
      expect(first.meta.response_full).toBe(true)
    }
    search.mockClear()
    const page = await read(result => result.records.length <= 7, { cursor: first?.meta.continuation.token })
    expect(search.mock.calls.map(call => call[0])).toEqual([Infinity, 8])
    expect(page.meta.knowledge_view).toMatchObject({ ranked_through: offset + 8, ranked_verified: offset + 6 })
    expect(page.meta.response_full).toBe(true)
    // A selection longer than the response still ends this page with the way to the rest.
    expect(page.meta.continuation.token).toBeTruthy()
    const last = await read(() => true, { cursor: page.meta.continuation.token })
    expect([...page.records, ...last.records].map(row => row.value)).toEqual(ids.slice(offset + 2))
    expect(last.meta.continuation.token).toBeNull()
    // All pages together are the selection: only the two entries that lost their authorization are missing, none twice.
    const together = [...first?.records ?? [], ...page.records, ...last.records].map(row => row.value)
    expect(together).toEqual(ids.filter((_, index) => index !== offset && index !== offset + 1))
    expect(new Set(together).size).toBe(together.length)
  })

  it('never returns a larger page when the smaller read loses authorization', async () => {
    const make = mocks.page.getMockImplementation()!
    mocks.page.mockResolvedValueOnce({ ...await make(null, null, 9), next: null }).mockResolvedValueOnce({ status: 'denied' })
    await expect(read(() => false)).rejects.toThrow('Knowledge evidence could not be authorized')
    expect(search.mock.calls.map(call => call[0])).toEqual([Infinity, 8])
  })

  it('delivers the whole selection on one page when it fits', async () => {
    const page = await read(() => true)
    expect(page.records).toHaveLength(40)
    expect(page.meta.continuation.token).toBeNull()
    expect(search).toHaveBeenCalledOnce()
  })

  it('delivers a selection beyond forty on one page as far as the response holds it', async () => {
    const ids = Array.from({ length: 96 }, (_, i) => 'unit' + i)
    const make = mocks.page.getMockImplementation()!
    mocks.page.mockImplementation(async (_db, _request, size: number, prior) => {
      const start = prior?.through ?? 0
      const entries = ids.slice(start, start + size).map(id => ({ readPath: 'atomic_unit:' + id, state: 'current',
        observedAt: '2026-12-01T00:00:00Z', recordedAt: '2026-12-01T00:00:00Z', original: id, support: ['x'] }))
      const through = start + entries.length
      return { ...await make(_db, _request, 1, undefined), entries, through, examined: ids.length,
        next: through < ids.length ? { token: 't' + through, through, incomplete: true, resolvedIssues: [] } : null }
    })
    const whole = await read(() => true)
    expect(whole.records).toHaveLength(96)
    expect(whole.meta.continuation.token).toBeNull()
    const full = await read(result => result.records.length <= 50)
    expect(full.records).toHaveLength(48)
    expect(full.meta.response_full).toBe(true)
  })

  it('delivers the requested count as one page and leaves the rest to an explicit next page', async () => {
    const page = await read(() => true, { requestedCount: 20 })
    expect(page.records).toHaveLength(20)
    expect(page.meta.response_full).toBe(true)
    expect(search.mock.calls.map(call => call[0])).toEqual([20])
    const next = await read(() => true, { requestedCount: 20, cursor: page.meta.continuation.token })
    expect([...page.records, ...next.records].map(row => row.value)).toEqual(all)
    search.mockClear()
    expect((await read(result => result.records.length <= 10, { requestedCount: 20 })).records).toHaveLength(8)
    expect(search.mock.calls.map(call => call[0])).toEqual([20, 16, 8])
  })

  it('resumes all 144 positions from the server-retained long cursor without another selection', async () => {
    const ids = Array.from({ length: 144 }, () => randomUUID())
    mocks.page.mockImplementation(async (_db, _request, size: number, prior) => {
      const start = prior?.through ?? 0
      const selected = ids.slice(start, start + size)
      const through = start + selected.length
      const rest = ids.slice(through)
      const position = rest.length ? { token: JSON.stringify({ ids: rest, examined: 144, limitations: [
        'The retained ordered selection can contain later source positions. '.repeat(24),
      ], through }), through, delivered: (prior?.delivered ?? 0) + selected.length,
        incomplete: true, resolvedIssues: Array.from({ length: 72 }, () => 'atomic_unit:' + randomUUID()) } : null
      return { status: 'read', coverage: rest.length ? 'partial' : 'complete', through,
        entries: selected.map(id => ({ readPath: 'atomic_unit:' + id, state: 'current',
          observedAt: '2026-12-01T00:00:00Z', recordedAt: '2026-12-01T00:00:00Z', original: id, support: ['x'] })),
        examined: 144, limitations: [], next: position }
    })
    const first = await read(() => true, { category: undefined, requestedCount: 40 })
    const cursor = first.meta.continuation.token!
    expect(first.records).toHaveLength(40)
    expect(cursor.length).toBeGreaterThan(READ_CURSOR_MAX_LENGTH)
    await expect(read(() => true, { category: undefined, requestedCount: 40, cursor })).rejects.toThrow()
    const second = await read(() => true, { category: undefined, requestedCount: 40, cursor, retainedKnowledgeCursor: cursor })
    const third = await read(() => true, { category: undefined, requestedCount: 40, cursor: second.meta.continuation.token,
      retainedKnowledgeCursor: second.meta.continuation.token })
    const fourth = await read(() => true, { category: undefined, requestedCount: 40, cursor: third.meta.continuation.token,
      retainedKnowledgeCursor: third.meta.continuation.token })
    expect([second.records.length, third.records.length, fourth.records.length]).toEqual([40, 40, 24])
    // The other store is named once, where the search begins, and never by a search of that store itself.
    expect(first.meta.limitations).toContain(OTHER_STORE)
    expect(knowledgeMarkdown({ records: first.records, limitations: first.meta.limitations, read_adapter_meta: first.meta } as never)).toContain(OTHER_STORE)
    expect(second.meta.limitations).not.toContain(OTHER_STORE)
    expect((await read(() => true)).meta.limitations).not.toContain(OTHER_STORE)
    expect([...first.records, ...second.records, ...third.records, ...fourth.records].map(row => row.value)).toEqual(ids)
    expect(fourth.meta.knowledge_view).toMatchObject({ ranked_total: 144, ranked_through: 144, ranked_verified: 144 })
    expect(fourth.meta.limitations).toContain('Ranked candidates confirmed: 144 examined; 144 of 144; 0 positions remain.')
    expect(mocks.page).toHaveBeenCalledTimes(5)
  })

  it('keeps the original through count when one of twelve ranked originals is withdrawn', async () => {
    const ids = Array.from({ length: 12 }, () => randomUUID())
    mocks.page.mockResolvedValue({ status: 'read', coverage: 'complete', through: 12, examined: 144, limitations: [], next: null,
      entries: ids.filter((_, index) => index !== 8).map(id => ({ readPath: 'atomic_unit:' + id, state: 'current',
        observedAt: '2026-12-01T00:00:00Z', recordedAt: '2026-12-01T00:00:00Z', original: id, support: ['x'] })) })
    const result = await read(() => true, { category: undefined })
    expect(result.records).toHaveLength(11)
    expect(result.meta.knowledge_view).toMatchObject({ ranked_examined: 144, ranked_total: 12,
      ranked_through: 12, ranked_verified: 11 })
    expect(result.meta.limitations).toContain('Ranked candidates confirmed: 144 examined; 11 of 12; 0 positions remain.')
  })

  it('shows the first 25 entries of a search in full and every further one as a line that opens it, also on a later page', async () => {
    const long = (id: string) => id + ' ist ein Eintrag mit genug Wörtern für einen ganzen ersten Satz über das Thema Nordviolett. ' + 'Mehr dazu. '.repeat(80)
    const make = mocks.page.getMockImplementation()!
    mocks.page.mockImplementation(async (...args: unknown[]) => {
      const page = await make(...args)
      return { ...page, entries: page.entries.map((entry: { original: string }) => ({ ...entry, original: entry.original === 'unit39' ? 'unit39' : long(entry.original) })) }
    })
    const page = await read(() => true)
    expect(page.records.slice(0, 25).every(row => row.line === undefined && String(row.value).length > 800)).toBe(true)
    expect(page.records.slice(25, 39).every(row => row.line === 'beginning' && /^unit\d+ ist .*…$/.test(String(row.value)) && String(row.value).length < 330)).toBe(true)
    // Nothing is left out: a short entry stands whole on its line.
    expect(page.records[39]).toMatchObject({ value: 'unit39', line: 'whole', ref: 'atomic_unit:unit39' })
    const first = await read(result => result.records.length <= 24), next = await read(() => true, { cursor: first.meta.continuation.token })
    expect([...first.records, ...next.records].map(row => row.line ?? 'full')).toEqual(page.records.map(row => row.line ?? 'full'))
  })

  it('cites an entry behind the 25th place by its number and opens its whole text with it', async () => {
    const text = (id: string) => id + ' beschreibt das erfundene Projekt Nordviolett in einem ersten Satz mit genug Wörtern. ' + 'Und noch mehr dazu. '.repeat(60) + 'Ende von ' + id
    const make = mocks.page.getMockImplementation()!
    mocks.page.mockImplementation(async (db: unknown, request: object, order: unknown, prior: unknown) => {
      if (typeof order !== 'function') {
        const page = await make(db, request, order, prior)
        return { ...page, entries: page.entries.map((entry: { original: string }) => ({ ...entry, original: text(entry.original) })) }
      }
      // Opening one entry reads exactly the asked path.
      const { entries } = await order(request)
      return { status: 'read', coverage: 'complete', replaced: [], examined: 1, limitations: [], next: null, entries: entries.map(({ readPath }: { readPath: string }) => ({ readPath, state: 'current',
        observedAt: '2026-12-01T00:00:00Z', recordedAt: '2026-12-01T00:00:00Z', original: text(readPath.slice('atomic_unit:'.length)), support: ['x'] })) }
    })
    const found = await read(() => true), refs = found.records.map(row => String(row.ref)), choices = createCitationChoices()
    const cite = choices.headings(found.records.map(row => ({ tool: 'workspace_read', purpose: 'result', title: row.title, entity_type: 'atomic_unit', entity_id: row.ref, evidence_ids: [row.ref] })) as never)
    const shown = knowledgeMarkdown({ records: found.records, read_adapter_meta: found.meta, provenance: { source_refs: refs } } as never, cite)!
    const line = shown.split('\n').find(part => part.startsWith('- [30] '))!
    expect(line).toContain('unit29 beschreibt')
    expect(line).not.toContain('Ende von unit29')
    // The number is a source of the answer and the way to the text.
    expect(choices.selections[29]).toMatchObject({ entity_id: refs[29] })
    const opened = choices.resolve({ record_ref: '[30]' }) as { record_ref: string }
    expect(opened.record_ref).toBe('atomic_unit:unit29')
    const whole = await read(() => true, { readMode: 'detail', recordRef: opened.record_ref })
    expect(whole.records.map(row => [row.ref, row.value])).toEqual([['atomic_unit:unit29', text('unit29')]])
  })

  it('marks test material, and says when the origin of an entry could not be read', async () => {
    const make = mocks.page.getMockImplementation()!
    mocks.page.mockImplementation(async (...args: unknown[]) => {
      const page = await make(...args)
      return { ...page, entries: page.entries.slice(0, 3).map((entry: object, n: number) => ({ ...entry, origin: [{ test: true, saraNote: false }, { test: false, saraNote: false }, undefined][n] })) }
    })
    const { records } = await read(() => true, { category: undefined })
    expect(records.map(row => row.origin_note)).toEqual(['TEST MATERIAL, not the user’s', undefined, 'who said it could not be checked'])
  })

  it('qualifies old digest receipts with no read clock in the SDK even if the page said complete', () => {
    const view = knowledgeView({ records: [], complete: true, read_adapter_meta: {
      knowledge_view: { area: 'development', view: 'changes', coverage: 'complete' }, coverage: { has_more: false },
      change_overview: { window: { from: '2026-12-27T15:51:00+01:00', to: '2026-12-27T23:45:00+01:00' }, days: [] },
    } })!
    expect(view.complete).toBe(false)
    expect(view.coverage.has_more).toBe(false)
    expect(view.source.limitations.join(' ')).toContain('Observation boundary unknown')
  })

  it('keeps eight entries for a program and honours an explicit smaller count', async () => {
    expect((await read()).records).toHaveLength(8)
    expect((await read(() => true, { requestedCount: 3 })).records).toHaveLength(3)
    expect((await read(() => false)).records).toHaveLength(8)
  })
})
